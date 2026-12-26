const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createBridge,
  resolveToken,
  isAuthorized,
  waitForProgram,
} = require("../app/bridge");
const { Guard } = require("../app/controls/guard");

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

    // Bridge propagates optional pause reason tag on notice outcomes.
    const reasonPromise = request(port, "POST", "/run", {
      token: "test-bridge-token",
      body: { prompt: "open Discord", wait: true },
    });
    await new Promise((r) => setTimeout(r, 20));
    busy = false;
    bridge.notifyEnd(
      "notice",
      { title: "Paused", text: "The target changed. Ask again." },
      "app_not_front",
    );
    const reasonRes = await reasonPromise;
    assert.equal(reasonRes.status, 200);
    assert.equal(reasonRes.json.ok, false);
    assert.equal(reasonRes.json.reason, "app_not_front");
  } finally {
    await bridge.close();
  }
});

test("waitForProgram polls until app is frontmost and still aborts on user takeover", async () => {
  const noDelay = async () => {};
  let polls = 0;
  const ok = await waitForProgram(() => ++polls >= 4, {
    delay: noDelay,
    maxAttempts: 10,
  });
  assert.equal(ok, true);
  assert.equal(polls, 4);

  const timedOut = await waitForProgram(() => false, {
    delay: noDelay,
    maxAttempts: 3,
  });
  assert.equal(timedOut, false);

  await assert.rejects(
    waitForProgram(() => false, {
      delay: noDelay,
      maxAttempts: 5,
      check: async () => {
        throw Error("Paused · You took control");
      },
    }),
    /You took control/,
  );
});

test("Guard recovers from untouched AX mismatch via lookAgain but stops on approval or window change", async () => {
  let focusedWindow = {
    window: "discord:1",
    frame: { x: 0, y: 0, w: 1000, h: 1000 },
    clicks: 0,
    strokes: 0,
  };
  let matchesResult = false;
  const guard = new Guard({
    bounds: () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
    access: {
      run: async (method) => {
        if (method === "matches") return matchesResult;
        if (method === "focus") return focusedWindow;
        return null;
      },
      focus: async () => focusedWindow,
      close: () => {},
    },
    read: async () => "frame-1",
    approve: async () => ({ clicks: 0, strokes: 0 }),
    patchMatches: () => true,
    delay: async () => {},
    reviewMode: () => "never",
    clicks: () => 0,
    strokes: () => 0,
  });

  const step = { action: "click", x: 100, y: 200 };
  const target = {
    window: "discord:1",
    control: { id: "c1", x: 90, y: 190, width: 20, height: 20 },
  };
  guard.observation = {
    frame: "frame-1",
    map: null,
    focus: Promise.resolve(focusedWindow),
    at: 0,
  };
  guard.capture = {
    observation: guard.observation,
    goal: { step, item: { target } },
  };

  // Untouched AX mismatch produces redrawn with ax_mismatch reason and lookAgain recovers.
  const err1 = await guard
    .recheck({ frame: "frame-1", target }, step)
    .catch((e) => e);
  assert.equal(err1.reason, "ax_mismatch");
  assert.ok(err1.redrawn);
  const recovery = await guard.lookAgain(err1, []);
  assert.match(recovery, /screen changed before the next step/i);

  // If the user switched windows, lookAgain refuses to recover.
  const err2 = await guard
    .recheck({ frame: "frame-1", target }, step)
    .catch((e) => e);
  focusedWindow = { ...focusedWindow, window: "safari:2" };
  assert.equal(await guard.lookAgain(err2, []), null);

  // If human approval was answered, AX mismatch is a hard stale stop (no lookAgain).
  focusedWindow = { ...focusedWindow, window: "discord:1" };
  guard.answered = true;
  const err3 = await guard
    .recheck({ frame: "frame-1", target }, step)
    .catch((e) => e);
  assert.equal(err3.reason, "ax_mismatch");
  assert.equal(err3.redrawn, undefined);
  assert.equal(await guard.lookAgain(err3, []), null);

  // Untouched focus-frame shift in recheck produces redrawn with recheck_focus_changed and recovers.
  guard.answered = false;
  guard.looks = 0;
  const shifted = {
    ...focusedWindow,
    frame: { x: 0, y: 0, w: 980, h: 1000 },
  };
  const err4 = await guard
    .recheck({ frame: "frame-1", focus: shifted }, step)
    .catch((e) => e);
  assert.equal(err4.reason, "recheck_focus_changed");
  assert.ok(err4.redrawn);
  assert.match(
    await guard.lookAgain(err4, []),
    /screen changed before the next step/i,
  );

  // Every stale() call in app/controls/guard.js must pass a non-empty reason tag.
  const guardSource = fs.readFileSync(
    path.join(__dirname, "../app/controls/guard.js"),
    "utf8",
  );
  assert.equal(/\bstale\(\s*\)/.test(guardSource), false);
});

