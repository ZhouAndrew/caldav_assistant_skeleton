import { test } from "node:test";
import assert from "node:assert/strict";
import { assignOrder, makeSchedule } from "../generated/planner.js";
import { isPlanReady, normalizeSettings, validateSettings } from "../application/settings.mjs";
import { archiveElapsed, disarmFutureEvents, reconcile, sameAlarms } from "../application/reconcile.mjs";

const task = (key, estimate, created = 0, order = null) => ({
  key, title: key, estimate, created, order, calendarId: "source", id: key, recurrence: "",
});
const options = { policy: "defer", minimum: 600, shortTail: true, fallback: null, now: 0, startNext: false };
const windows = [{ start: 0, end: 1200 }, { start: 1800, end: 6000 }];

test("default serials are global, chronological and skip explicit numbers", () => {
  const order = assignOrder([task("later", 1, 6), task("manual", 1, 8, 2),
    task("earlier", 1, 2), task("unknown", 1, null)], { unknown: 8 });
  assert.deepEqual(Object.fromEntries(order), { earlier: 1, later: 3, manual: 2, unknown: 4 });
});

test("legacy duplicate serials display uniquely without claiming explicit serials", () => {
  const order = assignOrder([task("a", 1, 1, 316), task("b", 1, 2, 316), task("c", 1, 3, 317),
    task("MAX", 1, 5, Number.MAX_SAFE_INTEGER), task("maxDuplicate", 1, 6, Number.MAX_SAFE_INTEGER),
    task("d", 1, 4)], {});
  assert.deepEqual(Object.fromEntries(order),
    { a: 316, b: 318, c: 317, MAX: Number.MAX_SAFE_INTEGER, maxDuplicate: 1, d: 2 });
});

test("defer, split and fill produce different deterministic schedules", () => {
  const tasks = [task("A", 2700), task("B", 600), task("Missing", null)];
  const defer = makeSchedule(tasks, windows, [], [], options);
  assert.deepEqual(defer.segments.map(row => [row.taskKey, row.start]), [["A", 1800], ["B", 4500]]);
  assert.deepEqual(defer.unscheduled.map(row => row.task.key), ["Missing"]);
  const split = makeSchedule(tasks, windows, [], [], { ...options, policy: "split" });
  assert.deepEqual(split.segments.map(row => [row.taskKey, row.start, row.end, row.ordinal]),
    [["A", 0, 1200, 1], ["A", 1800, 3300, 2], ["B", 3300, 3900, 1]]);
  const fill = makeSchedule(tasks, windows, [], [], { ...options, policy: "fill" });
  assert.deepEqual(fill.segments.map(row => row.taskKey), ["B", "A"]);
});

test("keeps started splits and covers the remainder after busy periods", () => {
  const result = makeSchedule([task("A", 2500)], windows, [{ start: 1800, end: 2400 }],
    [{ taskKey: "A", title: "A", start: 0, end: 1200, ordinal: 1 }], { ...options, now: 1300 });
  assert.deepEqual(result.segments.map(row => [row.start, row.end, row.ordinal]), [[2400, 3700, 2]]);
});

test("short tail can be retained or moved, and overlapping plan windows fail", () => {
  const split = makeSchedule([task("A", 1500)], windows, [], [], { ...options, policy: "split", shortTail: false });
  assert.deepEqual(split.segments.map(row => row.end - row.start), [900, 600]);
  assert.throws(() => validateSettings({ windows: [{ start: "09:00", end: "12:00" }, { start: "10:00", end: "13:00" }] }), /重叠/);
});

