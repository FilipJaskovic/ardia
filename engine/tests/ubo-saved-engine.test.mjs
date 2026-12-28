import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

import { OfflineError, patchedUblock } from "../../scripts/lib/ublock-pinned.mjs";

const UBO_SCRIPT = new URL("../../crates/app/resources/ubo.sh", import.meta.url);
const KEYS = ["Main", "ExtFilteringEngine", "NetFilteringEngine"].map((part) => `selfie/staticArdia2${part}`);
const CHOSEN = ["user-filters", "easylist", "https://lists.example.com/own.txt"];
const plain = (value) => JSON.parse(JSON.stringify(value));

let built;

async function sources(t) {
  built ??= patchedUblock(UBO_SCRIPT).then(({ ext, remove }) => {
    const read = (name) => readFileSync(new URL(`js/${name}`, ext), "utf8");
    try {
      return { storage: read("storage.js"), start: read("start.js"), vapi: read("vapi-background.js"), assets: read("assets.js") };
    } finally {
      remove();
    }
  });
  try {
    return await built;
  } catch (error) {
    if (!(error instanceof OfflineError)) throw error;
    return t.skip(error.message);
  }
}

function block(source, inside) {
  const at = source.indexOf(inside);
  assert.notEqual(at, -1, `storage.js has ${inside.trim()}`);
  const end = source.indexOf("\n}\n", at) + 3;
  return source.slice(source.lastIndexOf("\n{\n", at) + 1, end);
}

function shippedFunction(source, from) {
  const at = source.indexOf(from);
  assert.notEqual(at, -1, `uBlock Origin has ${from.trim()}`);
  return source.slice(at, source.indexOf("\n};\n", at) + 4);
}

function shippedUpdater(source) {
  const from = source.indexOf("const updaterAssetDelayDefault = ");
  const to = source.indexOf("export default assets;", from);
  assert.ok(from !== -1 && to !== -1, "assets.js has the list updater");
  return source.slice(from, to);
}

function shippedIntFromVersion(source) {
  const found = /^    intFromVersion: function\(s\) \{\n[\s\S]*?^    \},\n/m.exec(source)?.[0];
  assert.ok(found, "vapi-background.js compares versions");
  return vm.runInNewContext(`({${found}})`).intFromVersion;
}

function clock() {
  let now = 0;
  let next = 1;
  const timers = new Map();
  const settle = () => new Promise((done) => setImmediate(done));
  return {
    now: () => now,
    set(run, ms) {
      const id = next++;
      timers.set(id, { at: now + ms, id, run });
      return id;
    },
    clear: (id) => timers.delete(id),
    pending: (id) => timers.has(id),
    async runTo(end) {
      for (;;) {
        await settle();
        const due = [...timers.values()].filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due.id);
        now = due.at;
        due.run();
      }
      now = end;
    },
  };
}

