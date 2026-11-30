import { assignOrder, positive } from "../generated/planner.js";
import { baseFilter, isPlanReady, normalizeSettings, validateSettings } from "./settings.mjs";
import { archiveElapsed, disarmFutureEvents, lockedSegments, reconcile, sameAlarms, scheduleFor } from "./reconcile.mjs";
import { dailyLogEndpoint, processOutbox, testWordPress } from "./wordpress.mjs";

const api = browser.TaskPlanner;
const store = browser.storage.local;
const now = () => Math.floor(Date.now() / 1000);
const persisted = await store.get(["planner", "wordpress", "outbox"]);
const state = persisted.planner || { filter: baseFilter, firstSeen: {}, bindings: {}, history: {} };
state.settings = normalizeSettings(state.settings);
if (state.plan) state.plan.settings = normalizeSettings(state.plan.settings);
const storedWordPress = persisted.wordpress ?? {};
let oldWordPressPassword = storedWordPress.password ?? "";
let wordpress = { enabled: Boolean(storedWordPress.enabled), site: storedWordPress.site ?? "", user: storedWordPress.user ?? "" };
delete storedWordPress.password;
let wordpressLogin = null;
let wordpressStorageError = "";
const wordpressReady = loadWordPressLogin().catch(() => {
  wordpressStorageError = "无法读取或迁移 Thunderbird 中的应用密码，请解锁密码管理器后重开 Thunderbird";
}).then(() => tell({ type: "planner-changed" }));
const delivery = { outbox: persisted.outbox || {}, history: state.history };
let queue = Promise.resolve();
let upload = Promise.resolve();
let timer;
let manualUpdateQueued = false;
let checkCalendar = false;
let attemptedSignature = "";
let retryAfter = 0;
let planError = "";
let sourceSyncError = "";
let sourceRefresh;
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
function wordpressScope(site, user) {
  return site && user ? user + " @ " + dailyLogEndpoint(site) : "";
}

async function commitWordPress(settings, previous, next) {
  const changed = previous?.scope !== next?.scope || previous?.password !== next?.password;
  if (changed) await api.setWordPressLogin(next);
  try {
    await store.set({ wordpress: settings });
    const saved = (await store.get("wordpress")).wordpress;
    if (!saved || saved.enabled !== settings.enabled || saved.site !== settings.site ||
        saved.user !== settings.user || Object.hasOwn(saved, "password")) {
      throw Error("WordPress 设置回读校验失败");
    }
  } catch (error) {
    if (changed) await api.setWordPressLogin(previous);
    throw error;
  }
  wordpress = settings;
  wordpressLogin = next;
  wordpressStorageError = "";
  oldWordPressPassword = "";
}

async function loadWordPressLogin() {
  if (!wordpress.site || !wordpress.user) return;
  wordpressLogin = await api.getWordPressLogin();
  if (oldWordPressPassword) {
    const scope = wordpressScope(wordpress.site, wordpress.user);
    const next = wordpressLogin?.scope === scope ? wordpressLogin : { scope, password: oldWordPressPassword };
    await commitWordPress(wordpress, wordpressLogin, next);
  }
}

function wordPressDraft(prefs, savedLogin) {
  const site = prefs.site.trim();
  const user = prefs.user.trim();
  const scope = wordpressScope(site, user);
  const password = prefs.clearPassword ? "" : prefs.password || (savedLogin?.scope === scope ? savedLogin.password : "");
  return { site, user, scope, password };
}