test("rescheduling keeps the UID, cancellation disarms the event, history stays immutable", async () => {
  const state = { bindings: {}, history: {} };
  const events = new Map();
  const api = {
    getEvent: async ref => events.get(ref.id) || null,
    writeEvent: async data => {
      const saved = { ...data, revision: crypto.randomUUID(), note: "【计划事件 · 只读】" };
      events.set(data.id, saved);
      return saved;
    },
    getTask: async () => null,
    setManaged: async () => {},
  };
  const plan = { day: "2026-11-29", settings: { ...options, target: "target", leads: [0, 300], retry: "auto",
    reminders: "every", surplus: "cancel", external: "ask", avoidBusy: true } };
  const persist = async () => {};
  const run = tasks => reconcile({ api, state, plan,
    input: { tasks, events: [], windows: [{ start: 1800, end: 7200 }] }, now: 100, persist });
  await run([task("A", 900), task("B", 900)]);
  const [first, second] = Object.keys(state.bindings);
  assert.equal(events.get(second).start, 2700);
  assert.deepEqual(events.get(second).alarms, [0, 300]);
  await run([task("A", 1000), task("B", 900)]);
  assert.deepEqual([...events.keys()], [first, second]);
  assert.equal(events.get(second).start, 2800);
  await run([task("B", 900)]);
  assert.equal(events.get(first).status, "CANCELLED");
  assert.deepEqual(events.get(first).alarms, []);
  const history = JSON.stringify(state.history[first]);
  await archiveElapsed({ api, state, now: 10000, persist });
  assert.equal(JSON.stringify(state.history[first]), history);
  assert.equal(state.history[second].status, "CONFIRMED");
});

test("disarming clears future reminders while leaving started and archived events untouched", async () => {
  const ids = ["future", "started", "archived"];
  const events = new Map(ids.map((id, i) => [id, {
    id, owner: id, start: i === 1 ? 10 : 600, alarms: [0, 60], alarmCount: 2, revision: id, title: id,
  }]));
  const state = {
    bindings: Object.fromEntries(ids.map(uid => [uid, { uid, calendarId: "test", last: events.get(uid) }])),
    history: { archived: {} },
  };
  const read = [];
  const api = {
    getEvent: async ref => { read.push(ref.id); return events.get(ref.id); },
    clearEventAlarms: async ref => {
      const saved = { ...events.get(ref.id), alarmCount: 0, alarms: [] };
      events.set(ref.id, saved);
      return saved;
    },
  };
  const run = () => disarmFutureEvents({ api, state, now: 100, persist: async () => {} });
  assert.deepEqual(await run(), []);
  assert.deepEqual(await run(), []);
  assert.deepEqual(read, ["future"]);
  assert.deepEqual(events.get("future").alarms, []);
  assert.equal(events.get("future").start, 600);
  assert.deepEqual(events.get("started").alarms, [0, 60]);
  assert.deepEqual(events.get("archived").alarms, [0, 60]);
});

test("bound tasks report why they exited, and unavailable calendars are not mistaken for deletion", async () => {
  const base = [task("complete", 600), task("cancel", 600), task("deleted", 600), task("filtered", 600)];
  const state = { bindings: {}, history: {} };
  const events = new Map();
  let unavailable = true;
  const api = {
    getEvent: async ref => events.get(ref.id) ?? null,
    getTask: async () => {
      if (unavailable) throw Error("源任务日历暂不可用");
      return null;
    },
    writeEvent: async data => {
      const saved = { ...data, revision: crypto.randomUUID(), note: "【计划事件 · 只读】" };
      events.set(data.id, saved);
      return saved;
    },
    setManaged: async () => {},
  };
  const plan = { day: "2026-11-29", settings: { ...options, target: "target", leads: [0], retry: "auto",
    reminders: "every", surplus: "cancel", external: "ask", avoidBusy: true } };
  const run = (tasks, universe, now, paused = false) => reconcile({ api, state, plan,
    input: { tasks, universe, events: [], windows: [{ start: 1800, end: 7200 }] },
    now, paused, persist: async () => {} });
  await run(base, base, 100);
  const before = JSON.stringify([...events]);
  const universe = [{ ...base[0], completed: true }, { ...base[1], status: "CANCELLED" }, base[3]];
  await assert.rejects(run([], universe, 1900, true), /源任务日历暂不可用/);
  assert.equal(JSON.stringify([...events]), before);
  assert.deepEqual(state.history, {});
  unavailable = false;
  await run([], universe, 1900, true);
  const history = Object.fromEntries(Object.values(state.history).map(entry => [entry.taskRef.id, entry]));
  assert.equal(history.complete.reason, "源任务已提前完成");
  assert.equal(history.complete.completedAt, 1900);
  assert.equal(history.complete.completionOrigin, "observed");
  assert.equal(events.get(history.complete.archiveId).status, "CONFIRMED");
  assert.match(history.cancel.reason, /源任务已取消/);
  assert.match(history.deleted.reason, /源任务已删除/);
  assert.equal(history.deleted.sourceMissing, true);
  assert.match(history.filtered.reason, /源任务已退出计划筛选/);
  for (const id of ["cancel", "deleted", "filtered"]) {
    assert.deepEqual(events.get(history[id].archiveId).alarms, []);
  }
});