function start(source, { disk = {}, chosen = CHOSEN, arrives = {}, catalogueMs = 0, version = "1.77.4b56", lastVersion = version, texts, savedMagic = 1, server = {}, writeMs = 0, saveMs = 0, readMs = 0, brokenSaves = [] } = {}) {
  const time = clock();
  const saves = [];
  const loads = [];
  const expired = new Set();
  const later = (ms, value) => new Promise((done) => time.set(() => done(value), ms));
  const engine = () => ({
    acceptedCount: 0,
    discardedCount: 0,
    collected: [],
    active: [],
    reset() {
      this.collected = [];
      this.active = [];
    },
    fromCompiled(list) {
      this.collected.push(list);
    },
    freeze() {
      this.active = this.collected.slice();
    },
    toSelfie() {
      return { active: this.active.slice() };
    },
    fromSelfie(saved) {
      if (saved.damaged) throw new TypeError("Bad selfie");
      this.active = saved.active.slice();
      return true;
    },
  });
  const network = engine();
  const extended = engine();
  const recompiled = [];
  const µb = {
    hiddenSettings: { selfieDelayInSeconds: 3 },
    systemSettings: { compiledMagic: 1, selfieMagic: 1 },
    userFiltersPath: "user-filters",
    compiledFormatChanged: false,
    badLists: new Map(),
    isTrustedList: () => false,
    extractFilterListMetadata() {},
    compileFilters(text, { assetKey }) {
      recompiled.push(assetKey);
      return `${µb.systemSettings.compiledMagic}\n${text}`;
    },
    userSettings: {},
    inMemoryFilters: [],
    availableFilterLists: {},
    selectedFilterLists: chosen.slice(),
    selfieIsInvalid: false,
    readyToFilter: false,
    getAvailableLists: () => later(catalogueMs, Object.fromEntries(µb.selectedFilterLists.map((key) => [key, { off: false }]))),
    getCompiledFilterList(assetKey) {
      const { ms = 0, error, fails } = arrives[assetKey] ?? {};
      return later(ms).then(() => {
        if (fails) throw new Error("can't be compiled");
        return error ? { assetKey, content: "", error } : { assetKey, content: assetKey === "user-filters" ? "" : assetKey };
      });
    },
    applyCompiledFilters(content) {
      if (content === "") return;
      network.fromCompiled(content);
      extended.fromCompiled(content);
    },
  };
  const defer = {
    create: (callback) => {
      const run = () => void Promise.resolve(callback()).catch((error) => assert.equal(error.message, "can't be stored"));
      let id;
      return {
        off: () => time.clear(id),
        on(ms) {
          if (!time.pending(id)) id = time.set(run, ms);
        },
        offon(delay) {
          time.clear(id);
          id = time.set(run, delay.sec === undefined ? delay : delay.sec * 1000);
        },
      };
    },
  };
  const context = vm.createContext({
    µb,
    vAPI: {
      alarms: { clear() {}, create() {} },
      app: { version, intFromVersion: shippedIntFromVersion(source.vapi) },
      defer,
      Net: { canSuspend: () => false },
      net: { unsuspend() {} },
      storage: { set() {} },
    },
    Date: { now: time.now },
    reachServer: async (assetKey) => {
      const { ms = 0, text } = server[assetKey] ?? {};
      expired.delete(assetKey);
      await later(ms);
      if (text === undefined) return { assetKey, content: "", error: "ENOTFOUND" };
      void later(writeMs).then(() => {
        texts[assetKey] = text;
        µb.assetObserver("after-asset-updated", { assetKey, content: text });
      });
      return { assetKey, content: text };
    },
    expired,
    io: {
      get: async (assetKey) => ({ assetKey, content: texts[assetKey] }),
      toCache: async (key, value) => {
        const save = key === KEYS[2] && saves.push({ at: time.now(), active: value.active.slice(), stored: { ...texts } });
        const written = plain(value);
        if (saveMs && key.startsWith("selfie/")) await later(saveMs);
        if (brokenSaves.includes(save)) throw new Error("can't be stored");
        disk[key] = written;
        await undefined;
        if (texts && key.startsWith("compiled/")) µb.assetObserver("after-asset-updated", { assetKey: key, content: value });
      },
      fromCache: async (key) => {
        if (readMs && key.startsWith("compiled/list-")) await later(readMs);
        return disk[key] === undefined ? "" : vm.runInContext(`(${JSON.stringify(disk[key])})`, context);
      },
      remove: (pattern) => {
        for (const key of Object.keys(disk)) if (pattern.test(key)) delete disk[key];
      },
    },
    staticNetFilteringEngine: network,
    staticExtFilteringEngine: extended,
    redirectEngine: { freeze() {}, invalidateResourcesSelfie() {} },
    staticFilteringReverseLookup: { resetLists() {} },
    cacheStorage: { set() {} },
    logger: { writeOne() {} },
    ubolog() {},
    broadcast() {},
    filteringBehaviorChanged() {},
  });
  const functions = `let lastVersionInt = 0, thisVersionInt = 0;
  µb.loadRedirectResources = async () => true;
  ${shippedFunction(source.storage, "µb.clearInMemoryFilters = async function() {\n")}
  ${shippedFunction(source.start, "const onVersionReady = async lastVersion => {\n")}
  ${shippedFunction(source.start, "const onCacheSettingsReady = async (fetched = {}) => {\n")}
  ${texts ? shippedFunction(source.storage, "µb.getCompiledFilterList = async function(assetKey) {\n") : ""}
  µb.start = async () => {
    await onVersionReady(${JSON.stringify(lastVersion)});
    await onCacheSettingsReady({ compiledMagic: ${savedMagic}, selfieMagic: 1 });
    if (await µb.selfieManager.load() !== true) await µb.loadFilterLists();
    else µb.usedSaved = true;
    µb.readyToFilter = true;
  };`;
  const updater = `{
    const assets = io;
    let remoteServerFriendly = false;
    const getUpdateCandidates = async () => [...expired].filter(assetKey => fireNotification('before-asset-updated', { assetKey, type: assetKey === 'ublock-badlists' ? 'internal' : 'filters' }));
    const getWriteTime = () => 0;
    const getUpdateAfterTime = () => 0;
    const getRemote = reachServer;
    const fireNotification = (topic, details) => µb.assetObserver(topic, details);
    ${shippedUpdater(source.assets).replace("async function getUpdateCandidates() {", "async function shippedCandidates() {")}
  }`;
  Object.assign(µb, { scheduleAssetUpdater() {}, removeCompiledFilterList() {}, pslAssetKey: "public_suffix_list.dat", compilePublicSuffixList() {} });
  Object.assign(µb.hiddenSettings, { userResourcesLocation: "unset", differentialUpdate: false, manualUpdateAssetFetchPeriod: 500 });
  context.vAPI.webextFlavor = { soup: new Set() };
  vm.runInContext(`${shippedFunction(source.storage, "µb.assetObserver = function(topic, details) {\n")}\n${updater}\n${block(source.storage, "const loadedListKeys = [];")}\n${block(source.storage, "µb.selfieManager = { load, create, destroy };")}\n${functions}`, context);
  const load = µb.loadFilterLists;
  µb.loadFilterLists = function () {
    loads.push(time.now());
    return load.call(this);
  };
  const update = (keys, details = { auto: true, fetchDelay: 5000 }) => {
    for (const key of keys) expired.add(key);
    context.io.updateStart(details);
  };
  return { µb, disk, network, extended, time, recompiled, saves, loads, update, io: context.io };
}