function flushWordPress(force = false) {
  const job = upload.then(async () => {
    for (const id of Object.keys(state.history)) {
      delivery.outbox[id] ??= { status: "pending", nextAttempt: 0, attempts: 0 };
      if (force && delivery.outbox[id].status !== "sent") delivery.outbox[id].nextAttempt = 0;
    }
    await saveOutbox();
    await wordpressReady;
    if (!wordpress.enabled || wordpressStorageError) return;
    const { site, user, scope, password } = wordPressDraft({ ...wordpress, password: "", clearPassword: false }, wordpressLogin);
    if (!scope || !password) return;
    await processOutbox({ state: delivery, config: { enabled: true, site, user, password }, persist: saveOutbox, now: now() });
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
    api.events({ from: day, to: day, calendarIds: null }),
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
  return { universe, order, rows, tasks: eligible, windows, calendarEvents: events, events: events.filter(event => !event.owner && !Object.values(state.bindings).some(entry =>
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
      const verify = manual || checkCalendar;
      checkCalendar = false;
      const failures = await disarmFutureEvents({ api, state, now: currentTime, persist, verify });
      const savedPlan = state.plan;
      if (savedPlan && (boundTaskRefs().length || savedPlan.day === (await api.clock("", [])).day)) {
        const input = await readInputs(savedPlan.day, savedPlan.filter, savedPlan.settings);
        const result = await reconcile({ api, state, plan: savedPlan, input, now: currentTime, persist, manual, paused: true });
        failures.push(...result.failures);
      }
      planError = failures.join("；");
      return;
    }
    const input = await readInputs(plan.day, plan.filter, plan.settings);
    const bound = new Set(Object.values(state.bindings).filter(binding => binding.day === plan.day)
      .map(binding => binding.taskKey));
    const sourceStates = input.universe.filter(task => bound.has(task.key))
      .map(task => [task.key, task.completed, task.completedAt, task.status]).sort();
    const signature = JSON.stringify([plan.day, plan.filter, plan.settings, sourceStates, input.tasks.map(task =>
      [task.key, task.title, task.estimate, task.effective, task.status, task.start, task.due, task.percent]), input.events.filter(event => plan.settings.avoidBusy && event.busy).map(event =>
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
    if (planError && await api.calendarOffline(state.settings.target)) {
      planError = "Thunderbird 当前离线。重新连接后可重试 CalDAV 日历更新。";
    }
    flushWordPress().catch(() => {});
    tell({ type: "planner-changed" });
  }
}

function scheduleUpdate(manual = false) {
  manualUpdateQueued ||= manual;
  if (timer !== undefined) return;
  timer = setTimeout(() => {
    timer = undefined;
    const queuedManualUpdate = manualUpdateQueued;
    manualUpdateQueued = false;
    run(() => updatePlan(queuedManualUpdate)).catch(() => {});
  }, 350);
}

async function model() {
  const { day } = await api.clock("", []);
  const [inputs, calendars, dayClock] = await Promise.all([
    readInputs(day, state.filter, state.settings),
    api.calendars(),
    api.clock(day, ["00:00", "24:00"]),
  ]);
  const currentTime = now();
  const calendarEvents = inputs.calendarEvents;
  const todayIds = new Set(calendarEvents.map(event => event.id));
  const legacyIds = new Set(inputs.rows.flatMap(task => task.eventLinks)
    .filter(link => !link.calendarId && todayIds.has(link.id)).map(link => link.id));
  const linkCalendars = legacyIds.size ? await api.eventLinkCalendars([...legacyIds]) : [];

  const events = Object.values(state.bindings).filter(value => value.day === day && value.last)
    .map(value => ({ ...value.last, archived: Boolean(state.history[value.uid]), taskKey: value.taskKey, taskRef: value.taskRef,
      notice: value.notice, error: value.error, ordinal: value.ordinal }));
  const booked = events.filter(event => !event.archived && event.status === "CONFIRMED" && event.start > currentTime);
  const planned = scheduleFor(inputs, state.settings, [...lockedSegments(state, day, currentTime), ...booked], currentTime);
  const existing = inputs.events.filter(event => state.filter.calendarIds == null || state.filter.calendarIds.includes(event.calendarId));
  return { day, dayClock, now: currentTime, calendarEvents, linkCalendars, settings: state.settings, filter: state.filter, calendars,
    planFilter: state.plan?.filter || null, tasks: inputs.rows, planned, existing, events,
    history: Object.values(state.history).sort((a, b) => b.end - a.end).map(archive => {
      const task = inputs.universe.some(item => item.key === archive.taskKey);
      return { ...archive, sourceMissing: archive.sourceMissing || (!task && !archive.taskRef.recurrence),
        upload: delivery.outbox[archive.archiveId]?.status || "pending",
        uploadError: delivery.outbox[archive.archiveId]?.error || "" };
    }),
    wordpress: { enabled: wordpress.enabled, site: wordpress.site, user: wordpress.user,
      configured: Boolean(wordpressLogin && wordpressLogin.scope === wordpressScope(wordpress.site, wordpress.user)),
      storageError: wordpressStorageError }, planError: [planError, sourceSyncError].filter(Boolean).join("；") };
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
  if (!other || other.readOnly) throw Error("相邻任务不可交换");
  // Free both destinations from legacy duplicate claims before journaling the pair.
  const destinations = new Set([item.effective, other.effective]);
  const duplicates = input.universe.filter(task => task.key !== item.key && task.key !== other.key &&
    destinations.has(task.order) && task.order !== input.order.get(task.key));
  if (duplicates.some(task => task.readOnly)) throw Error("有只读任务占用了相同排序号");
  for (const task of duplicates) await api.setOrder(task, input.order.get(task.key), task.order);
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

function boundTaskRefs() {
  const time = now();
  return Object.values(state.bindings).filter(binding => !state.history[binding.uid] &&
    (!binding.last || binding.last.end > time)).map(binding => binding.taskRef);
}

function refreshBoundSources() {
  if (sourceRefresh) return sourceRefresh;
  const refs = boundTaskRefs();
  if (!refs.length) {
    sourceSyncError = "";
    return Promise.resolve([]);
  }
  sourceRefresh = run(() => api.refreshTaskSources(refs)).then(failures => {
    sourceSyncError = failures.length ? "源任务同步失败：" + failures.join("；") : "";
    return failures;
  }, () => {
    sourceSyncError = "源任务同步失败，等待重试";
    return [sourceSyncError];
  }).finally(() => {
    sourceRefresh = undefined;
    scheduleUpdate();
  });
  return sourceRefresh;
}

browser.browserAction.onClicked.addListener(() => openPlanner());
const onCalendarChange = ({ kind, key, task }) => {
  if (kind === "network") {
    checkCalendar = true;
    attemptedSignature = "";
    refreshBoundSources();
  }
  if (kind === "task" && task && Object.values(state.bindings).some(binding => !state.history[binding.uid] &&
      binding.taskRef.calendarId === task.calendarId && binding.taskRef.id === task.id &&
      (!task.recurrence || task.recurrence === binding.taskRef.recurrence))) {
    // A parent change can affect all of its recurring task occurrences.
    attemptedSignature = "";
    checkCalendar = true;
  }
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
        (binding.last.alarmCount !== undefined && actual.alarmCount !== binding.last.alarmCount) ||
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
  if (message.action === "rowMenu") {
    return api.rowMenu(message.identity, message).then(command => ({ command }),
      error => ({ error: error.message || "无法打开 Thunderbird 菜单" }));
  }
  if (message.action === "wordpressCertificateException") {
    return Promise.resolve().then(async () => {
      const origin = new URL(dailyLogEndpoint(message.site.trim())).origin;
      return { added: await api.addWordPressCertificateException(origin) };
    }).catch(error => ({ error: error.message || "无法添加证书例外" }));
  }
  if (message.action === "refreshEvents") {
    return queue.then(async () => ({
      failures: await api.refreshEventCalendars(null, state.settings.target,
        [...new Set(boundTaskRefs().map(ref => ref.calendarId))]),
    })).catch(error => ({ error: error.message || "无法刷新事件" }));
  }
  if (message.action === "testWordPress") {
    return wordpressReady.then(async () => ({ status: await testWordPress(wordPressDraft(message.settings, wordpressLogin)) }))
      .catch(error => ({ error: error.message || "WordPress 凭据验证失败" }));
  }
  return run(async () => {
    switch (message.action) {
      case "model":
        if (sender.tab?.id && sender.url?.startsWith(browser.runtime.getURL("ui/index.html"))) {
          planTab = sender.tab.id;
        }
        return model();
      case "nativeFilter": return api.nativeFilter();
      case "openItem": await api.openItem(message.identity); break;
      case "rowMenuCommand": await api.rowMenuCommand(message.identity, message.command); break;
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
        if (settings.target && settings.target !== state.settings.target &&
            !(await api.calendars()).some(c => c.id === settings.target && c.writable)) {
          throw Error("目标日历不可写，请选择其他日历");
        }
        const live = Object.values(state.bindings).some(binding => !state.history[binding.uid] &&
          (!binding.last || binding.last.end > now()));
        if (live && state.plan?.settings.target !== settings.target) {
          throw Error("仍有未结束的计划事件，请保留当前目标日历");
        }
        const plan = state.plan ? { ...state.plan, settings } : undefined;
        const next = { ...state, settings, ...(plan ? { plan } : {}) };
        await store.set({ planner: next });
        const { planner: confirmed } = await store.get("planner");
        if (JSON.stringify(confirmed?.settings) !== JSON.stringify(settings)) {
          throw Error("计划设置保存后校验失败，请重试");
        }
        Object.assign(state, next);
        scheduleUpdate(true);
        return { settings: confirmed.settings };
      }
      case "order":
        await recoverMove();
        await changeOrder(message);
        scheduleUpdate();
        break;
      case "retryPlan": await updatePlan(true, message.restore === true); break;
      case "wordpress": {
        await wordpressReady;
        const prefs = message.settings;
        const previous = await api.getWordPressLogin();
        const { site, user, scope, password } = wordPressDraft(prefs, previous);
        const enabled = prefs.enabled && !prefs.clearPassword;
        if ((enabled || prefs.password) && (!scope || !password)) {
          throw Error("请填写 WordPress 站点、用户名和应用密码");
        }
        if (!prefs.clearPassword && previous && previous.scope !== scope && !password) {
          throw Error("站点或用户名已更改，请输入该账号的应用密码，或勾选清除已保存的密码");
        }
        await commitWordPress({ enabled, site, user }, previous, password ? { scope, password } : null);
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
  if (alarm.name === "task-planner-maintenance") {
    refreshBoundSources();
    scheduleUpdate();
  }
});
browser.alarms.create("task-planner-maintenance", { periodInMinutes: 1 });
refreshBoundSources();
scheduleUpdate();