test("bridge wait:true returns structured 504 JSON with diagnostics even when dispatch hangs forever", async () => {
  let busy = false;
  let stopCalled = 0;
  const bridge = createBridge({
    version: "0.9.17-test",
    port: 0,
    waitTimeoutMs: 120,
    env: { OPENSKY_BRIDGE_TOKEN: "hang-token" },
    isBusy: () => busy,
    dispatch: () => {
      busy = true;
      return new Promise(() => {}); // Never resolves (simulates stalled provider)
    },
    stop: () => {
      stopCalled += 1;
      busy = false;
    },
  });
  const port = await bridge.start();
  try {
    const reqPromise = request(port, "POST", "/run", {
      token: "hang-token",
      body: { prompt: "open Discord and click Fada's Friends", wait: true },
    });
    await new Promise((r) => setTimeout(r, 20));
    bridge.notifyStatus("Looking at your screen");
    bridge.notifyStep({ action: "press", text: "primary+k" });
    bridge.notifyStep({ action: "type", text: "secret-should-not-leak" });

    const res = await reqPromise;
    assert.equal(res.status, 504);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.kind, "timeout");
    assert.equal(res.json.reason, "bridge_timeout");
    assert.equal(res.json.lastStatus, "Looking at your screen");
    assert.equal(res.json.stepCount, 2);
    // Typed text must never leak into diagnostics.
    assert.deepEqual(res.json.lastStep, { action: "type" });
    assert.equal(stopCalled, 1);
  } finally {
    await bridge.close();
  }
});

test("Guard lookAgain recovers untouched click on never-calm Electron redraw up to bound and tags unsettled_redraw_limit", async () => {
  let focusedWindow = {
    window: "discord:1",
    frame: { x: 0, y: 0, w: 1000, h: 1000 },
    clicks: 0,
    strokes: 0,
  };
  let frameSeq = 0;
  const guard = new Guard({
    bounds: () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
    access: {
      run: async (method) => (method === "focus" ? focusedWindow : null),
      focus: async () => focusedWindow,
      close: () => {},
    },
    read: async () => `frame-${++frameSeq}`,
    approve: async () => ({ clicks: 0, strokes: 0 }),
    // Simulate a live Electron surface (Discord) whose patch keeps animating.
    patchMatches: () => false,
    delay: async () => {},
    reviewMode: () => "never",
    clicks: () => 0,
    strokes: () => 0,
  });

  const click = { action: "click", x: 100, y: 200 };
  guard.observation = {
    frame: "frame-0",
    map: null,
    focus: guard.focused(),
    at: 0,
  };

  // Up to 2 bounded re-observations succeed when the user did not interfere.
  for (let i = 0; i < 2; i++) {
    const err = await guard.before(click, async () => {}).catch((e) => e);
    assert.equal(err.reason, "before_patch_mismatch");
    const recovered = await guard.lookAgain(err, []);
    assert.match(recovered, /screen changed before the next step/i);
    guard.skipped = false;
  }

  // The 3rd consecutive unsettled redraw stops with unsettled_redraw_limit.
  const errLimit = await guard.before(click, async () => {}).catch((e) => e);
  assert.equal(await guard.lookAgain(errLimit, []), null);
  assert.equal(errLimit.reason, "unsettled_redraw_limit");

  // Typing on a never-calm surface still stops with unsettled_redraw.
  guard.looks = 0;
  guard.unplaced = false;
  focusedWindow = {
    ...focusedWindow,
    field: { id: "f1", x: 10, y: 10, width: 100, height: 30 },
  };
  guard.observation = {
    frame: "frame-0",
    map: null,
    focus: guard.focused(),
    at: 0,
  };
  const typeErr = Object.assign(
    Error("Paused · The target changed. Ask again."),
    {
      redrawn: {
        step: { action: "type", text: "hi" },
        area: null,
        lively: false,
        pressed: false,
      },
      reason: "before_patch_mismatch",
    },
  );
  assert.equal(await guard.lookAgain(typeErr, []), null);
  assert.equal(typeErr.reason, "unsettled_redraw");
});

