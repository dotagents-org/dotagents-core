// The local API (dotagents start), built on what core/ gives (the usage snapshot), for the dotagents
// sidebar's accounts. No pages: only /api/. Only on 127.0.0.1, only to its own Host (a page
// elsewhere can't reach it through DNS rebinding), and only with the token in start.json. It reads,
// except for the actions it is given (POST, the token in the header, JSON).
// Live: /api/events sends the data again whenever it changes.

import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { logChange } from "../../core/machine/log.ts";
const KEEPALIVE_MS = 15_000;

export type ServerOptions = {
  // The API's data, read again on every request and every poll.
  read: () => unknown;
  // 0 picks a free port; a taken port tries the next ten.
  port?: number;
  token?: string;
  pollMs?: number;
  // What a client may ask for: POST /api/<name> with a JSON body; each answers
  // its status and body. Everything else stays read only.
  actions?: Record<string, (body: unknown) => Action | Promise<Action>>;
  // More to read: GET /api/<name>, the query string in and the answer out, which may take its time
  // (nothing else waits for it). A name here that the server already reads is not replaced.
  reads?: Record<string, (query: URLSearchParams) => Action | Promise<Action>>;
};

export type Action = { status: number; body: unknown };

// What a read gets to answer with: the request, the response (for a stream), `send` for a plain
// answer, and the security headers every answer carries.
type ReadContext = {
  url: URL;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  send: (status: number, body?: string | Buffer, type?: string) => void;
  security: Record<string, string>;
};

// The API's format (docs/start-api.md): every answer and every event carries it, and a client
// refuses one it doesn't know. Raised by a change an older client would misread.
export const API_VERSION = 3;
const versioned = (body: unknown) => ({ apiVersion: API_VERSION, ...(body !== null && typeof body === "object" ? body : { value: body }) });

const MAX_BODY = 4096;

export type RunningServer = { port: number; token: string; url: string; close: () => Promise<void> };

const sameToken = (given: string | null, token: string) => {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

export async function startServer({ read: readData, port = 7337, token = randomBytes(24).toString("base64url"), pollMs = 2000, actions = {}, reads: more = {} }: ServerOptions): Promise<RunningServer> {
  const streams = new Set<http.ServerResponse>();
  let actual = 0;
  // A read that throws (a state file half written, say) answers its error instead of stopping
  // the server.
  const read = () => {
    try {
      const data = versioned(readData());
      logChange("core", "error", "start read", null);
      return data;
    } catch (err) {
      logChange("core", "error", "start read", (err as Error).stack ?? (err as Error).message);
      return versioned({ error: (err as Error).message });
    }
  };

  // What a client may read: GET /api/<name>, each given the request and how to answer it. A new
  // read is one more entry.
  const reads: Record<string, (ctx: ReadContext) => void> = {
    ...Object.fromEntries(
      Object.entries(more).map(([name, answer]) => [
        name,
        async ({ url, send }: ReadContext) => {
          try {
            const { status, body } = await answer(url.searchParams);
            send(status, JSON.stringify(versioned(body)), "application/json; charset=utf-8");
          } catch (err) {
            send(500, JSON.stringify(versioned({ error: (err as Error).message })), "application/json; charset=utf-8");
          }
        },
      ]),
    ),
    usage: ({ send }) => send(200, JSON.stringify(read()), "application/json; charset=utf-8"),
    events: ({ req, res, security }) => {
      res.writeHead(200, { ...security, "content-type": "text/event-stream", connection: "keep-alive" });
      res.write("retry: 3000\n\n");
      let last = "";
      // Sent again only when something but the time it was read changed.
      const push = () => {
        const value = read();
        const data = JSON.stringify(value);
        const same = JSON.stringify({ ...(value as object), generatedAt: undefined });
        if (same === last) return;
        last = same;
        res.write(`event: usage\ndata: ${data}\n\n`);
      };
      push();
      const poll = setInterval(push, pollMs);
      const keepalive = setInterval(() => res.write(": keepalive\n\n"), KEEPALIVE_MS);
      streams.add(res);
      req.on("close", () => {
        clearInterval(poll);
        clearInterval(keepalive);
        streams.delete(res);
      });
    },
  };

  const server = http.createServer((req, res) => {
    const security = {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    };
    const send = (status: number, body: string | Buffer = "", type = "text/plain; charset=utf-8") => {
      res.writeHead(status, { ...security, "content-type": type });
      res.end(body);
    };
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${actual}` && host !== `localhost:${actual}`) return send(403, "forbidden host");
    const url = new URL(req.url ?? "/", `http://${host}`);
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      // The token only in the header: a URL ends up in logs and history.
      if (!sameToken(req.headers["x-dotagents-token"]?.toString() ?? null, token)) return send(401, "token needed");
      const action = Object.hasOwn(actions, url.pathname.slice(5)) ? actions[url.pathname.slice(5)] : undefined;
      if (!action) return send(405, "read only");
      if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return send(415, "JSON only");
      let raw = "";
      let tooBig = false;
      req.on("data", (chunk) => {
        if (tooBig) return;
        raw += chunk;
        if (raw.length > MAX_BODY) {
          tooBig = true;
          send(413, "too big");
        }
      });
      req.on("end", async () => {
        if (tooBig) return;
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          return send(400, "not JSON");
        }
        try {
          const answer = await action(body);
          send(answer.status, JSON.stringify(versioned(answer.body)), "application/json; charset=utf-8");
        } catch (err) {
          send(500, JSON.stringify(versioned({ error: (err as Error).message })), "application/json; charset=utf-8");
        }
      });
      return;
    }
    if (req.method !== "GET") return send(405, "read only");

    if (url.pathname.startsWith("/api/")) {
      if (!sameToken(req.headers["x-dotagents-token"]?.toString() ?? url.searchParams.get("token"), token)) return send(401, "token needed");
      const name = url.pathname.slice(5);
      if (Object.hasOwn(reads, name)) return reads[name]({ url, req, res, send, security });
      if (Object.hasOwn(actions, name)) return send(405, "POST only");
      return send(404, "not found");
    }

    return send(404, "not found");
  });

  // A taken port tries the next ten; 0 lets the system pick.
  for (let attempt = 0; ; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port === 0 ? 0 : port + attempt, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE" || port === 0 || attempt >= 10) throw err;
    }
  }
  actual = (server.address() as { port: number }).port;
  return {
    port: actual,
    token,
    url: `http://127.0.0.1:${actual}/api/`,
    close: () =>
      new Promise((resolve) => {
        for (const res of streams) res.end();
        server.close(() => resolve());
      }),
  };
}
