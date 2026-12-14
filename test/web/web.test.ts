// dotagents start: the local API the dotagents sidebar reads its accounts from. It answers only on
// 127.0.0.1, to its own Host, only under /api/, reads except for the actions it is given, and only
// with its token.

import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import fs from "node:fs";
import { startServer } from "../../surfaces/web/server.ts";
import { logFile } from "../../core/machine/log.ts";
import "../helpers.ts";

type Res = { status: number; headers: http.IncomingHttpHeaders; body: string };

function get(port: number, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

// The first event of the stream, then the connection closed.
function firstEvent(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path }, (res) => {
      let data = "";
      res.on("data", (d) => {
        data += d;
        const end = data.indexOf("\n\n", data.indexOf("data:"));
        if (data.includes("data:") && end > 0) {
          req.destroy();
          resolve(data);
        }
      });
    });
    req.on("error", (err) => (err.message.includes("aborted") || err.message.includes("socket hang up") ? null : reject(err)));
  });
}

test("the API answers only with the token, only to the server's own Host, and serves no pages", async (t) => {
  let n = 0;
  const server = await startServer({ port: 0, read: () => ({ version: 1, profiles: [{ name: "work", pct: ++n }] }), token: "secret" });
  t.after(() => server.close());
  const { port } = server;
  assert.equal((await get(port, "/api/usage")).status, 401);
  const ok = await get(port, "/api/usage", { "x-dotagents-token": "secret" });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).profiles[0].name, "work");
  assert.equal(ok.headers["cache-control"], "no-store");
  assert.equal((await get(port, "/api/usage", { host: "evil.example", "x-dotagents-token": "secret" })).status, 403);
  assert.equal((await get(port, "/", { host: "evil.example" })).status, 403);
  for (const page of ["/", "/index.html", "/panel.js"]) assert.equal((await get(port, page)).status, 404, page);
  assert.match(String(ok.headers["content-security-policy"]), /default-src 'none'/);
  assert.equal((await get(port, "/api/usage", { "x-dotagents-token": "secret" }, "POST")).status, 405);
  assert.equal((await get(port, "/../package.json")).status, 404);
  for (const unknown of ["/api/nothing", "/api/constructor", "/api/usage/"]) assert.equal((await get(port, unknown, { "x-dotagents-token": "secret" })).status, 404, unknown);
});

test("every answer carries the API version, and a read that fails answers its error instead of stopping the server", async (t) => {
  let broken = true;
  const server = await startServer({
    port: 0,
    read: () => {
      if (broken) throw new Error("profiles.json is not valid JSON");
      return { profiles: [] };
    },
    token: "secret",
  });
  t.after(() => server.close());
  const failed = await get(server.port, "/api/usage", { "x-dotagents-token": "secret" });
  assert.equal(failed.status, 200);
  assert.deepEqual(JSON.parse(failed.body), { apiVersion: 3, error: "profiles.json is not valid JSON" });
  broken = false;
  const ok = await get(server.port, "/api/usage", { "x-dotagents-token": "secret" });
  assert.deepEqual(JSON.parse(ok.body), { apiVersion: 3, profiles: [] });
});

test("a read that fails is written to core.log once, with its stack and without the token in it", async (t) => {
  fs.rmSync(logFile("core"), { force: true });
  const server = await startServer({
    port: 0,
    read: () => {
      throw new Error('refresh failed: {"accessToken":"sk-ant-oat01-SECRET123"}');
    },
    token: "secret",
  });
  t.after(() => server.close());
  await get(server.port, "/api/usage", { "x-dotagents-token": "secret" });
  await get(server.port, "/api/usage", { "x-dotagents-token": "secret" });
  const text = fs.readFileSync(logFile("core"), "utf8");
  assert.equal(text.match(/error start read: /g)?.length, 1);
  assert.match(text, /\n {2}at /);
  assert.ok(!text.includes("sk-ant-oat01-SECRET123"));
});

test("the event stream sends the usage at once, with the token in the query (EventSource sends no headers)", async (t) => {
  const server = await startServer({ port: 0, read: () => ({ version: 1, profiles: [] }), token: "secret", pollMs: 50 });
  t.after(() => server.close());
  assert.equal((await get(server.port, "/api/events")).status, 401);
  const event = await firstEvent(server.port, "/api/events?token=secret");
  assert.match(event, /event: usage\ndata: \{"apiVersion":3,"version":1,"profiles":\[\]\}/);
});

// The accounts tab's actions: POST only, with the token in the header (never the URL), JSON in, and
// only the actions the server was given.
function post(port: number, path: string, body: string, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-length": Buffer.byteLength(body), ...headers } }, (res) => {
      let data = "";
      res.on("data", (d) => (data += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("an action runs only by POST, with the token in the header and a JSON body, and answers what it returns", async (t) => {
  const calls: unknown[] = [];
  const server = await startServer({
    port: 0,
    read: () => ({}),
    token: "secret",
    actions: { switch: (body) => (calls.push(body), { status: 200, body: { ok: true } }) },
  });
  t.after(() => server.close());
  const { port } = server;
  const json = { "content-type": "application/json", "x-dotagents-token": "secret" };
  const body = JSON.stringify({ profile: "work" });
  assert.equal((await post(port, "/api/switch", body, { "content-type": "application/json" })).status, 401);
  assert.equal((await post(port, "/api/switch?token=secret", body, { "content-type": "application/json" })).status, 401, "never the token in the URL");
  assert.equal((await post(port, "/api/switch", body, { ...json, host: "evil.example" })).status, 403);
  assert.equal((await post(port, "/api/switch", body, { "x-dotagents-token": "secret", "content-type": "text/plain" })).status, 415);
  assert.equal((await post(port, "/api/switch", "{not json", json)).status, 400);
  assert.equal((await post(port, "/api/switch", JSON.stringify({ profile: "x".repeat(5000) }), json)).status, 413);
  assert.equal((await post(port, "/api/nothing", body, json)).status, 405);
  assert.equal((await post(port, "/api/usage", body, json)).status, 405, "a read is no action");
  assert.equal((await get(port, "/api/switch", { "x-dotagents-token": "secret" })).status, 405);
  assert.deepEqual(calls, [], "nothing ran yet");
  const ok = await post(port, "/api/switch", body, json);
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { apiVersion: 3, ok: true });
  assert.deepEqual(calls, [{ profile: "work" }]);
});