test("Guard stayed allows untouched same-app/null focus blips on click, but stops with detail on app switch or user input", async () => {
  let activeApp = { id: "com.hnc.Discord", name: "Discord" };
  let activeFocus = {
    window: "discord:main",
    frame: { x: 0, y: 0, w: 1000, h: 1000 },
  };
  let clicks = 0;
  let strokes = 0;
  const guard = new Guard({
    bounds: () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
    front: () => activeApp,
    access: {
      run: async (method) => (method === "focus" ? activeFocus : null),
      focus: async () => activeFocus,
      close: () => {},
    },
    read: async () => "frame-1",
    approve: async () => ({ clicks: 0, strokes: 0 }),
    patchMatches: () => true,
    delay: async () => {},
    reviewMode: () => "never",
    clicks: () => clicks,
    strokes: () => strokes,
  });

  const click = { action: "click", x: 81, y: 305 };
  const makeErr = () =>
    Object.assign(Error("Paused · The target changed. Ask again."), {
      redrawn: { step: click, area: null, lively: false, pressed: false },
      reason: "before_patch_mismatch",
    });

  // 1. Same-app window change (e.g. Discord Quick Switcher / popout) with 0 user input recovers.
  guard.observation = {
    frame: "frame-0",
    map: null,
    focus: guard.focused(),
    at: 0,
  };
  await guard.observation.focus;
  activeFocus = {
    window: "discord:popout",
    frame: { x: 0, y: 0, w: 1000, h: 1000 },
  };
  assert.match(
    await guard.lookAgain(makeErr(), []),
    /screen changed before the next step/i,
  );

  // 2. Transient AX focus null blip while Discord stays frontmost with 0 user input recovers.
  guard.looks = 0;
  activeFocus = {
    window: "discord:main",
    frame: { x: 0, y: 0, w: 1000, h: 1000 },
  };
  guard.observation = {
    frame: "frame-0",
    map: null,
    focus: guard.focused(),
    at: 0,
  };
  await guard.observation.focus;
  activeFocus = null;
  assert.match(
    await guard.lookAgain(makeErr(), []),
    /screen changed before the next step/i,
  );

  // 3. Genuine user switch to another app stops with user_window_changed and before/after detail.
  guard.looks = 0;
  activeFocus = {
    window: "discord:main",
    frame: { x: 0, y: 0, w: 1000, h: 1000 },
  };
  guard.observation = {
    frame: "frame-0",
    map: null,
    focus: guard.focused(),
    at: 0,
  };
  await guard.observation.focus;
  activeApp = { id: "com.apple.Safari", name: "Safari" };
  activeFocus = { window: "safari:1", frame: { x: 0, y: 0, w: 1000, h: 1000 } };
  const switchErr = makeErr();
  assert.equal(await guard.lookAgain(switchErr, []), null);
  assert.equal(switchErr.reason, "user_window_changed");
  assert.deepEqual(switchErr.detail, {
    beforeApp: "com.hnc.Discord",
    afterApp: "com.apple.Safari",
    beforeWindow: "discord:main",
    afterWindow: "safari:1",
    clicksDelta: 0,
    strokesDelta: 0,
  });

  // 4. Genuine user click inside same app stops with user_window_changed and clicksDelta = 1.
  guard.looks = 0;
  activeApp = { id: "com.hnc.Discord", name: "Discord" };
  activeFocus = {
    window: "discord:main",
    frame: { x: 0, y: 0, w: 1000, h: 1000 },
  };
  guard.observation = {
    frame: "frame-0",
    map: null,
    focus: guard.focused(),
    at: 0,
  };
  await guard.observation.focus;
  clicks = 1;
  activeFocus = {
    window: "discord:other",
    frame: { x: 0, y: 0, w: 1000, h: 1000 },
  };
  const inputErr = makeErr();
  assert.equal(await guard.lookAgain(inputErr, []), null);
  assert.equal(inputErr.reason, "user_window_changed");
  assert.equal(inputErr.detail.clicksDelta, 1);
});
