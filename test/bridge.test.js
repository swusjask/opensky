const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createBridge, resolveToken, isAuthorized } = require("../app/bridge");

async function request(port, method, route, { token, body, rawBody } = {}) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    headers["content-type"] = "application/json";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers,
    body: payload,
  });
  const json = await res.json();
  return { status: res.status, json };
}

test("resolveToken generates and persists a 0600 hex token and reuses it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-bridge-"));
  const tokenPath = path.join(dir, "opensky", "bridge-token");
  try {
    const first = resolveToken({ env: {}, tokenPath });
    assert.match(first.token, /^[0-9a-f]{64}$/);
    assert.equal(first.tokenPath, tokenPath);
    if (process.platform !== "win32") {
      const mode = fs.statSync(tokenPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    const second = resolveToken({ env: {}, tokenPath });
    assert.equal(second.token, first.token);

    const fromEnv = resolveToken({
      env: { OPENSKY_BRIDGE_TOKEN: "custom-secret-token" },
      tokenPath,
    });
    assert.equal(fromEnv.token, "custom-secret-token");
    assert.equal(fromEnv.tokenPath, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("isAuthorized enforces Bearer prefix and constant-time match", () => {
  assert.equal(isAuthorized("Bearer secret123", "secret123"), true);
  assert.equal(isAuthorized("Bearer wrong", "secret123"), false);
  assert.equal(isAuthorized("Basic secret123", "secret123"), false);
  assert.equal(isAuthorized("", "secret123"), false);
  assert.equal(isAuthorized(undefined, "secret123"), false);
});

test("bridge respects OPENSKY_BRIDGE_DISABLED=1", async () => {
  const bridge = createBridge({
    env: { OPENSKY_BRIDGE_DISABLED: "1" },
    dispatch: () => {},
  });
  assert.equal(bridge.disabled, true);
  assert.equal(await bridge.start(), null);
  await bridge.close();
});

test("bridge enforces auth, health, async/wait run, 400/409, and stop", async () => {
  let busy = false;
  const dispatched = [];
  let stopCalls = 0;

  const bridge = createBridge({
    version: "0.9.17-test",
    port: 0,
    env: { OPENSKY_BRIDGE_TOKEN: "test-bridge-token" },
    isBusy: () => busy,
    dispatch: (prompt) => {
      dispatched.push(prompt);
      busy = true;
    },
    stop: () => {
      stopCalls += 1;
      busy = false;
    },
  });

  const port = await bridge.start();
  try {
    // Missing and wrong bearer tokens return 401.
    const noAuth = await request(port, "GET", "/health");
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json.ok, false);

    const badAuth = await request(port, "GET", "/health", { token: "wrong" });
    assert.equal(badAuth.status, 401);

    // Valid token GET /health returns 200 with busy state and version.
    const health1 = await request(port, "GET", "/health", {
      token: "test-bridge-token",
    });
    assert.equal(health1.status, 200);
    assert.deepEqual(health1.json, {
      ok: true,
      busy: false,
      version: "0.9.17-test",
    });

    // POST /run rejects empty prompt and invalid JSON with 400.
    const empty = await request(port, "POST", "/run", {
      token: "test-bridge-token",
      body: { prompt: "   " },
    });
    assert.equal(empty.status, 400);

    const badJson = await request(port, "POST", "/run", {
      token: "test-bridge-token",
      rawBody: "{not-json",
    });
    assert.equal(badJson.status, 400);

    // Async POST /run returns 202 and sets busy; second run gets 409.
    const accepted = await request(port, "POST", "/run", {
      token: "test-bridge-token",
      body: { prompt: "open Safari" },
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(accepted.json, { ok: true, accepted: true });
    assert.deepEqual(dispatched, ["open Safari"]);

    const health2 = await request(port, "GET", "/health", {
      token: "test-bridge-token",
    });
    assert.equal(health2.json.busy, true);

    const conflict = await request(port, "POST", "/run", {
      token: "test-bridge-token",
      body: { prompt: "scroll down" },
    });
    assert.equal(conflict.status, 409);

    // POST /stop stops active run cleanly; second stop reports stopped: false.
    const stopped1 = await request(port, "POST", "/stop", {
      token: "test-bridge-token",
    });
    assert.equal(stopped1.status, 200);
    assert.deepEqual(stopped1.json, { ok: true, stopped: true });
    assert.equal(stopCalls, 1);

    const stopped2 = await request(port, "POST", "/stop", {
      token: "test-bridge-token",
    });
    assert.equal(stopped2.status, 200);
    assert.deepEqual(stopped2.json, { ok: true, stopped: false });
    assert.equal(stopCalls, 1);

    // POST /run with wait: true resolves when notifyEnd fires.
    const waitPromise = request(port, "POST", "/run", {
      token: "test-bridge-token",
      body: { prompt: "what is on screen?", wait: true },
    });
    await new Promise((r) => setTimeout(r, 20));
    busy = false;
    bridge.notifyEnd("reply", "Safari is open.");

    const waitRes = await waitPromise;
    assert.equal(waitRes.status, 200);
    assert.deepEqual(waitRes.json, {
      ok: true,
      kind: "reply",
      text: "Safari is open.",
    });
    assert.deepEqual(dispatched, ["open Safari", "what is on screen?"]);

    // POST /run with wait: true resolves cleanly if stopped mid-flight.
    const waitStopPromise = request(port, "POST", "/run", {
      token: "test-bridge-token",
      body: { prompt: "long task", wait: true },
    });
    await new Promise((r) => setTimeout(r, 20));
    const stopMid = await request(port, "POST", "/stop", {
      token: "test-bridge-token",
    });
    assert.equal(stopMid.status, 200);
    assert.equal(stopMid.json.stopped, true);

    const waitStopRes = await waitStopPromise;
    assert.equal(waitStopRes.status, 200);
    assert.deepEqual(waitStopRes.json, {
      ok: false,
      kind: "stopped",
      text: "Stopped",
    });
  } finally {
    await bridge.close();
  }
});