async function nextStart(source, disk, options = {}) {
  const next = start(source, { disk: structuredClone(disk), ...options });
  void next.µb.start();
  await next.time.runTo(60_000);
  return next;
}

const lists = CHOSEN.filter((key) => key !== "user-filters");

test("uBlock Origin that ends before a list arrives has every list at its next start", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const first = start(source, { arrives: { easylist: { ms: 20_000 } } });
  void first.µb.start();
  await first.time.runTo(10_000);
  assert.equal(first.µb.readyToFilter, false);
  assert.deepEqual(Object.keys(first.disk), [], "nothing is saved while a list is loading");
  const next = await nextStart(source, first.disk);
  assert.deepEqual(next.network.active.toSorted(), lists.toSorted());
  assert.deepEqual(next.extended.active.toSorted(), lists.toSorted());
});

test("uBlock Origin that ends while it loads its lists again has every list at its next start", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const arrives = {};
  const first = start(source, { arrives });
  void first.µb.start();
  await first.time.runTo(10_000);
  assert.deepEqual(Object.keys(first.disk).toSorted(), KEYS.toSorted(), "the complete engine is saved");
  arrives.easylist = { ms: 20_000 };
  void first.µb.loadFilterLists();
  await first.time.runTo(20_000);
  const next = await nextStart(source, first.disk);
  assert.deepEqual(next.network.active.toSorted(), lists.toSorted());
});

test("a list that can't be loaded is noted, and later starts still use the saved engine", async (t) => {
  const source = await sources(t);
  if (!source) return;
  for (const problem of [{ ms: 30_000, error: "timed out" }, { fails: true }]) {
    const first = start(source, { arrives: { [CHOSEN[2]]: problem } });
    void first.µb.start();
    await first.time.runTo(29_000);
    if (problem.ms) assert.deepEqual(Object.keys(first.disk), [], "nothing is saved while uBlock Origin waits for the list");
    await first.time.runTo(60_000);
    assert.deepEqual(first.disk[KEYS[0]].builtFrom, { chosen: CHOSEN, missing: [CHOSEN[2]] });
    const next = await nextStart(source, first.disk);
    assert.equal(next.µb.usedSaved, true);
    assert.deepEqual(plain(next.network.active), ["easylist"]);
  }
});

