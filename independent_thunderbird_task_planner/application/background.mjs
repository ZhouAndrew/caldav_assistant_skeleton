import { assignOrder, positive } from "../generated/planner.js";
import { baseFilter, isPlanReady, normalizeSettings, validateSettings } from "./settings.mjs";
import { archiveElapsed, lockedSegments, reconcile, sameAlarms, scheduleFor } from "./reconcile.mjs";
import { dailyLogEndpoint, processOutbox } from "./wordpress.mjs";

const api = browser.TaskPlanner;
const store = browser.storage.local;
const now = () => Math.floor(Date.now() / 1000);
const persisted = await store.get(["planner", "wordpress", "outbox"]);
const state = persisted.planner || { filter: baseFilter, firstSeen: {}, bindings: {}, history: {} };
state.settings = normalizeSettings(state.settings);
if (state.plan) state.plan.settings = normalizeSettings(state.plan.settings);
const wordpress = persisted.wordpress || { enabled: false, site: "", user: "", password: "" };
const delivery = { outbox: persisted.outbox || {}, history: state.history };
let queue = Promise.resolve();
let upload = Promise.resolve();
let timer;
let checkCalendar = false;
let attemptedSignature = "";
let retryAfter = 0;
let planError = "";
let planTab;

const persist = () => store.set({ planner: state });
const saveOutbox = () => store.set({ outbox: delivery.outbox });
const eventKey = entry => JSON.stringify([entry.calendarId, entry.uid, ""]);
const tell = message => browser.runtime.sendMessage(message).catch(() => {});
function run(operation) {
  const result = queue.then(operation);
  queue = result.catch(() => {});
  return result;
}
function flushWordPress(force = false) {
  const job = upload.then(async () => {
    for (const id of Object.keys(state.history)) {
      delivery.outbox[id] ??= { status: "pending", nextAttempt: 0, attempts: 0 };
      if (force && delivery.outbox[id].status !== "sent") delivery.outbox[id].nextAttempt = 0;
    }
    await saveOutbox();
    await processOutbox({ state: delivery, config: wordpress, persist: saveOutbox, now: now() });
    tell({ type: "planner-delivery-changed" });
  });
  upload = job.catch(() => {});
  return job;
}

async function readInputs(day, filter, settings) {
  const time = settings.windows.flatMap(window => [window.start, window.end]);
  const [clock, all, selected, events] = await Promise.all([
    api.clock(day, time),
    api.tasks({ ...baseFilter, day }),
    api.tasks({ ...filter, day }),
    api.events({ from: day, to: day, calendarIds: filter.calendarIds }),
  ]);
  const universe = [...new Map([...all, ...selected].map(task => [task.key, task])).values()];
  let added = false;
  for (const task of universe) {
    if (task.created !== null || task.key in state.firstSeen) continue;
    state.firstSeen[task.key] = now();
    added = true;
  }
  if (added) await persist();
  const order = assignOrder(universe, state.firstSeen);
  const rows = selected.map(task => ({ ...task, effective: order.get(task.key) }))
    .sort((a, b) => a.effective - b.effective || a.key.localeCompare(b.key));
  const windows = settings.windows.map((_, index) => ({
    start: clock.values[index * 2], end: clock.values[index * 2 + 1],
  }));
  const eligible = rows.filter(task => !task.completed && task.status !== "CANCELLED");
  if (filter.descending) eligible.reverse();
  return { universe, order, rows, tasks: eligible, windows, events: events.filter(event => !event.owner && !Object.values(state.bindings).some(entry =>
      event.calendarId === entry.calendarId && event.id === entry.uid)) };
}

async function activePlan() {
  const { day } = await api.clock("", []);
  if (!isPlanReady(state.settings)) return null;
  if (!state.plan || state.plan.day !== day) {
    state.plan = { id: crypto.randomUUID(), day, settings: state.settings, filter: state.plan?.filter || state.filter };
    state.suspended = "";
    await persist();
  }
  return state.plan;
}

