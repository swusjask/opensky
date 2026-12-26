// Localhost HTTP bridge for triggering OpenSky Desktop from local tools.
// Binds strictly to 127.0.0.1 with constant-time bearer token authentication.
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 47831;
const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;

function defaultTokenPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".config", "opensky", "bridge-token");
}

function resolveToken({
  env = process.env,
  tokenPath = defaultTokenPath(),
} = {}) {
  const fromEnv =
    typeof env.OPENSKY_BRIDGE_TOKEN === "string"
      ? env.OPENSKY_BRIDGE_TOKEN.trim()
      : "";
  if (fromEnv) return { token: fromEnv, tokenPath: null };

  try {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing) {
      try {
        fs.chmodSync(tokenPath, 0o600);
      } catch {}
      return { token: existing, tokenPath };
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  const token = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(tokenPath, 0o600);
  } catch {}
  return { token, tokenPath };
}

function isAuthorized(authHeader, expectedToken) {
  if (
    typeof authHeader !== "string" ||
    typeof expectedToken !== "string" ||
    !expectedToken
  ) {
    return false;
  }
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const provided = Buffer.from(authHeader.slice(prefix.length).trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length === 0 || provided.length !== expected.length)
    return false;
  return crypto.timingSafeEqual(provided, expected);
}

function parsePort(value, fallback = DEFAULT_PORT) {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw Error("Invalid OPENSKY_BRIDGE_PORT: " + value);
  }
  return num;
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(Error(message), { status }));
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(413, "Request body too large");
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(
            Object.assign(Error("JSON object expected"), { status: 400 }),
          );
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", (err) => fail(400, err.message));
  });
}

function formatOutcome(kind, data, reason) {
  const ok = kind === "done" || kind === "reply" || kind === "note";
  const extra = reason ? { reason } : {};
  if (typeof data === "string") {
    return { ok, kind, text: data, ...extra };
  }
  if (data && typeof data === "object") {
    const text = [data.title, data.text].filter(Boolean).join(": ");
    return { ok, kind, text, notice: data, ...extra };
  }
  return { ok, kind, text: "", ...extra };
}

async function waitForProgram(
  atApp,
  {
    signal,
    delay,
    check,
    initialDelayMs = 220,
    maxAttempts = 20,
    intervalMs = 100,
    settleMs = 60,
  } = {},
) {
  await delay(initialDelayMs);
  signal?.throwIfAborted();
  if (!atApp) return false;
  if (atApp()) return true;
  for (let i = 0; i < maxAttempts; i++) {
    if (check) await check();
    signal?.throwIfAborted();
    if (atApp()) {
      if (settleMs > 0) await delay(settleMs);
      signal?.throwIfAborted();
      return true;
    }
    await delay(intervalMs);
    signal?.throwIfAborted();
  }
  return Boolean(atApp());
}

function createBridge({
  version = "0.0.0",
  isBusy = () => false,
  dispatch,
  stop = () => {},
  port,
  env = process.env,
  tokenPath,
  waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
} = {}) {
  if (env.OPENSKY_BRIDGE_DISABLED === "1") {
    return {
      disabled: true,
      port: null,
      tokenPath: null,
      start: async () => null,
      close: async () => {},
      notifyEnd: () => {},
      notifyStop: () => {},
    };
  }

  if (typeof dispatch !== "function") {
    throw Error("createBridge requires a dispatch function");
  }

  const listenPort = parsePort(port ?? env.OPENSKY_BRIDGE_PORT, DEFAULT_PORT);
  const { token, tokenPath: resolvedTokenPath } = resolveToken({
    env,
    tokenPath: tokenPath ?? defaultTokenPath(),
  });

  let server = null;
  let boundPort = null;
  let pendingWait = null;

  function settlePending(statusCode, payload) {
    const current = pendingWait;
    if (!current) return;
    pendingWait = null;
    clearTimeout(current.timer);
    current.resolve({ statusCode, payload });
  }

  function notifyEnd(kind, data, reason) {
    settlePending(200, formatOutcome(kind, data, reason));
  }

  function notifyStop(reason = "Stopped") {
    settlePending(200, { ok: false, kind: "stopped", text: reason });
  }

  async function handleRequest(req, res) {
    if (!isAuthorized(req.headers.authorization, token)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }

    const url = new URL(req.url || "/", `http://${DEFAULT_HOST}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        busy: Boolean(isBusy()),
        version,
      });
    }

    if (req.method === "POST" && pathname === "/stop") {
      const wasBusy = Boolean(isBusy()) || Boolean(pendingWait);
      if (wasBusy) {
        try {
          stop();
        } finally {
          notifyStop("Stopped");
        }
      }
      return sendJson(res, 200, { ok: true, stopped: wasBusy });
    }

    if (req.method === "POST" && pathname === "/run") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.status || 400, {
          ok: false,
          error: err.message,
        });
      }

      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) {
        return sendJson(res, 400, {
          ok: false,
          error: "prompt must be a non-empty string",
        });
      }

      if (isBusy() || pendingWait) {
        return sendJson(res, 409, { ok: false, error: "Opensky is busy" });
      }

      const wait = body.wait === true;
      if (!wait) {
        try {
          Promise.resolve(dispatch(prompt)).catch(() => {});
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
        return sendJson(res, 202, { ok: true, accepted: true });
      }

      const outcomePromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          settlePending(504, {
            ok: false,
            kind: "timeout",
            error: "Timed out waiting for run completion",
          });
        }, waitTimeoutMs);
        timer.unref?.();
        pendingWait = { resolve, timer };
      });

      try {
        await Promise.resolve(dispatch(prompt));
      } catch (err) {
        settlePending(500, { ok: false, kind: "error", error: err.message });
      }

      // If dispatch returned without starting a busy run and without calling notifyEnd/notifyStop.
      if (pendingWait && !isBusy()) {
        settlePending(200, {
          ok: false,
          kind: "not_started",
          text: "Request did not start. Check AI provider configuration.",
        });
      }

      const { statusCode, payload } = await outcomePromise;
      return sendJson(res, statusCode, payload);
    }

    return sendJson(res, 404, { ok: false, error: "Not found" });
  }

  function start() {
    if (server) return Promise.resolve(boundPort);
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          sendJson(res, 500, {
            ok: false,
            error: err.message || "Internal error",
          });
        });
      });
      srv.once("error", reject);
      srv.listen(listenPort, DEFAULT_HOST, () => {
        srv.removeListener("error", reject);
        server = srv;
        boundPort = srv.address().port;
        resolve(boundPort);
      });
    });
  }

  function close() {
    settlePending(503, {
      ok: false,
      kind: "closed",
      error: "Bridge server closing",
    });
    if (!server) return Promise.resolve();
    const srv = server;
    server = null;
    boundPort = null;
    return new Promise((resolve) => {
      srv.close(() => resolve());
    });
  }

  return {
    disabled: false,
    get port() {
      return boundPort;
    },
    tokenPath: resolvedTokenPath,
    start,
    close,
    notifyEnd,
    notifyStop,
  };
}

module.exports = {
  DEFAULT_HOST,
  DEFAULT_PORT,
  defaultTokenPath,
  resolveToken,
  isAuthorized,
  waitForProgram,
  createBridge,
};