test("one profile's unfinished start leaves the other profile's saved engine alone", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const cut = start(source, { arrives: { easylist: { ms: 20_000 } } });
  const whole = start(source);
  void cut.µb.start();
  void whole.µb.start();
  await Promise.all([cut.time.runTo(10_000), whole.time.runTo(10_000)]);
  assert.equal((await nextStart(source, whole.disk)).µb.usedSaved, true);
  assert.deepEqual((await nextStart(source, cut.disk)).network.active.toSorted(), lists.toSorted());
});

test("a saved engine without a note of its lists is built again, and only once", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const earlier = {
    [KEYS[0]]: { magic: 1, availableFilterLists: { easylist: { off: false } } },
    [KEYS[1]]: { active: ["easylist"] },
    [KEYS[2]]: { active: [] },
  };
  const next = await nextStart(source, earlier);
  assert.equal(next.µb.usedSaved, undefined);
  assert.deepEqual(next.network.active.toSorted(), lists.toSorted());
  assert.equal((await nextStart(source, next.disk)).µb.usedSaved, true);
});

test("an incomplete engine saved by an earlier version is replaced by a complete one at the first start after the update", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const earlier = {
    [KEYS[0]]: { magic: 1, availableFilterLists: { easylist: { off: false } } },
    [KEYS[1]]: { active: ["easylist"] },
    [KEYS[2]]: { active: [] },
  };
  const next = await nextStart(source, earlier, { lastVersion: "1.77.4b45" });
  assert.equal(next.µb.usedSaved, undefined);
  assert.deepEqual(next.network.active.toSorted(), lists.toSorted());
  assert.deepEqual(next.disk[KEYS[0]].builtFrom, { chosen: CHOSEN, missing: [] });
  assert.deepEqual(next.disk[KEYS[2]].active.toSorted(), lists.toSorted());
  const later = await nextStart(source, next.disk);
  assert.equal(later.µb.usedSaved, true);
  assert.deepEqual(plain(later.network.active).toSorted(), lists.toSorted());
});

test("a saved engine is built again when other lists are chosen", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const { disk } = await nextStart(source, {});
  assert.equal((await nextStart(source, disk, { chosen: CHOSEN.toReversed() })).µb.usedSaved, true);
  const next = await nextStart(source, disk, { chosen: ["easylist"] });
  assert.equal(next.µb.usedSaved, undefined);
  assert.deepEqual(plain(next.network.active), ["easylist"]);
});

test("a saved part that can't be read never becomes part of a new saved engine", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const { disk } = await nextStart(source, {});
  disk[KEYS[1]] = { damaged: true };
  const first = start(source, { disk, catalogueMs: 20_000 });
  void first.µb.start();
  await first.time.runTo(10_000);
  assert.deepEqual(Object.keys(first.disk), [], "nothing is saved before the lists are loaded again");
  const next = await nextStart(source, first.disk);
  assert.deepEqual(next.extended.active.toSorted(), lists.toSorted());
});

const texts = Object.fromEntries(CHOSEN.map((key) => [key, `${key} saved text`]));
const compiledBefore = (magic) => Object.fromEntries(CHOSEN.map((key) => [`compiled/${key}`, `${magic}\n${key} compiled before`]));

test("an update keeps the compiled lists and compiles only My filters again, once", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const { disk } = await nextStart(source, compiledBefore(1), { texts });
  const expected = ["1\nuser-filters saved text", ...lists.map((key) => `1\n${key} compiled before`)];
  const next = await nextStart(source, disk, { texts, lastVersion: "1.77.4b52" });
  assert.equal(next.µb.usedSaved, undefined, "the saved engine is built again");
  assert.deepEqual(next.recompiled, ["user-filters"]);
  assert.deepEqual(next.network.active.toSorted(), expected.toSorted());
  assert.equal(next.disk["compiled/user-filters"], expected[0]);
  void next.µb.loadFilterLists();
  await next.time.runTo(120_000);
  assert.deepEqual(next.recompiled, ["user-filters"], "later loads use the compiled copy of My filters");
  const later = await nextStart(source, next.disk, { texts });
  assert.equal(later.µb.usedSaved, true);
  assert.deepEqual(later.recompiled, []);
});