async function updatePlan(manual = false, restore = false) {
  try {
    const currentTime = now();
    await archiveElapsed({ api, state, now: currentTime, persist });
    const plan = await activePlan();
    if (!plan) {
      planError = "";
      return;
    }
    const input = await readInputs(plan.day, plan.filter, plan.settings);
    const signature = JSON.stringify([plan.day, plan.filter, plan.settings, input.tasks.map(({ key, title, estimate, effective }) =>
      [key, title, estimate, effective]), input.events.filter(event => plan.settings.avoidBusy && event.busy).map(event =>
      [event.key, event.start, event.end, event.status]).sort()]);
    if (!manual && !checkCalendar && signature === plan.reconciledSignature) return;
    if (!manual && state.suspended) return;
    if (!manual && signature === attemptedSignature && currentTime < retryAfter) return;
    attemptedSignature = signature;
    retryAfter = currentTime + 30;
    const reconciledPlan = restore ? { ...plan, settings: { ...plan.settings, external: "restore" } } : plan;
    const result = await reconcile({ api, state, plan: reconciledPlan, input, now: currentTime, persist, manual });
    planError = result.failures.join("；");
    checkCalendar = Boolean(result.failures.length);
    if (!result.failures.length) {
      retryAfter = 0;
      plan.reconciledSignature = signature;
      await persist();
    }
  } catch (error) {
    planError = error.message;
  } finally {
    flushWordPress().catch(() => {});
    tell({ type: "planner-changed" });
  }
}

function scheduleUpdate() {
  clearTimeout(timer);
  timer = setTimeout(() => run(updatePlan).catch(() => {}), 350);
}

async function model() {
  const { day } = await api.clock("", []);
  const [inputs, calendars] = await Promise.all([
    readInputs(day, state.filter, state.settings),
    api.calendars(),
  ]);
  const planned = scheduleFor(inputs, state.settings, lockedSegments(state, day, now()), now());
  const events = Object.values(state.bindings).filter(value => value.day === day && value.last)
    .map(value => ({ ...value.last, archived: Boolean(state.history[value.uid]), taskKey: value.taskKey,
      notice: value.notice, error: value.error, ordinal: value.ordinal }));
  return { day, settings: state.settings, filter: state.filter, calendars,
    planFilter: state.plan?.filter || null, tasks: inputs.rows, planned, existing: inputs.events, events,
    history: Object.values(state.history).sort((a, b) => b.end - a.end).map(archive => {
      const task = inputs.universe.some(item => item.key === archive.taskKey);
      return { ...archive, sourceMissing: archive.sourceMissing || (!task && !archive.taskRef.recurrence),
        upload: delivery.outbox[archive.archiveId]?.status || "pending",
        uploadError: delivery.outbox[archive.archiveId]?.error || "" };
    }),
    wordpress: { enabled: wordpress.enabled, site: wordpress.site, user: wordpress.user,
      configured: Boolean(wordpress.password) }, planError };
}

async function changeOrder(message) {
  const { day } = await api.clock("", []);
  const input = await readInputs(day, state.filter, state.settings);
  const item = input.rows.find(task => task.key === message.key);
  if (!item || item.readOnly) throw Error("任务已移出列表或不可写");
  if (!message.move) {
    if (message.value !== null && (!positive(message.value) ||
        [...input.order].some(([key, value]) => key !== item.key && value === message.value))) {
      throw Error("排序号应为未占用的正整数");
    }
    await api.setOrder(item, message.value, item.order);
    return;
  }
  const display = message.descending ? [...input.rows].reverse() : input.rows;
  const other = display[display.findIndex(task => task.key === item.key) + message.move];
  if (!other || other.readOnly || item.effective === other.effective) throw Error("相邻任务不可交换");
  state.move = { item, other, from: item.effective, to: other.effective };
  await persist();
  await recoverMove();
}

async function recoverMove() {
  if (!state.move) return;
  const { item, other, from, to } = state.move;
  const [first, second] = await Promise.all([api.getTask(item), api.getTask(other)]);
  if (!first || !second) throw Error("排序交换中断，找不到源任务");
  if (first.order === to && second.order === from) {
    delete state.move;
    await persist();
    return;
  }
  if (second.order !== other.order || ![item.order, to].includes(first.order)) {
    throw Error("排序交换与外部修改冲突");
  }
  try {
    if (first.order !== to) await api.setOrder(item, to, item.order);
    await api.setOrder(other, from, other.order);
  } catch (error) {
    const confirmed = await api.getTask(other);
    if (confirmed?.order === from) {
      delete state.move;
      await persist();
      return;
    }
    if (confirmed?.order === other.order && (await api.getTask(item))?.order === to) {
      await api.setOrder(item, item.order, to);
      delete state.move;
      await persist();
    }
    throw error;
  }
  delete state.move;
  await persist();
}

async function openPlanner(key = "") {
  const url = browser.runtime.getURL("ui/index.html") + (key ? "#" + encodeURIComponent(key) : "");
  if (planTab) {
    try {
      await browser.tabs.update(planTab, { active: true, url });
      return;
    } catch { /* The user closed the tab. */ }
  }
  planTab = (await browser.tabs.create({ url })).id;
}

