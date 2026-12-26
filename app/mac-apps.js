// Safe dynamic discovery of installed macOS .app bundles.
// Only real directories ending in .app inside standard Applications folders are allowed.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_CACHE_MS = 30_000;
const MAX_APPS = 200;

function defaultMacAppDirs(homeDir = os.homedir()) {
  return [
    "/Applications",
    "/System/Applications",
    path.join(homeDir, "Applications"),
  ];
}

function normalizeAppKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\.app$/, "");
}

function safeBundleName(base) {
  return (
    typeof base === "string" &&
    base.length > 0 &&
    base.length <= 80 &&
    !base.startsWith("-") &&
    !/[\p{Cc}\p{Cf}/\\]/u.test(base)
  );
}

function discoverMacApps({ dirs, maxEntries = MAX_APPS } = {}) {
  const roots = dirs ?? defaultMacAppDirs();
  const apps = new Map();
  for (const dir of roots) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (apps.size >= maxEntries) return apps;
      if (!entry.endsWith(".app")) continue;
      const base = entry.slice(0, -4);
      if (!safeBundleName(base)) continue;
      const fullPath = path.join(dir, entry);
      try {
        if (!fs.statSync(fullPath).isDirectory()) continue;
      } catch {
        continue;
      }
      const key = normalizeAppKey(base);
      if (key && !apps.has(key)) {
        apps.set(key, { name: base, path: fullPath });
      }
    }
  }
  return apps;
}

let cached = null;
let cachedAt = 0;

function getMacApps({ dirs, cacheMs = DEFAULT_CACHE_MS } = {}) {
  if (dirs) return discoverMacApps({ dirs });
  const now = Date.now();
  if (cached && now - cachedAt < cacheMs) return cached;
  cached = discoverMacApps();
  cachedAt = now;
  return cached;
}

function macAppTarget(name, options) {
  const key = normalizeAppKey(name);
  if (!key) return null;
  return getMacApps(options).get(key) ?? null;
}

function clearMacAppsCache() {
  cached = null;
  cachedAt = 0;
}

module.exports = {
  defaultMacAppDirs,
  normalizeAppKey,
  discoverMacApps,
  getMacApps,
  macAppTarget,
  clearMacAppsCache,
};