test("an update from before 1.77.4b45, whose packaged lists were older, compiles every list again", async (t) => {
  const source = await sources(t);
  if (!source) return;
  for (const [lastVersion, expected] of [["1.77.2b40", CHOSEN], ["1.77.4b43", CHOSEN], ["1.77.4b45", ["user-filters"]]]) {
    const next = await nextStart(source, compiledBefore(1), { texts, lastVersion });
    assert.deepEqual(next.recompiled.toSorted(), expected.toSorted(), lastVersion);
  }
});

test("a changed compiledMagic compiles every list again, with or without an update", async (t) => {
  const source = await sources(t);
  if (!source) return;
  for (const lastVersion of ["1.77.4b52", undefined]) {
    const { disk } = await nextStart(source, compiledBefore(1), { texts });
    const next = await nextStart(source, { ...disk, ...compiledBefore(0) }, { texts, savedMagic: 0, lastVersion });
    assert.equal(next.µb.usedSaved, undefined);
    assert.deepEqual(next.recompiled.toSorted(), CHOSEN.toSorted());
    assert.deepEqual(next.network.active.toSorted(), CHOSEN.map((key) => `1\n${key} saved text`).toSorted());
  }
});

const MANY = ["user-filters", ...Array.from({ length: 10 }, (_, i) => `list-${i}`)];

async function running(source, keys = MANY, options = {}) {
  const saved = Object.fromEntries(keys.map((key) => [key, `${key} v0`]));
  const app = start(source, { chosen: keys, texts: saved, version: "1.77.4b56", ...options });
  void app.µb.start();
  await app.time.runTo(10_000);
  assert.equal(app.saves.length, 1, "the start saves the engine once");
  app.saves.length = app.loads.length = 0;
  return { ...app, saved };
}

const changed = (keys, version = 1) => Object.fromEntries(keys.map((key) => [key, { ms: 200, text: `${key} v${version}` }]));
const compiledOf = (saved) => Object.values(saved).map((text) => `1\n${text}`).toSorted();

test("an update of any number of lists saves the engine once, after the last list", async (t) => {
  const source = await sources(t);
  if (!source) return;
  for (const count of [1, 2, 5, 10]) {
    const keys = MANY.slice(1, count + 1);
    const app = await running(source, MANY, { server: changed(keys) });
    app.update(keys);
    await app.time.runTo(200_000);
    assert.equal(app.saves.length, 1, `${count} updated lists save the engine once, not ${app.saves.length} times`);
    assert.equal(app.loads.length, 1);
    assert.deepEqual(plain(app.saves[0].active).toSorted(), compiledOf(app.saved));
    const next = await nextStart(source, app.disk, { chosen: MANY, texts: app.saved });
    assert.equal(next.µb.usedSaved, true);
    assert.deepEqual(plain(next.network.active).toSorted(), compiledOf(app.saved));
  }
});

test("uBlock Origin that ends at any moment of an update never starts from an engine older than its lists", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const keys = MANY.slice(1, 4);
  const app = await running(source, MANY.slice(0, 5), { server: { ...changed(keys), [keys[1]]: {} } });
  app.update(keys);
  for (let at = 10_000; at <= 40_000; at += 100) {
    await app.time.runTo(at);
    const next = await nextStart(source, app.disk, { chosen: MANY.slice(0, 5), texts: { ...app.saved } });
    assert.deepEqual(plain(next.network.active).toSorted(), compiledOf(app.saved), `after ${at - 10_000} ms`);
  }
  assert.equal(app.saves.length, 1);
});

test("an update with no new list, or with none that is chosen, leaves a saved engine behind", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const keys = MANY.slice(1, 4);
  const offline = await running(source);
  offline.update(keys);
  await offline.time.runTo(100_000);
  assert.equal(offline.saves.length, 0);
  assert.equal(offline.loads.length, 0);
  assert.equal(KEYS.every((key) => key in offline.disk), true);
  const other = await running(source);
  other.µb.assetObserver("after-asset-updated", { assetKey: "a list nobody chose" });
  await other.time.runTo(100_000);
  assert.equal(other.saves.length, 1);
  assert.equal(other.loads.length, 0);
});

test("a list stored only after the lists were loaded again is still loaded, once", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const keys = MANY.slice(1, 3);
  const app = await running(source, MANY, { server: changed(keys), writeMs: 6000 });
  app.update(keys);
  await app.time.runTo(200_000);
  assert.equal(app.saves.length, 1);
  assert.equal(app.loads.length, 2);
  assert.deepEqual(plain(app.network.active).toSorted(), compiledOf(app.saved));
});

