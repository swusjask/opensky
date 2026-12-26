const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAdapter } = require("../app/controls/mac");
const { hints } = require("../app/controls/map");
const { discoverMacApps, macAppTarget } = require("../app/mac-apps");

function mockMacLib(tree, { pid = 4242, acceptManualAX = true } = {}) {
  const strings = new Map();
  const arrays = new Map();
  const values = new Map();
  const bools = {
    true: { kind: "bool", value: true },
    false: { kind: "bool", value: false },
  };
  const setCalls = [];
  let nextId = 1;
  const tag = (kind, data) => {
    const ref = { id: nextId++, kind, ...data };
    return ref;
  };
  const makeStr = (s) => {
    const ref = tag("string", { value: s });
    strings.set(ref, s);
    return ref;
  };
  const makeVal = (kind, coords) => {
    const ref = tag("value", { vtype: kind, coords });
    values.set(ref, { vtype: kind, coords });
    return ref;
  };
  const makeArr = (items) => {
    const ref = tag("array", { items });
    arrays.set(ref, items);
    return ref;
  };
  const wrapAttr = (val) => {
    if (val === undefined || val === null) return null;
    if (typeof val === "boolean") return val ? bools.true : bools.false;
    if (typeof val === "string") return makeStr(val);
    if (Array.isArray(val)) return makeArr(val);
    if (val.x !== undefined && val.y !== undefined && val.width === undefined)
      return makeVal(1, [val.x, val.y]);
    if (val.width !== undefined && val.height !== undefined)
      return makeVal(2, [val.width, val.height]);
    return val;
  };

  const nodes = new Map();
  const appEl = tag("element", { pid, attrs: {} });
  const winEl = tag("element", { pid, attrs: {} });
  nodes.set(appEl, appEl);
  nodes.set(winEl, winEl);

  function buildNode(spec, parent) {
    const el = tag("element", {
      pid,
      attrs: { AXParent: parent, AXWindow: winEl, AXTopLevelUIElement: winEl },
    });
    for (const [k, v] of Object.entries(spec)) {
      if (k === "children") continue;
      el.attrs[k] = v;
    }
    if (spec.children) {
      el.attrs.AXChildren = spec.children.map((c) => buildNode(c, el));
    }
    nodes.set(el, el);
    return el;
  }

  winEl.attrs = {
    AXRole: "AXWindow",
    AXMinimized: false,
    AXPosition: { x: 0, y: 0 },
    AXSize: { width: 1000, height: 800 },
    AXChildren: tree.map((spec) => buildNode(spec, winEl)),
  };
  appEl.attrs = {
    AXFrontmost: true,
    AXHidden: false,
    AXFocusedWindow: winEl,
  };
  const sysEl = tag("element", {
    pid: 0,
    attrs: { AXFocusedApplication: appEl },
  });

  function findHit(list, x, y) {
    for (const el of list) {
      const pos = el.attrs.AXPosition;
      const size = el.attrs.AXSize;
      if (
        pos &&
        size &&
        x >= pos.x &&
        x <= pos.x + size.width &&
        y >= pos.y &&
        y <= pos.y + size.height
      ) {
        if (el.attrs.AXChildren) {
          const inner = findHit(el.attrs.AXChildren, x, y);
          if (inner) return inner;
        }
        return el;
      }
      if (el.attrs.AXChildren) {
        const inner = findHit(el.attrs.AXChildren, x, y);
        if (inner) return inner;
      }
    }
    return null;
  }

  const fns = {
    AXIsProcessTrusted: () => true,
    AXUIElementCreateSystemWide: () => sysEl,
    AXUIElementCreateApplication: () => appEl,
    AXUIElementGetPid: (el, out) => {
      out[0] = el?.pid ?? 0;
      return 0;
    },
    AXUIElementSetMessagingTimeout: () => 0,
    AXUIElementSetAttributeValue: (el, attrRef, val) => {
      const name = strings.get(attrRef);
      setCalls.push({ pid: el?.pid, name, val });
      return acceptManualAX ? 0 : -25205;
    },
    AXUIElementCopyAttributeValue: (el, attrRef, out) => {
      const name = strings.get(attrRef);
      const val = el?.attrs?.[name];
      if (val === undefined) return -25205;
      out[0] = wrapAttr(val);
      return out[0] ? 0 : -25212;
    },
    AXUIElementCopyMultipleAttributeValues: (el, arrRef, _opts, out) => {
      const names = arrays.get(arrRef).map((r) => strings.get(r));
      const res = names.map((n) => wrapAttr(el?.attrs?.[n]));
      out[0] = makeArr(res);
      return 0;
    },
    AXUIElementCopyAttributeValues: (el, attrRef, _start, max, out) => {
      const name = strings.get(attrRef);
      const val = el?.attrs?.[name];
      if (!Array.isArray(val)) return -25205;
      out[0] = makeArr(val.slice(0, max));
      return 0;
    },
    AXUIElementCopyElementAtPosition: (_app, x, y, out) => {
      const hitEl = findHit(winEl.attrs.AXChildren, x, y);
      if (!hitEl) return -25212;
      out[0] = hitEl;
      return 0;
    },
    AXUIElementCopyActionNames: (el, out) => {
      const acts = (el?.attrs?.actions ?? ["AXPress"]).map(makeStr);
      out[0] = makeArr(acts);
      return 0;
    },
    AXUIElementPerformAction: () => 0,
    AXValueGetValue: (ref, expectedType, buf) => {
      const entry = values.get(ref);
      if (!entry || entry.vtype !== expectedType) return false;
      buf[0] = entry.coords[0];
      buf[1] = entry.coords[1];
      return true;
    },
    CFRetain: (ref) => ref,
    CFRelease: () => {},
    CFEqual: (a, b) =>
      a === b ||
      (a?.kind === "string" && b?.kind === "string" && a.value === b.value),
    CFGetTypeID: (ref) => {
      if (!ref) return 0;
      return (
        { element: 1, array: 2, string: 3, bool: 4, value: 5 }[ref.kind] ?? 0
      );
    },
    CFBooleanGetValue: (ref) => Boolean(ref?.value),
    CFStringGetLength: (ref) => (strings.get(ref) ?? "").length,
    CFStringCreateWithCString: (_alloc, str) => makeStr(str),
    CFStringGetCString: (ref, buf) => {
      const s = strings.get(ref) ?? "";
      buf.write(s + "\0", "utf8");
      return true;
    },
    CFArrayCreate: (_alloc, ptrs, len) => makeArr(ptrs.slice(0, len)),
    CFArrayGetCount: (ref) => (arrays.get(ref) ?? []).length,
    CFArrayGetValueAtIndex: (ref, i) => (arrays.get(ref) ?? [])[i],
    AXUIElementGetTypeID: () => 1,
    CFArrayGetTypeID: () => 2,
    CFStringGetTypeID: () => 3,
    CFBooleanGetTypeID: () => 4,
    AXValueGetTypeID: () => 5,
  };

  const lib = {
    setCalls,
    symbol: (name) => ({ sym: name }),
    decode: (sym) => (sym.sym === "kCFBooleanTrue" ? bools.true : null),
    func: (proto) => {
      const match = /\b(AX\w+|CF\w+)\(/.exec(proto);
      if (!match || !fns[match[1]]) throw Error("Unmocked: " + proto);
      return fns[match[1]];
    },
  };
  return lib;
}

test("mac adapter wakes Electron AX flags, promotes child labels, and uses higher Electron caps", () => {
  const buttons = [];
  // Unnamed Electron button with child AXStaticText "Fada's Friends"
  buttons.push({
    AXRole: "AXButton",
    AXEnabled: true,
    AXHidden: false,
    AXPosition: { x: 10, y: 10 },
    AXSize: { width: 120, height: 30 },
    children: [
      {
        AXRole: "AXStaticText",
        AXHidden: false,
        AXValue: "Fada's Friends",
      },
    ],
  });
  // Unnamed button with secret child text must still be redacted by cleanName
  buttons.push({
    AXRole: "AXButton",
    AXEnabled: true,
    AXHidden: false,
    AXPosition: { x: 10, y: 50 },
    AXSize: { width: 120, height: 30 },
    children: [
      {
        AXRole: "AXStaticText",
        AXHidden: false,
        AXValue: "sk-live-secret12345678901234567890",
      },
    ],
  });
  // Add 75 more buttons inside an AXWebArea to verify Electron cap exceeds 64
  for (let i = 0; i < 75; i++) {
    const col = i % 5;
    const row = Math.floor(i / 5);
    buttons.push({
      AXRole: "AXButton",
      AXEnabled: true,
      AXHidden: false,
      AXTitle: "Channel " + i,
      AXPosition: { x: 150 + col * 140, y: 10 + row * 40 },
      AXSize: { width: 120, height: 30 },
    });
  }

  const lib = mockMacLib([
    {
      AXRole: "AXWebArea",
      AXEnabled: true,
      AXHidden: false,
      children: buttons,
    },
  ]);
  const adapter = createAdapter(lib);
  const snap = adapter.snapshot();
  assert.ok(snap);
  // Both Electron wakeup attributes were set once for the PID.
  assert.deepEqual(
    lib.setCalls.map((c) => c.name),
    ["AXManualAccessibility", "AXEnhancedUserInterface"],
  );
  // Child text promoted to unnamed button; secret child text redacted.
  assert.ok(snap.controls.some((c) => c.name === "Fada's Friends"));
  assert.equal(
    snap.controls.some((c) => c.name.includes("sk-live")),
    false,
  );
  // Electron cap allows > 64 controls (76 total valid controls).
  assert.equal(snap.controls.length, 76);
  adapter.dispose();
});

test("hints disambiguates duplicate controls with nearby sibling context without mutating item names", () => {
  const mk = (id, role, name, x, y) => ({
    role,
    name,
    left: x - 20,
    top: y - 10,
    w: 40,
    h: 20,
    x,
    y,
    target: { window: "w1", control: { id } },
  });
  const items = [
    mk("1", "listitem", "Fada's Friends", 100, 100),
    mk("2", "button", "Mute", 300, 100),
    mk("3", "listitem", "SWE Maxing", 100, 200),
    mk("4", "button", "Mute", 300, 200),
  ];
  const refs = new Map();
  const output = hints(items, refs);
  assert.match(output, /"Mute \(Fada's Friends\)"/);
  assert.match(output, /"Mute \(SWE Maxing\)"/);
  // Original item names remain untouched for local matching.
  assert.equal(items[1].name, "Mute");
  assert.equal(items[3].name, "Mute");
});

test("discoverMacApps finds real installed .app bundles and ignores non-bundles", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-macapps-"));
  try {
    fs.mkdirSync(path.join(dir, "WhatsApp.app"));
    fs.mkdirSync(path.join(dir, "Discord.app"));
    fs.writeFileSync(path.join(dir, "Fake.app"), "not a directory");
    fs.mkdirSync(path.join(dir, "-BadFlag.app"));
    fs.mkdirSync(path.join(dir, "NotAnApp"));

    const found = discoverMacApps({ dirs: [dir] });
    assert.equal(found.get("whatsapp")?.name, "WhatsApp");
    assert.equal(found.get("discord")?.name, "Discord");
    assert.equal(found.has("fake"), false);
    assert.equal(found.has("-badflag"), false);
    assert.equal(found.has("notanapp"), false);

    assert.equal(
      macAppTarget("WhatsApp.app", { dirs: [dir] })?.name,
      "WhatsApp",
    );
    assert.equal(macAppTarget("NonExistent", { dirs: [dir] }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