browser.browserAction.onClicked.addListener(() => openPlanner());
const onCalendarChange = ({ kind, key }) => {
  if (kind === "event" && Object.values(state.bindings).some(binding => eventKey(binding) === key)) {
    scheduleManagedCheck(key);
  } else {
    scheduleUpdate();
  }
};

const managedChecks = new Set();
let guardTimer;
function scheduleManagedCheck(key) {
  managedChecks.add(key);
  clearTimeout(guardTimer);
  guardTimer = setTimeout(() => run(async () => {
    const update = [];
    for (const value of managedChecks) {
      const binding = Object.values(state.bindings).find(entry => eventKey(entry) === value);
      if (!binding?.last) continue;
      const actual = await api.getEvent({ calendarId: binding.calendarId, id: binding.uid }, false);
      const missingNote = actual && !actual.note.includes("【计划事件 · 只读】");
      const mismatch = !actual || !sameAlarms(actual, binding.last) ||
        ["title", "start", "end", "status", "owner"].some(property => actual[property] !== binding.last[property]);
      if (mismatch || missingNote) {
        if (state.history[binding.uid]) binding.notice = "归档事件在外部被改动，历史快照保持原样";
        else if (mismatch || state.settings.missingNote === "restore") update.push(binding);
        else binding.notice = "只读便条缺失，事件继续锁定";
      }
    }
    managedChecks.clear();
    if (update.length) checkCalendar = true;
    await persist();
    if (update.length) scheduleUpdate();
    else tell({ type: "planner-changed" });
  }).catch(() => {}), 400);
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (message.type !== "planner") return undefined;
  return run(async () => {
    switch (message.action) {
      case "model":
        if (sender.tab?.id && sender.url?.startsWith(browser.runtime.getURL("ui/index.html"))) {
          planTab = sender.tab.id;
        }
        return model();
      case "nativeFilter": return api.nativeFilter();
      case "openItem": await api.openItem(message.identity); break;
      case "filter":
        state.filter = message.filter;
        await persist();
        break;
      case "usePlanFilter":
        await activePlan();
        if (!state.plan || !state.settings.enabled) throw Error("请先启用日历提醒");
        state.plan.filter = state.filter;
        await persist();
        await updatePlan(true);
        break;
      case "settings": {
        const settings = validateSettings(message.settings);
        if (settings.target && !(await api.calendars()).some(c => c.id === settings.target && c.writable)) {
          throw Error("请选择可写的目标日历");
        }
        const live = Object.values(state.bindings).some(binding => !state.history[binding.uid] &&
          (!binding.last || binding.last.end > now()));
        if (live && state.plan?.settings.target !== settings.target) {
          throw Error("仍有未结束的计划事件，请保留当前目标日历");
        }
        state.settings = settings;
        if (state.plan) state.plan.settings = settings;
        await persist();
        await updatePlan(true);
        break;
      }
      case "order":
        await recoverMove();
        await changeOrder(message);
        scheduleUpdate();
        break;
      case "retryPlan": await updatePlan(true, message.restore === true); break;
      case "wordpress": {
        const prefs = message.settings;
        if (prefs.site) dailyLogEndpoint(prefs.site);
        if (prefs.enabled && (!prefs.site || !prefs.user ||
            (prefs.clearPassword || !(prefs.password || wordpress.password)))) {
          throw Error("请填写 WordPress 站点、用户名和应用密码");
        }
        Object.assign(wordpress, {
          enabled: prefs.enabled, site: prefs.site, user: prefs.user,
          password: prefs.clearPassword ? "" : prefs.password || wordpress.password,
        });
        await store.set({ wordpress });
        flushWordPress(true).catch(() => {});
        break;
      }
      case "retryWordPress": flushWordPress(true).catch(() => {}); break;
      default: throw Error("未知操作");
    }
    return { ok: true };
  }).catch(error => ({ error: error.message || "操作失败" }));
});

try {
  await api.activate();
  await api.setManaged(Object.values(state.bindings).map(eventKey));
  api.onOpenPlan.addListener(key => openPlanner(key));
  api.onChanged.addListener(onCalendarChange);
  for (const binding of Object.values(state.bindings)) scheduleManagedCheck(eventKey(binding));
} catch (error) {
  console.error("Task Planner could not activate native integration:", error.message);
  planError = "Thunderbird 原生接口无法启用：" + error.message;
}
if (state.move) {
  run(recoverMove).catch(error => { planError = error.message; });
}
browser.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "task-planner-maintenance") scheduleUpdate();
});
browser.alarms.create("task-planner-maintenance", { periodInMinutes: 1 });
scheduleUpdate();