test("a list stored during a later update that brings nothing new is loaded when that update ends", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const [slow, failing] = MANY.slice(1, 3);
  const app = await running(source, MANY, { server: { ...changed([slow]), [failing]: { ms: 10_000 } }, writeMs: 8000 });
  app.update([slow]);
  await app.time.runTo(16_000);
  app.update([failing]);
  await app.time.runTo(200_000);
  assert.deepEqual(plain(app.network.active).toSorted(), compiledOf(app.saved));
  assert.deepEqual(app.disk[KEYS[2]]?.active.toSorted(), compiledOf(app.saved));
});

test("an engine that a list outdates while it is being written doesn't stay on disk", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const [first, second] = MANY.slice(1, 3);
  const app = await running(source, MANY, { server: { ...changed([first]), [second]: { ms: 60_000 } }, saveMs: 1000 });
  app.update([first, second]);
  await app.time.runTo(10_000);
  void app.µb.loadFilterLists();
  await app.time.runTo(13_100);
  app.µb.assetObserver("after-asset-updated", { assetKey: first, content: (app.saved[first] = `${first} v2`) });
  await app.time.runTo(20_000);
  assert.deepEqual(KEYS.filter((key) => key in app.disk), []);
  await app.time.runTo(200_000);
  assert.deepEqual(app.disk[KEYS[2]].active.toSorted(), compiledOf(app.saved));
});

test("a change during a save that then fails is still saved", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const app = await running(source, MANY, { saveMs: 4000, brokenSaves: [1] });
  await app.time.runTo(20_000);
  app.µb.selfieManager.destroy();
  await app.time.runTo(23_100);
  assert.equal(app.saves.length, 1);
  app.µb.selfieManager.destroy();
  await app.time.runTo(200_000);
  assert.equal(app.saves.length, 2);
  assert.deepEqual(app.disk[KEYS[2]]?.active.toSorted(), compiledOf(app.saved));
});

test("an update that ends while the lists are being loaded still brings its lists in", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const [key] = MANY.slice(1);
  for (const at of [100, 1000, 4000, 5100, 6000]) {
    const app = await running(source, MANY, { server: changed([key]), catalogueMs: 1500, writeMs: 3000 });
    app.update([key]);
    await app.time.runTo(10_000 + at);
    void app.µb.loadFilterLists();
    await app.time.runTo(200_000);
    assert.deepEqual(plain(app.network.active).toSorted(), compiledOf(app.saved), `loaded ${at} ms into the update`);
    assert.deepEqual(app.disk[KEYS[2]]?.active.toSorted(), compiledOf(app.saved), `loaded ${at} ms into the update`);
  }
});

test("the list of bad lists arriving before a filter list doesn't save the engine too early", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const keys = [MANY[1], "ublock-badlists"];
  const app = await running(source, MANY, { server: changed(keys) });
  app.update(keys);
  await app.time.runTo(200_000);
  assert.equal(app.saves.length, 1);
  assert.equal(app.loads.length, 1);
});

const changes = {
  discard: (app) => app.µb.selfieManager.destroy(),
  reload: (app) => void app.µb.loadFilterLists(),
  store: (app) => app.µb.assetObserver("after-asset-updated", { assetKey: "list-0", content: (app.saved["list-0"] = "list-0 v2") }),
  update: (app) => app.update(["list-1"]),
  edit: (app) => {
    app.saved["user-filters"] = "my new filters";
    delete app.disk["compiled/user-filters"];
    void app.µb.loadFilterLists();
  },
  choose: (app) => {
    app.µb.selectedFilterLists = MANY.slice(0, app.µb.selectedFilterLists.length === 3 ? 2 : 3);
    void app.µb.loadFilterLists();
  },
  temporary: (app) => {
    if (app.µb.inMemoryFilters.length) return void app.µb.clearInMemoryFilters();
    Object.assign(app.µb, { inMemoryFilters: ["temporary"], inMemoryFiltersCompiled: "" });
    void app.µb.loadFilterLists();
  },
};