test("new plans enable event creation, migrate old reminders and validate multiple offsets", () => {
  const old = normalizeSettings({ enabled: false, lead: 120 });
  assert.equal(old.enabled, false);
  assert.deepEqual(old.leads, [120]);
  assert.equal(isPlanReady(normalizeSettings()), false);
  const saved = validateSettings({ target: "target", windows: [{ start: "09:00", end: "10:00" }],
    leads: [300, 0, 300, 60] });
  assert.equal(isPlanReady(saved), true);
  assert.deepEqual(saved.leads, [0, 60, 300]);
  assert.throws(() => validateSettings({ ...saved, leads: [NaN] }), /提醒/);
  assert.equal(sameAlarms({ alarms: [120] }, { alarm: 120 }), true);
  assert.equal(sameAlarms({ alarms: [] }, { alarm: null }), true);
  assert.equal(sameAlarms({ alarms: [120, 300] }, { alarm: 120 }), false);
});


test("early completion unlocks the unused window and preserves the original event on reopen", async () => {
  const source = task("A", 2400);
  const next = task("B", 600);
  const state = { bindings: {}, history: {} };
  const events = new Map();
  const api = {
    getEvent: async ref => events.get(ref.id) ?? null,
    getTask: async () => null,
    writeEvent: async item => {
      const saved = { ...item, revision: crypto.randomUUID(), note: "【计划事件 · 只读】" };
      events.set(item.id, saved);
      return saved;
    },
    setManaged: async () => {},
  };
  const settings = { ...options, target: "target", leads: [0, 60], reminders: "every",
    retry: "auto", surplus: "cancel", external: "ask", avoidBusy: true, policy: "split" };
  const plan = { day: "2026-11-29", settings };
  const windows = [{ start: 1000, end: 2200 }, { start: 2400, end: 7200 }];
  const run = (tasks, universe, now) => reconcile({ api, state, plan,
    input: { tasks, universe, events: [], windows }, now, persist: async () => {} });
  await run([source, next], [source, next], 900);
  const [running, later, waiting] = [...events.values()];
  await run([next], [{ ...source, completed: true, completedAt: 1500 }, next], 1510);
  assert.deepEqual(events.get(running.id), running);
  assert.equal(events.get(later.id).status, "CANCELLED");
  assert.deepEqual(events.get(later.id).alarms, []);
  assert.equal(state.history[running.id].end, 2200);
  assert.equal(state.history[running.id].completedAt, 1500);
  assert.equal(state.history[running.id].completionOrigin, "task");
  assert.equal(events.get(waiting.id).start, 1510);
  const oldArchive = JSON.stringify(state.history);
  await run([source, next], [source, next], 1600);
  assert.equal(JSON.stringify(state.history), oldArchive);
  assert.deepEqual(events.get(running.id), running);
  const reopened = [...events.values()].filter(event => event.title === "A" &&
    event.status === "CONFIRMED" && event.id !== running.id);
  assert.equal(reopened.reduce((sum, event) => sum + event.end - event.start, 0), 2400);
});

test("a delayed completion uses the recorded time when it first archives an elapsed event", async () => {
  const binding = { uid: "started", day: "2026-11-29", taskKey: "A", calendarId: "target",
    taskRef: { id: "A" }, ordinal: 1,
    last: { start: 1000, end: 2000, status: "CONFIRMED", title: "A" } };
  const state = { bindings: { started: binding }, history: {} };
  await archiveElapsed({ state, now: 2500, persist: async () => {},
    api: { getTask: async () => ({ completed: true, completedAt: 1700 }) } });
  assert.equal(state.history.started.reason, "源任务已提前完成");
  assert.equal(state.history.started.completedAt, 1700);
  assert.equal(state.history.started.end, 2000);
});
