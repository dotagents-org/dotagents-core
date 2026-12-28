import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { REPO } from "../helpers.ts";

const cli = path.join(REPO, "cli.ts");

test("start --dry-run previews the listener without creating state", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-start-preview-"));
  const state = path.join(root, "state");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [cli, "start", "--port", "0", "--dry-run"], {
    env: { ...process.env, HOME: root, USERPROFILE: root, DOTAGENTS_STATE_DIR: state },
    encoding: "utf8",
    timeout: 3_000,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /would start the local API on 127\.0\.0\.1 at a free port/i);
  assert.equal(fs.existsSync(state), false);
});

test("start actions reject missing profiles and sides and preserve provider desktop policy", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-start-actions-"));
  const state = path.join(root, "state");
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "profiles.json"), JSON.stringify({ version: 2, profiles: [
    { name: "claude", configDir: path.join(root, "claude-profile"), color: "#D77655", default: true },
    { name: "chatgpt", provider: "chatgpt", configDir: path.join(root, "codex-profile"), color: "#376B80" },
    { name: "turing", configDir: path.join(root, "claude-turing"), color: "#D77655" },
    { name: "turing", provider: "chatgpt", configDir: path.join(root, "codex-turing"), color: "#D77655" },
  ] }));
  fs.writeFileSync(path.join(state, "machine.json"), JSON.stringify({ version: 1, peer: { name: "Windows", home: path.join(root, "peer"), nativeHome: "C:\\Users\\test" } }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const child = spawn(process.execPath, [cli, "start", "--port", "0"], { env: { ...process.env, HOME: root, USERPROFILE: root, DOTAGENTS_STATE_DIR: state, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` }, stdio: "ignore" });
  // Wait for start to exit before removing its state: on macOS it may still be writing there.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let address: { port: number; token: string } | undefined;
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(path.join(state, "start.json"))) { address = JSON.parse(fs.readFileSync(path.join(state, "start.json"), "utf8")); break; }
    if (child.exitCode !== null) throw new Error(`start exited ${child.exitCode}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(address, "start.json was written");
  const ask = async (action: string, body: object) => {
    const res = await fetch(`http://127.0.0.1:${address.port}/api/${action}`, { method: "POST", headers: { "x-dotagents-token": address.token, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as { ok: boolean; detail: string; next?: string } };
  };
  assert.deepEqual(await ask("switch", { profile: "missing" }), { status: 404, body: { apiVersion: 3, ok: false, detail: "no such profile" } });
  // A name a Claude and a ChatGPT profile share needs the provider, as on the command line
  const twin = { status: 409, body: { apiVersion: 3, ok: false, detail: "turing is both a claude and a chatgpt profile; say which with --provider claude or --provider chatgpt" } };
  assert.deepEqual(await ask("switch", { profile: "turing" }), twin);
  assert.deepEqual(await ask("desktop", { profile: "turing" }), twin);
  assert.equal((await ask("switch", { profile: "turing", provider: "gemini" })).status, 404);
  assert.deepEqual(await ask("switch", { profile: "claude", side: "nowhere" }), { status: 404, body: { apiVersion: 3, ok: false, detail: "no such side" } });
  assert.equal((await ask("switch", { profile: "claude" })).status, 409);
  const folder = path.join(root, "claude-profile");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fake-access", refreshToken: "fake-refresh", expiresAt: Date.now() + 60_000 } }));
  fs.writeFileSync(path.join(folder, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "fake-account", emailAddress: "fake@example.invalid" } }));
  // The sides are WSL here and Windows there, as machine.json says: not so on Windows itself.
  if (process.platform !== "win32") {
    // A switch that went through says what to do next, as the switch command does
    const next = "New Claude Code sessions open in it. The ones already open stay in their account until you restart them.";
    // Here the account changed and the other side failed: the sessions here still need next
    const partial = await ask("switch", { profile: "claude" });
    assert.equal(partial.status, 502, "a local switch reports a failed peer result");
    assert.equal(partial.body.next, next);
    // Already the current one: nothing changed, nothing to do
    assert.deepEqual(await ask("switch", { profile: "claude", side: "WSL" }), { status: 200, body: { apiVersion: 3, ok: true, detail: "now claude" } });
    assert.equal((await ask("switch", { profile: "claude", side: "Windows" })).status, 502);
    // The Windows side's switch runs powershell.exe from /mnt/c, which only WSL has.
    if (fs.existsSync("/mnt/c")) {
      const powershell = path.join(bin, "powershell.exe");
      // Already the current one there: no next
      fs.writeFileSync(powershell, "#!/bin/sh\necho 'ok           C:/Users/me/.config/dotagents/current.json  (claude is already the current one)'\nexit 0\n", { mode: 0o755 });
      assert.deepEqual(await ask("switch", { profile: "claude", side: "Windows" }), { status: 200, body: { apiVersion: 3, ok: true, detail: "Windows: claude" } });
      // It changed there: next, also when the switch there failed after it
      fs.writeFileSync(powershell, "#!/bin/sh\necho 'updated      C:/Users/me/.config/dotagents/current.json  (now claude)'\nexit 0\n", { mode: 0o755 });
      assert.deepEqual(await ask("switch", { profile: "claude", side: "Windows" }), { status: 200, body: { apiVersion: 3, ok: true, detail: "Windows: claude", next } });
      fs.writeFileSync(powershell, "#!/bin/sh\necho 'updated      C:/Users/me/.config/dotagents/current.json  (now claude)'\necho 'dotagents: it failed after that' >&2\nexit 1\n", { mode: 0o755 });
      const failed = await ask("switch", { profile: "claude", side: "Windows" });
      assert.deepEqual([failed.status, failed.body.next], [502, next]);
    }
  }
  assert.deepEqual(await ask("desktop", { profile: "missing" }), { status: 404, body: { apiVersion: 3, ok: false, detail: "no such profile" } });
  assert.equal((await ask("desktop", { profile: "chatgpt" })).status, 409);
  const claudeDesktop = await ask("desktop", { profile: "claude" });
  assert.doesNotMatch(claudeDesktop.body.detail, /has no Claude Desktop/);
});

test("what a switch reported before it threw stays with the error, so a slot written before it keeps its next", async () => {
  const { captureAsync, report } = await import("../../core/output/output.ts");
  await assert.rejects(
    captureAsync(async () => {
      report("updated", "/slot/auth.json", "now hopper");
      throw new Error("the registry of the slot couldn't be written");
    }),
    (err: Error & { events?: { kind: string; status?: string; detail?: string }[] }) => err.events?.some((e) => e.kind === "result" && e.status === "updated" && e.detail === "now hopper") === true,
  );
});