function assertSettled(app, order) {
  const temporary = app.µb.inMemoryFilters.map((filter) => `1\n${filter}`);
  const lists = app.µb.selectedFilterLists.map((key) => `1\n${app.saved[key]}`);
  assert.deepEqual(plain(app.network.active).toSorted(), [...lists, ...temporary].toSorted(), order);
  assert.deepEqual(app.disk[KEYS[2]]?.active.toSorted(), temporary.length ? undefined : lists.toSorted(), order);
}

test("every order of changes around a save, however slow, ends with one saved engine that has the newest lists", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const waits = [100, 3100, 5000];
  for (const saveMs of [0, 3500, 10_000]) {
    for (const one of Object.keys(changes)) for (const two of Object.keys(changes)) for (const wait of waits) for (const next of waits) {
      const order = `${saveMs} ms per save, ${one} after ${wait} ms, ${two} after ${next} ms`;
      const app = await running(source, MANY.slice(0, 3), { server: changed(["list-1"]), saveMs, readMs: 200 });
      let now = 20_000;
      await app.time.runTo(now);
      changes.discard(app);
      for (const [change, ms] of [[one, wait], [two, next]]) {
        await app.time.runTo((now += ms));
        changes[change](app);
      }
      await app.time.runTo(now + 300_000);
      assert.ok(app.saves.length <= 4, `${order}: ${app.saves.length} saves`);
      assertSettled(app, order);
    }
  }
});

test("a change made while a late list is being loaded is not lost", async (t) => {
  const source = await sources(t);
  if (!source) return;
  for (const change of ["edit", "choose", "temporary"]) {
    const app = await running(source, MANY.slice(0, 3), { readMs: 200 });
    if (change === "temporary") changes.temporary(app);
    await app.time.runTo(20_000);
    changes.store(app);
    await app.time.runTo(23_100);
    assert.equal(app.µb.ardiaBuiltFrom, undefined, "the late list is being loaded");
    changes[change](app);
    await app.time.runTo(100_000);
    assertSettled(app, change);
  }
});

function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

test("random updates, reloads, edits and failures always settle on one saved engine with the newest lists", async (t) => {
  const source = await sources(t);
  if (!source) return;
  const chosen = MANY.slice(0, 5);
  for (let seed = 0; seed < 400; seed++) {
    const random = seeded(seed);
    const pick = (values) => values[Math.floor(random() * values.length)];
    const server = {};
    const app = await running(source, chosen, { server, writeMs: pick([0, 0, 50, 4000, 9000]), saveMs: pick([0, 0, 1000, 4000, 10_000]), catalogueMs: pick([0, 0, 2000]) });
    let now = 10_000;
    for (let step = 1; step <= 8; step++) {
      const keys = chosen.slice(1).filter(() => random() < 0.6);
      const act = pick(["update", "update", "manual", "reload", "stop", "edit"]);
      if (act === "update" || act === "manual") {
        for (const key of keys) server[key] = random() < 0.25 ? { ms: pick([0, 3000]) } : { ms: pick([0, 200, 4000]), text: `${key} v${step}` };
        app.update(keys, act === "manual" ? { fetchDelay: 500 } : undefined);
      } else if (act === "reload") void app.µb.loadFilterLists();
      else if (act === "stop") app.io.updateStop();
      else {
        app.saved["user-filters"] = `my filters ${step}`;
        app.disk["compiled/user-filters"] = `1\nmy filters ${step}`;
        void app.µb.loadFilterLists();
      }
      now += pick([0, 100, 2900, 3100, 7000, 30_000]);
      await app.time.runTo(now);
    }
    let quiet = false;
    for (let round = 0; round < 10 && !quiet; round++) {
      const before = app.saves.length;
      await app.time.runTo((now += 300_000));
      quiet = round > 0 && app.saves.length === before;
    }
    assert.ok(quiet, `seed ${seed}: the engine is still being saved`);
    for (const save of app.saves) assert.deepEqual(plain(save.active).toSorted(), compiledOf(save.stored), `seed ${seed}: an engine saved on the way`);
    assert.deepEqual(plain(app.network.active).toSorted(), compiledOf(app.saved), `seed ${seed}: the running engine`);
    assert.deepEqual(app.disk[KEYS[2]]?.active.toSorted(), compiledOf(app.saved), `seed ${seed}: the saved engine`);
  }
});
