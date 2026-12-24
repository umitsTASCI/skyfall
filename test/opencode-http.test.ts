import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOpenCodeServiceHttpRunner,
  openCodeServiceFilePath,
  parseOpenCodeServiceInfo,
} from "../src/providers/opencode-cli.ts";

test("opencode-cli: service info parsing accepts only loopback registrations", () => {
  assert.deepEqual(
    parseOpenCodeServiceInfo({
      url: "http://127.0.0.1:28894/some/path",
      password: "local-token",
      ignored: true,
    }),
    { url: "http://127.0.0.1:28894", password: "local-token" },
  );
  assert.deepEqual(parseOpenCodeServiceInfo({ url: "http://localhost:1234" }), {
    url: "http://localhost:1234",
  });
  assert.deepEqual(parseOpenCodeServiceInfo({ url: "https://[::1]:4321", password: "x" }), {
    url: "https://[::1]:4321",
    password: "x",
  });
  assert.equal(parseOpenCodeServiceInfo({ url: "http://192.168.1.10:28894" }), null);
  assert.equal(parseOpenCodeServiceInfo({ url: "https://api.example.com" }), null);
  assert.equal(parseOpenCodeServiceInfo({ url: "file:///tmp/service.json" }), null);
  assert.equal(parseOpenCodeServiceInfo({ url: "" }), null);
  assert.equal(parseOpenCodeServiceInfo({ url: "http://127.0.0.1:28894", password: 5 }), null);
  assert.equal(parseOpenCodeServiceInfo(null), null);
});

test("opencode-cli: service state path follows XDG state home or the user profile", () => {
  assert.equal(
    openCodeServiceFilePath({
      XDG_STATE_HOME: join(tmpdir(), "custom-state"),
    } as NodeJS.ProcessEnv),
    join(tmpdir(), "custom-state", "opencode", "service.json"),
  );
  assert.equal(
    openCodeServiceFilePath({
      USERPROFILE: join(tmpdir(), "home"),
    } as NodeJS.ProcessEnv),
    join(tmpdir(), "home", ".local", "state", "opencode", "service.json"),
  );
});

test("opencode-cli: loopback HTTP runner authenticates and maps responses", async () => {
  const seen: Array<{ method?: string; url?: string; auth?: string }> = [];
  let echoBody = "";
  const expectedAuth = `Basic ${Buffer.from("opencode:test-local-token").toString("base64")}`;
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    if (req.url === "/api/echo" && req.method === "POST") {
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        echoBody += chunk;
      });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.url === "/api/missing") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "not found" }));
      return;
    }
    if (req.url === "/api/rejected") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "invalid service token" }));
      return;
    }
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "unexpected" }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const dir = join(tmpdir(), "opencode", "skyfall-tests", "http-runner", randomUUID());
    mkdirSync(dir, { recursive: true });
    const statePath = join(dir, "service.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        url: `http://127.0.0.1:${address.port}`,
        password: "test-local-token",
      }),
      "utf8",
    );
    const runner = createOpenCodeServiceHttpRunner({ serviceFile: () => statePath });

    const echoed = await runner(
      { method: "POST", path: "/api/echo", body: { hello: "world", n: 2 } },
      { timeoutMs: 2000 },
    );
    assert.equal(echoed.exitCode, 0);
    assert.equal(echoed.stderr, "");
    assert.deepEqual(JSON.parse(echoed.stdout), { ok: true });
    assert.deepEqual(JSON.parse(echoBody), { hello: "world", n: 2 });
    assert.equal(seen[0]!.auth, expectedAuth);
    assert.equal(seen[0]!.method, "POST");

    const missing = await runner({ method: "GET", path: "/api/missing" }, { timeoutMs: 2000 });
    assert.equal(missing.exitCode, 1);
    assert.equal(missing.stderr, "HTTP 404 Not Found");
    assert.deepEqual(JSON.parse(missing.stdout), { message: "not found" });

    const rejected = await runner(
      { method: "POST", path: "/api/rejected", body: {} },
      { timeoutMs: 2000 },
    );
    assert.equal(rejected.exitCode, 1);
    assert.match(rejected.stderr, /HTTP 401/);
    assert.match(rejected.stdout, /invalid service token/);

    const controller = new AbortController();
    controller.abort();
    const before = seen.length;
    const aborted = await runner(
      { method: "GET", path: "/api/missing" },
      { timeoutMs: 2000, signal: controller.signal },
    );
    assert.equal(aborted.exitCode, null);
    assert.equal(aborted.stderr, "Aborted");
    assert.equal(seen.length, before);

    const rejectedPath = await runner({ method: "GET", path: "http://example.com/x" }, { timeoutMs: 2000 });
    assert.equal(rejectedPath.exitCode, null);
    assert.match(rejectedPath.stderr, /geçersiz/);

    const missingService = createOpenCodeServiceHttpRunner({
      serviceFile: () => join(dir, "does-not-exist.json"),
    });
    const none = await missingService({ method: "GET", path: "/api/missing" }, { timeoutMs: 2000 });
    assert.equal(none.exitCode, null);
    assert.match(none.stderr, /servisi/);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
