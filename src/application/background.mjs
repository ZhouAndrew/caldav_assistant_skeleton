import { currentWork, initExecution, isShelved, lifecycle, metrics, observeLifecycle, refFor, setShelved, shelfSummary, startWork, stopWork, terminal } from "./execution.mjs";
import { sameRevision } from "./event-revision.mjs";
import { continueChanges, finishContinuationShift, startContinuationShift } from "./continue-plan.mjs";
import { diaryTemplates, diaryText } from "./diary-templates.mjs";
import { assignOrder, freeIntervals, positive } from "../generated/planner.js";
import { baseFilter, isPlanReady, lastPlanDay, normalizeSettings, validateSettings } from "./settings.mjs";
import { archiveElapsed, availabilityWindows, belongsToPlan, busyEvents, confirmedBinding, decisionsDue, disarmFutureEvents,
  extensionCapacity, finishExtensions, futurePlanSlots, lockedSegments, queuedTasks, writeUserSlots,
  protectedBinding, protectedKeys, reconcile, releaseCancelledTasks, removeDuplicateSlots, reservedFor, reviewChanges,
  restorePausedAlarms, sameAlarms, scheduleFor } from "./reconcile.mjs";
import { dailyLogEndpoint, processOutbox, testWordPress } from "./wordpress.mjs";
import { completedOccurrenceAliases, planDrop } from "./task-order.mjs";

const api = browser.TaskPlanner;
const store = browser.storage.local;
const now = () => Math.floor(Date.now() / 1000);
const persisted = await store.get(["planner", "wordpress", "outbox"]);
const state = persisted.planner || { filter: baseFilter, firstSeen: {}, bindings: {}, history: {} };
state.settings = normalizeSettings(state.settings);
delete state.taskOrder;
state.slotDecisions ??= {};
state.continuations ??= {};
state.postponedUntil ??= {};
initExecution(state);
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

function confirmDiary(archive, decision, timeZone) {
  if (!archive) return;
  // Only an explicitly started execution may become a new actual-time diary.
  // Legacy confirmed diaries had no execution-session metadata. Preserve
  // their text and fields instead of rewriting history as zero actual time.
  if (!state.workRecords[archive.archiveId] && archive.diaryDecision) return;
  Object.assign(archive, metrics(state, archive.archiveId));
  if (archive.actualStart == null || archive.actualEnd == null) return;
  archive.diaryDecision = { ...decision, timeZone };
  archive.diaryText = diaryText(diaryTemplates(state.diaryTemplates), archive, decision, timeZone);
  archive.diaryRevision = Math.max(now(), (archive.diaryRevision ?? 0) + 1);
}
let queue = Promise.resolve();
let upload = Promise.resolve();
let timer;
let slotEndTimer;
let manualUpdateQueued = false;
let updatePending = false;
let updateJob;
let eventRefreshJob;
let checkCalendar = false;
let attemptedSignature = "";
let retryAfter = 0;
let planError = "";
let pendingPlanChange = Boolean(state.plan?.confirmedInputSignature && state.plan.pendingPlanChange);
let sourceSyncError = "";
let sourceRefresh;
let planTab;
let pendingReview;
const presentedDecisions = new Set();

const persist = () => store.set({ planner: state });
const saveOutbox = () => store.set({ outbox: delivery.outbox });
const eventKey = entry => JSON.stringify([entry.calendarId, entry.uid, ""]);
const tell = message => browser.runtime.sendMessage(message).catch(() => {});
function run(operation) {
  const result = queue.then(operation);
  queue = result.catch(() => {});
  return result;
}
async function executionWrite(change) {
  const keys = ["shelved", "workRecords", "startDismissed", "currentWorkId", "history", "slotDecisions", "continuations"];
  const previous = Object.fromEntries(keys.map(key => [key, structuredClone(state[key])]));
  try {
    const changed = change();
    if (changed !== false) await persist();
    return changed;
  } catch (error) {
    // Keep the original history object referenced by the WordPress outbox.
    const history = previous.history;
    delete previous.history;
    Object.assign(state, previous);
    for (const key of Object.keys(state.history)) delete state.history[key];
    Object.assign(state.history, history);
    throw error;
  }
}

async function syncTracked(known = []) {
  const tasks = new Map(known.map(task => [task.key, task]));
  const refs = new Map(Object.entries(state.shelved).map(([key, entry]) => [key, entry.ref]));
  const work = currentWork(state);
  if (work) refs.set(work.key, work.ref);
  if (!refs.size) return;
  const checked = await Promise.all([...refs].map(async ([key, ref]) => {
    try {
      if (tasks.has(key)) return [key, tasks.get(key)];
      const task = await api.getTask(ref);
      return [key, task ?? await api.getTask(ref, true)];
    }
    catch { return null; } // A read failure is not a lifecycle transition.
  }));
  await executionWrite(() => {
    let changed = false;
    for (const entry of checked) if (entry) changed = observeLifecycle(state, entry[0], entry[1], now()) || changed;
    return changed;
  });
}
function startRequests(plan, input, time) {
  if (!plan?.confirmed) return [];
  const selected = new Map(input.tasks.map(task => [task.key, task]));
  const work = currentWork(state);
  return Object.values(state.bindings).flatMap(binding => {
    const slot = binding.last, task = selected.get(binding.taskKey);
    if (!task || terminal(task) || isShelved(state, binding.taskKey) || !confirmedBinding(binding) ||
        !belongsToPlan(binding, plan) || state.history[binding.uid] || state.startDismissed[binding.uid] ||
        work?.id === binding.uid || slot?.status !== "CONFIRMED" ||
        slot.start > time || slot.end <= time || (task.scheduleStart ?? 0) > time) return [];
    return [{ id: binding.uid, key: task.key, title: task.title, start: slot.start, end: slot.end,
      resume: Boolean(state.workRecords[binding.uid]), actualDuration: metrics(state, binding.uid).actualDuration, blocked: Boolean(work) }];
  });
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
    for (const [id, archive] of Object.entries(state.history)) {
      if (!archive.diaryDecision) continue;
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

async function readInputs(day, filter, settings, availableCalendars) {
  const source = settings.availabilityCalendar;
  const firstClock = await api.clock(day, ["00:00", "24:00"]);
  const dateFormat = new Intl.DateTimeFormat("en-CA", {
    timeZone: firstClock.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  const dayOf = seconds => {
    const parts = Object.fromEntries(dateFormat.formatToParts(seconds * 1000).map(({ type, value }) => [type, value]));
    return [parts.year, parts.month, parts.day].join("-");
  };
  const calendars = source ? await (availableCalendars ?? api.calendars()) : [];
  const sourceUnavailable = Boolean(source && !calendars.some(calendar => calendar.id === source && calendar.supportsEvents));
  const markersForRange = source && !sourceUnavailable ? await api.events({ from: day, to: "", calendarIds: [source] }) : [];
  const through = source ? markersForRange.reduce((last, event) => {
    if (event.owner || event.status === "CANCELLED" || !Number.isSafeInteger(event.end) ||
        event.end <= firstClock.values[0]) return last;
    const endDay = dayOf(event.end - 1);
    return endDay > last ? endDay : last;
  }, day) : lastPlanDay(day, settings);
  const [finalClock, all, selected, events, manual] = await Promise.all([
    through === day ? null : api.clock(through, ["00:00", "24:00"]),
    api.tasks({ ...baseFilter, day }),
    api.tasks({ ...filter, day }),
    api.events({ from: day, to: through, calendarIds: null }),
    source ? [] : Promise.all(settings.windows.filter(window => !window.day || window.day >= day)
      .map(async window => {
        const { values: [start, end] } = await api.clock(window.day || day, [window.start, window.end]);
        return { start, end };
      })),
  ]);
  const variants = [...new Map([...all, ...selected].map(task =>
    [JSON.stringify([task.key, task.recurrenceFloating, task.recurrenceAt]), task])).values()];
  const aliases = completedOccurrenceAliases(variants);
  const isShadow = task => task.recurrenceFloating && aliases.has(task.key);
  const sortable = [...new Map(variants.filter(task => !isShadow(task))
    .map(task => [task.key, task])).values()];
  const sortableByKey = new Map(sortable.map(task => [task.key, task]));
  const universe = [...sortable, ...variants.filter(task => isShadow(task) && !sortableByKey.has(task.key))
    .map(task => ({ ...task, completed: true, status: "COMPLETED", percent: 100,
      completedAt: aliases.get(task.key).completedAt }))];
  await syncTracked(universe);
  let added = false;
  for (const task of universe) {
    if (task.created !== null || task.key in state.firstSeen) continue;
    state.firstSeen[task.key] = now();
    added = true;
  }
  if (added) await persist();
  const order = assignOrder(sortable, state.firstSeen);
  const rows = selected.filter(task => !isShadow(task) && sortableByKey.has(task.key))
    .map(task => ({ ...sortableByKey.get(task.key), effective: order.get(task.key), shelved: isShelved(state, task.key) }))
    .sort((a, b) => a.effective - b.effective || a.key.localeCompare(b.key));
  const eligible = rows.filter(task => !task.completed && task.status !== "CANCELLED").map(task => ({
    ...task,
    scheduleStart: task.start ?? (state.postponedUntil[task.key] === task.due ? task.due : null),
    continuation: state.continuations[task.key],
  }));
  if (filter.descending) eligible.reverse();
  const shelved = shelfSummary(eligible.filter(task => task.shelved), settings);
  const scheduled = eligible.filter(task => !task.shelved);
  const bindings = new Map(Object.values(state.bindings).map(binding => [eventKey(binding), binding]));
  const isProtected = event => protectedBinding(bindings.get(event.key));
  const ordinaryEvents = events.filter(event => !isProtected(event));
  const eventCalendars = new Map();
  for (const event of ordinaryEvents) {
    if (!eventCalendars.has(event.id)) eventCalendars.set(event.id, new Set());
    eventCalendars.get(event.id).add(event.calendarId);
  }
  const linkedEvents = new Set(scheduled.flatMap(task => task.eventLinks).flatMap(link => {
    const calendars = eventCalendars.get(link.id);
    const calendarId = link.calendarId || (calendars?.size === 1 ? calendars.values().next().value : "");
    return calendarId ? [JSON.stringify([calendarId, link.id])] : [];
  }));
  const linkedEventKeys = new Set(ordinaryEvents.filter(event => linkedEvents.has(JSON.stringify([event.calendarId, event.id])))
    .map(event => event.key));
  const protectedSlots = [...bindings.values()].filter(binding => protectedBinding(binding) &&
    binding.last.status === "CONFIRMED" && binding.last.end > now())
    .map(binding => ({ ...binding.last, planId: binding.planId, day: binding.day, taskKey: binding.taskKey, ordinal: binding.ordinal }));
  const ordinaryView = event => {
    const binding = bindings.get(event.key);
    if (!event.owner && !binding?.released) return event;
    return { ...event, legacyTaskKey: binding?.taskKey, notice: "现有事件，可编辑或删除" };
  };
  const legacySlots = ordinaryEvents.flatMap(event => {
    const binding = bindings.get(event.key);
    return binding && (binding.released || event.owner === binding.uid) && event.status !== "CANCELLED" &&
      event.end > now() && event.end > event.start ?
      [{ ...event, taskKey: binding.taskKey, ordinal: binding.ordinal }] : [];
  });
  const markers = ordinaryEvents.filter(event => event.calendarId === source && event.status !== "CANCELLED" &&
    Number.isSafeInteger(event.start) && Number.isSafeInteger(event.end) && event.start < event.end);
  const markerKeys = new Set(markers.map(event => event.key));
  const windows = availabilityWindows(source ? markers : manual, firstClock.values[0], (finalClock || firstClock).values[1]);
  const decisionTasks = new Map(universe.map(task => [task.key, task]));
  const decisionPlan = state.plan;
  if (decisionPlan?.confirmed) {
    const missingDecisionTasks = new Map();
    for (const binding of Object.values(state.bindings)) {
      if (!confirmedBinding(binding) || (!belongsToPlan(binding, decisionPlan) && !binding.awaitingDecision) ||
          binding.last?.status !== "CONFIRMED" || binding.last.end > now() || state.slotDecisions[binding.uid] ||
          state.history[binding.uid]?.reason !== "时段已结束" || decisionTasks.has(binding.taskKey)) continue;
      missingDecisionTasks.set(binding.taskKey, binding);
    }
    await Promise.all([...missingDecisionTasks.values()].map(async binding => {
      // Native recurring/date filters may omit yesterday's exact occurrence.
      try {
        const task = await api.getTask(binding.taskRef);
        if (task) decisionTasks.set(binding.taskKey, { ...task, key: binding.taskKey });
      } catch { /* Retry on the next maintenance pass; do not mark the task completed. */ }
    }));
  }
  return { universe, decisionTasks: [...decisionTasks.values()], sortable, order, rows, tasks: scheduled, shelved, windows, sourceUnavailable, dayOf, through, legacySlots, linkedEventKeys, protectedSlots,
    calendarEvents: events.map(event => markerKeys.has(event.key) ? { ...event, availability: true } :
      isProtected(event) ? event : ordinaryView(event)),
    events: ordinaryEvents.filter(event => event.calendarId !== source).map(ordinaryView) };
}

function reviewedPlan(day, id) {
  const previous = state.plan;
  const live = previous?.confirmed && Object.values(state.bindings).some(binding =>
    confirmedBinding(binding) && belongsToPlan(binding, previous) && !state.history[binding.uid] &&
    (!binding.last || binding.last.end > now()));
  const previousCoversDay = previous?.confirmed && (previous.through || previous.day) >= day;
  return { id: live || previousCoversDay ? previous.id : id, day, confirmed: true,
    settings: state.settings, filter: state.filter };
}

async function buildReview(id, earliest, orderReview = false) {
  const failures = await maintainPlanSlots(now());
  if (failures.length) throw Error(failures.join("；"));
  const { day } = await api.clock("", []);
  const currentTime = now();
  if (orderReview && (!state.settings.enabled || !state.plan?.confirmed)) throw Error("计划已暂停或变更，请重新预览");
  const plan = orderReview && state.settings.enabled && state.plan?.confirmed
    ? { id: state.plan.id, confirmed: true, day, settings: state.plan.settings, filter: state.plan.filter } : reviewedPlan(day, id);
  if (!isPlanReady(plan.settings)) throw Error("请在设置中启用计划事件、选择目标日历并指定可用时段");
  const calendars = await api.calendars();
  const calendar = calendars.find(item => item.id === plan.settings.target && item.writable && item.supportsEvents);
  if (!calendar) throw Error("目标日历不可用或不可写，请检查计划设置");
  const input = await readInputs(day, plan.filter, plan.settings, calendars);
  if (input.sourceUnavailable) throw Error("可用时段日历暂不可用，请检查计划设置");
  plan.through = input.through;
  const activePlan = state.plan;
  if (activePlan?.confirmed) {
    const source = await readInputs(day, activePlan.filter, activePlan.settings, calendars);
    input.awaitingDecision = attentionFor(activePlan, source, currentTime).excluded;
  }
  const result = scheduleReview(input, plan, currentTime, earliest);
  const changes = reviewChanges(state, plan, input, result, currentTime);
  const signature = JSON.stringify([plan, changes, result.unscheduled.map(({ task, seconds }) => [task.key, seconds]), input.shelved]);
  return { plan, input, result, changes, signature, calendar: calendar.name };
}

async function buildContinueReview(decisionId, seconds, earliest) {
  const plan = state.settings.enabled && state.plan?.confirmed ? state.plan : null;
  if (!plan) throw Error("计划已暂停");
  if (state.continuationShift) throw Error("已有顺延正在同步，请先重试日历更新");
  if (currentWork(state) && currentWork(state).id !== decisionId) throw Error("请先结束或停止当前正在计时的其他任务");
  if (!positive(seconds) || !Number.isSafeInteger(earliest + seconds)) throw Error("请输入有效的剩余时间");
  const { day, timeZone } = await api.clock("", []);
  const input = await readInputs(day, plan.filter, plan.settings);
  const current = now();
  if (earliest <= current) throw Error("切换时段已开始，请重新预览");
  const decision = attentionFor(plan, input, current).decisions.find(item => item.id === decisionId);
  if (!decision) throw Error("任务或计划已更新，请刷新后重试");
  if (input.sourceUnavailable) throw Error("可用时段日历暂不可用");
  const source = await api.getTask(state.bindings[decisionId].taskRef);
  if (!source || isShelved(state, decision.key) || source.completed || source.status === "CANCELLED" || source.start > current) {
    throw Error("源任务已变更，请刷新后重试");
  }
  const changes = continueChanges(state, plan, input, decision, seconds, earliest, current);
  const calendar = (await api.calendars()).find(item => item.id === plan.settings.target && item.writable && item.supportsEvents);
  if (!calendar) throw Error("目标日历不可写");
  return { plan, input, changes, calendar: calendar.name, signature: JSON.stringify([plan.id, changes]), timeZone };
}

function recordContinuationDiary(job, timeZone = job.timeZone) {
  const { start, end } = job.continuation;
  confirmDiary(state.history[job.decisionId], { action: "extend", seconds: end - start, slots: [job.continuation] }, timeZone);
}

function activeDiarySlots(plan, input, time) {
  const tasks = new Map(input.tasks.map(task => [task.key, task]));
  return Object.values(state.bindings).flatMap(binding => {
    const task = tasks.get(binding.taskKey);
    const slot = binding.last;
    return task && confirmedBinding(binding) && belongsToPlan(binding, plan) && slot?.status === "CONFIRMED" &&
      currentWork(state)?.id === binding.uid && slot.start <= time && time < slot.end && !state.history[binding.uid] ?
      [{ id: binding.uid, key: task.key, title: task.title, readOnly: task.readOnly, early: true }] : [];
  });
}

function attentionFor(plan, input, time) {
  const decisions = decisionsDue(state, plan, input, time).filter(item => !isShelved(state, item.key))
    .map(item => ({ ...item, ...metrics(state, item.id) }));
  const due = new Set(decisions.map(item => item.key));
  // A continuation may be only partly booked. Its elapsed booked slot still
  // needs a decision; the unbooked remainder reappears after acknowledgement.
  const queued = queuedTasks(state, plan, input).filter(item => !due.has(item.key));
  return { decisions, queued, excluded: new Set([...queued.map(item => item.key), ...due]) };
}

async function buildQueueReview(id, earliest) {
  const plan = state.settings.enabled && state.plan?.confirmed ? state.plan : null;
  if (!plan) throw Error("计划已暂停");
  const { day } = await api.clock("", []);
  const input = await readInputs(day, plan.filter, plan.settings);
  const item = queuedTasks(state, plan, input).find(entry => entry.id === id);
  if (!item) throw Error("任务已处理或已退出当前计划");
  if (input.sourceUnavailable) throw Error("可用时段日历暂不可用，剩余时间已保留");
  const task = input.tasks.find(entry => entry.key === item.key);
  const source = await api.getTask(task);
  if (!source || source.completed || source.status === "CANCELLED" || source.start !== task.start || source.due !== task.due) {
    throw Error("源任务已变化，请刷新后再续排");
  }
  const locked = lockedSegments(state, plan, now());
  const ids = new Set(locked.map(event => event.id));
  locked.push(...input.protectedSlots.filter(event => belongsToPlan(event, plan) && !ids.has(event.id)));
  const remaining = { ...task, continuation: { seconds: item.seconds, after: Number.MAX_SAFE_INTEGER } };
  const result = scheduleFor({ ...input, tasks: [remaining] }, { ...plan.settings, avoidBusy: true }, locked, earliest, plan);
  const changes = result.segments.map(segment => ({ action: "create",
    after: { ...segment, alarms: plan.settings.reminders === "first" && segment.ordinal > 1 ? [] : plan.settings.leads } }));
  const calendars = await api.calendars();
  const target = calendars.find(calendar => calendar.id === plan.settings.target && calendar.writable && calendar.supportsEvents);
  if (!target) throw Error("目标日历不可写，剩余时间已保留");
  return { plan, input, result, changes, calendar: target.name,
    signature: JSON.stringify([plan.id, plan.settings.target, item, changes]) };
}

function boundKeys(plan) {
  return new Set(Object.values(state.bindings).filter(binding => confirmedBinding(binding) && binding.last &&
    belongsToPlan(binding, plan)).map(binding => binding.taskKey));
}

function planSignature(day, plan, input) {
  const bound = boundKeys(plan);
  const sources = input.universe.filter(task => bound.has(task.key))
    .map(task => [task.key, task.completed, task.completedAt, task.status]).sort();
  const tasks = input.tasks.map(task =>
    [task.key, task.title, task.estimate, task.effective, task.status, task.scheduleStart, task.due, task.percent]);
  const busy = busyEvents(input, plan.settings)
    .map(event => [event.key, event.start, event.end, event.status]).sort();
  return JSON.stringify([day, plan.filter, plan.settings, input.windows, sources, tasks, busy]);
}

// Keep progress in the maintenance signature, but ignore it for rescheduling.
// Accept the existing 0.1.42 signature format without changing saved plans.
function schedulingSignature(raw) {
  try {
    const parts = JSON.parse(raw);
    const status = value => value === "IN-PROCESS" || value === "NEEDS-ACTION" ? "" : value;
    for (const row of parts[4]) if (!row[1]) row[3] = status(row[3]);
    for (const row of parts[5]) {
      row[4] = status(row[4]);
      row.length = 7;
    }
    return JSON.stringify(parts);
  } catch { return raw; }
}

function needsReview(plan, input, time) {
  if (!planInputsChanged(plan, input)) return false;
  const result = scheduleReview(input, plan, time, Math.ceil((time + 30) / 60) * 60);
  return reviewChanges(state, plan, input, result, time).length > 0;
}

// Compare priorities across a date rollover without treating elapsed windows as a reorder.
function priorityChanged(previous, current) {
  try {
    const oldRows = JSON.parse(previous)[5];
    const newRows = JSON.parse(current)[5];
    const oldKeys = new Set(oldRows.map(row => row[0]));
    const newKeys = new Set(newRows.map(row => row[0]));
    return JSON.stringify(oldRows.filter(row => newKeys.has(row[0])).map(row => row[0])) !==
      JSON.stringify(newRows.filter(row => oldKeys.has(row[0])).map(row => row[0]));
  } catch { return false; }
}

function planInputsChanged(plan, input) {
  const previous = state.plan;
  return previous?.confirmed && previous.id === plan.id && (
    previous.pendingOrderReview || priorityChanged(previous.confirmedInputSignature, planSignature(plan.day, plan, input)) ||
    JSON.stringify([previous.filter, previous.settings]) !== JSON.stringify([plan.filter, plan.settings]) ||
    (previous.confirmedInputDay === plan.day &&
      schedulingSignature(previous.confirmedInputSignature) !== schedulingSignature(planSignature(plan.day, plan, input)))
  );
}

function scheduleReview(input, plan, currentTime, earliest) {
  const future = futurePlanSlots(state, plan, currentTime);
  // Do not discard already-booked split segments while asking about an elapsed segment.
  const retained = planInputsChanged(plan, input)
    ? future.filter(slot => input.awaitingDecision?.has(slot.taskKey) && input.tasks.some(task => task.key === slot.taskKey)) : future;
  const reserved = [...lockedSegments(state, plan, currentTime), ...retained];
  const result = scheduleFor(input, plan.settings, reserved, earliest, plan);
  result.segments.unshift(...retained);
  return result;
}

async function maintainPlanSlots(now) {
  const options = { api, state, now, persist };
  const failures = await releaseCancelledTasks(options);
  return failures.length ? failures : removeDuplicateSlots(options);
}

async function updatePlan(manual = false, restore = false, approved) {
  try {
    let recoveryError;
    try {
      if (state.move?.entries) await recoverMove();
      await finishContinuationShift({ api, state, persist, recordDiary: recordContinuationDiary });
      await finishExtensions({ api, state, persist });
    } catch (error) { recoveryError = error; }
    const currentTime = now();
    await syncTracked();
    // Never archive a time slot still involved in an unfinished shift journal.
    const shifting = new Set(state.continuationShift?.writes.map(write => write.after.id) ?? []);
    await archiveElapsed({ api, state, now: currentTime, persist, skip: shifting });
    const plan = state.settings.enabled && state.plan?.confirmed ? state.plan : null;
    let maintenanceFailures = [];
    if (!approved && !recoveryError) {
      try { maintenanceFailures = await maintainPlanSlots(currentTime); }
      catch (error) { maintenanceFailures = [error.message]; }
    }
    if (recoveryError || maintenanceFailures.length) {
      if (plan) {
        const active = await readInputs((await api.clock("", [])).day, plan.filter, plan.settings);
        await presentSlotDecisions(attentionFor(plan, active, currentTime).decisions);
      }
      checkCalendar = true;
      planError = recoveryError?.message || maintenanceFailures.join("；");
      return;
    }
    if (!plan) {
      await browser.browserAction.setBadgeText({ text: "" });
      await browser.browserAction.setTitle({ title: state.settings.enabled ? "任务计划" : "任务计划已暂停" });
      pendingPlanChange = false;
      const verify = manual || checkCalendar;
      checkCalendar = false;
      const failures = await disarmFutureEvents({ api, state, now: currentTime, persist, verify });
      const savedPlan = state.plan?.confirmed ? state.plan : null;
      if (savedPlan && (boundTaskRefs().length || savedPlan.day === (await api.clock("", [])).day)) {
        const { day } = await api.clock("", []);
        const input = await readInputs(day, savedPlan.filter, savedPlan.settings);
        const result = await reconcile({ api, state, plan: savedPlan, input, now: currentTime, persist, manual, paused: true });
        failures.push(...result.failures);
      }
      planError = failures.join("；");
      return;
    }
    const { day } = await api.clock("", []);
    const input = approved?.input ?? await readInputs(day, plan.filter, plan.settings);
    const { decisions, queued, excluded } = attentionFor(plan, input, currentTime);
    const starts = startRequests(plan, input, currentTime);
    await presentSlotDecisions(decisions, starts.filter(item => !item.resume));
    const attention = decisions.length + queued.length + starts.length;
    const running = Boolean(currentWork(state));
    const normalTitle = attention ? `任务计划 · ${attention} 项待处理` : running ? "计划正在开展" : "任务计划";
    input.awaitingDecision = excluded;
    pendingPlanChange = !approved && !input.sourceUnavailable && needsReview({ ...plan, day }, input, currentTime);
    if (plan.pendingPlanChange !== pendingPlanChange) {
      plan.pendingPlanChange = pendingPlanChange;
      await persist();
    }
    await browser.browserAction.setBadgeText({ text: pendingPlanChange ? "!" : attention ? String(attention) : "" });
    await browser.browserAction.setTitle({ title: pendingPlanChange ? "计划有变化，请预览并确认" : normalTitle });
    if (input.sourceUnavailable) throw Error("可用时段日历暂不可用，请在设置中重新选择");
    const alarmFailures = await restorePausedAlarms({ api, state, plan, input, now: currentTime, persist });
    if (alarmFailures.length) throw Error(alarmFailures.join("；"));
    plan.through = input.through;
    const signature = planSignature(day, plan, input);
    if (plan.confirmedInputDay !== day && priorityChanged(plan.confirmedInputSignature, signature)) {
      plan.pendingOrderReview = true;
      await persist();
    }
    if (!plan.confirmedInputSignature || (plan.confirmedInputDay !== day && !plan.pendingOrderReview)) {
      plan.confirmedInputDay = day;
      plan.confirmedInputSignature = signature;
      plan.reconciledSignature = undefined;
    }
    const interrupted = Object.values(state.bindings).some(binding => confirmedBinding(binding) && belongsToPlan(binding, plan) &&
      (binding.closing || (binding.last?.end > currentTime && state.history[binding.uid] &&
        !state.history[binding.uid].releasedAt && ["源任务已提前完成", "源任务已退出计划筛选", "任务已推迟"]
          .includes(state.history[binding.uid].reason))));
    if (!manual && !checkCalendar && !interrupted && signature === plan.reconciledSignature) return;
    if (!manual && state.suspended) return;
    if (!manual && signature === attemptedSignature && currentTime < retryAfter) return;
    attemptedSignature = signature;
    retryAfter = currentTime + 30;
    const reconciledPlan = restore ? { ...plan, settings: { ...plan.settings, external: "restore" } } : plan;
    const bound = boundKeys(plan);
    const scopedInput = approved ? input : { ...input, tasks: input.tasks.filter(task => bound.has(task.key)) };
    const result = await reconcile({ api, state, plan: reconciledPlan, input: scopedInput, now: currentTime, persist, manual,
      paused: !approved && !restore, reviewed: approved?.result });
    pendingPlanChange = (!approved || result.failures.length > 0) && needsReview({ ...plan, day }, input, currentTime);
    plan.pendingPlanChange = pendingPlanChange;
    await browser.browserAction.setBadgeText({ text: pendingPlanChange ? "!" : attention ? String(attention) : "" });
    await browser.browserAction.setTitle({ title: pendingPlanChange ? "计划有变化，请预览并确认" : normalTitle });
    planError = result.failures.join("；");
    checkCalendar = Boolean(result.failures.length);
    if (!result.failures.length) {
      retryAfter = 0;
      plan.reconciledSignature = planSignature(day, plan, input);
      if (approved) {
        plan.confirmedInputSignature = plan.reconciledSignature;
        plan.confirmedInputDay = day;
        plan.pendingOrderReview = false;
      }
      await persist();
    }
    return { scheduled: result.applied, unscheduled: result.unscheduled.length };
  } catch (error) {
    planError = error.message;
  } finally {
    scheduleSlotEnd();
    if (planError && await api.calendarOffline(state.settings.target).catch(() => false)) {
      planError = "Thunderbird 当前离线。重新连接后可重试 CalDAV 日历更新。";
    }
    flushWordPress().catch(() => {});
    tell({ type: "planner-changed" });
  }
}

function scheduleSlotEnd() {
  clearTimeout(slotEndTimer);
  const time = Date.now();
  let next = Infinity;
  for (const binding of Object.values(state.bindings)) {
    const end = binding.last?.end * 1000;
    const start = binding.last?.start * 1000;
    if (confirmedBinding(binding) && !state.history[binding.uid] && binding.last?.status === "CONFIRMED" && end > time) {
      next = Math.min(next, end);
      if (state.settings.enabled && start > time && !isShelved(state, binding.taskKey)) next = Math.min(next, start);
    }
  }
  if (next - time < 2147483647) {
    slotEndTimer = setTimeout(() => scheduleUpdate(), next - time);
  }
}

function scheduleUpdate(manual = false) {
  manualUpdateQueued ||= manual;
  updatePending = true;
  if (timer !== undefined || updateJob) return;
  timer = setTimeout(() => {
    timer = undefined;
    updateJob = run(() => {
      const queuedManualUpdate = manualUpdateQueued;
      manualUpdateQueued = false;
      updatePending = false;
      return updatePlan(queuedManualUpdate);
    }).catch(error => { planError = error.message; }).finally(() => {
      updateJob = undefined;
      if (updatePending) scheduleUpdate();
    });
  }, 350);
}

async function model(requestedDay) {
  const { day } = await api.clock("", []);
  const plan = state.plan && ((state.plan.through || state.plan.day) >= day || state.plan.day === day) ?
    state.plan : { day };
  const calendarList = api.calendars();
  const [inputs, calendars] = await Promise.all([
    readInputs(day, state.filter, state.settings, calendarList), calendarList,
  ]);
  const lastDay = inputs.through;
  const previewDay = typeof requestedDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(requestedDay) &&
    new Date(requestedDay).toJSON()?.slice(0, 10) === requestedDay && requestedDay >= day && requestedDay <= lastDay ?
    requestedDay : day;
  const dayClock = await api.clock(previewDay, ["00:00", "24:00"]);
  const currentTime = now();
  const activePlan = state.settings.enabled && state.plan?.confirmed ? state.plan : null;
  const activeInputs = activePlan && (JSON.stringify([activePlan.filter, activePlan.settings]) ===
    JSON.stringify([state.filter, state.settings]) ? inputs :
    await readInputs(day, activePlan.filter, activePlan.settings, calendarList));
  const { decisions, queued, excluded } = activePlan ? attentionFor(activePlan, activeInputs, currentTime) :
    { decisions: [], queued: [], excluded: new Set() };
  const extensionMinutes = activePlan ? Math.floor(extensionCapacity(activeInputs, activePlan, currentTime) / 60) : 0;
  inputs.awaitingDecision = excluded;
  if (activeInputs) activeInputs.awaitingDecision = excluded;
  const calendarEvents = inputs.calendarEvents;
  const eventIds = new Set(calendarEvents.map(event => event.id));
  const legacyIds = new Set(inputs.rows.flatMap(task => task.eventLinks)
    .filter(link => !link.calendarId && eventIds.has(link.id)).map(link => link.id));
  const linkCalendars = legacyIds.size ? await api.eventLinkCalendars([...legacyIds]) : [];

  const events = Object.values(state.bindings).filter(value => confirmedBinding(value) && value.last &&
    (belongsToPlan(value, plan) || value.day >= day && value.day <= lastDay))
    .map(value => ({ ...value.last, archived: Boolean(state.history[value.uid]), taskKey: value.taskKey, taskRef: value.taskRef,
      protected: Boolean(protectedBinding(value)), notice: value.notice, error: value.error, ordinal: value.ordinal }));
  const booked = events.filter(event => !event.archived && event.status === "CONFIRMED" && event.start > currentTime &&
    !state.bindings[event.id]?.fixedExtension && belongsToPlan(state.bindings[event.id], plan));
  const reserved = [...lockedSegments(state, plan, currentTime), ...booked];
  const planned = scheduleFor(inputs, state.settings, reserved, currentTime, plan);
  const busy = busyEvents(inputs, state.settings);
  const existing = [...inputs.events, ...calendarEvents.filter(event => event.availability)].filter(event =>
    (state.filter.calendarIds == null || state.filter.calendarIds.includes(event.calendarId)));
  return { day, lastDay, previewDay, dayClock, now: currentTime, calendarEvents, linkCalendars,
    hasUpcomingWindows: inputs.windows.some(window => window.end > currentTime &&
      (!state.settings.startNext || window.start >= currentTime)),
    hasFreeWindows: freeIntervals(inputs.windows, [...busy, ...reservedFor(inputs, plan, reserved)], currentTime, state.settings.startNext).length > 0,
    eligibleCount: inputs.tasks.length,
    settings: state.settings, filter: state.filter, calendars,
    planFilter: state.plan?.confirmed ? state.plan.filter : null,
    planSettingsPending: Boolean(state.settings.enabled && state.plan?.confirmed &&
      JSON.stringify(state.plan.settings) !== JSON.stringify(state.settings)),
    tasks: inputs.rows, shelved: inputs.shelved,
    shelvedAll: Object.entries(state.shelved).map(([key, entry]) => ({ ...entry, key, title: inputs.universe.find(task => task.key === key)?.title ?? entry.title })), planned, existing, events, decisions, queued, extensionMinutes,
    startRequests: activePlan ? startRequests(activePlan, activeInputs, currentTime) : [], currentWork: currentWork(state),
    pendingPlanChange: Boolean(activePlan && !activeInputs.sourceUnavailable &&
      needsReview({ ...activePlan, day }, activeInputs, currentTime)),
    activeDiarySlots: activePlan ? activeDiarySlots(activePlan, activeInputs, currentTime) : [],
    history: Object.values(state.history).sort((a, b) => b.end - a.end).map(archive => {
      const task = inputs.universe.some(item => item.key === archive.taskKey);
      return { ...archive, ...(state.workRecords[archive.archiveId] ? metrics(state, archive.archiveId) : {}), sourceMissing: archive.sourceMissing || (!task && !archive.taskRef.recurrence),
        protected: Boolean(protectedBinding(state.bindings[archive.archiveId])),
        upload: archive.diaryDecision ? (delivery.outbox[archive.archiveId]?.status || "pending") :
          delivery.outbox[archive.archiveId]?.status === "sent" ? "sent" : "unconfirmed",
        uploadError: delivery.outbox[archive.archiveId]?.error || "" };
    }),
    wordpress: { enabled: wordpress.enabled, site: wordpress.site, user: wordpress.user,
      configured: Boolean(wordpressLogin && wordpressLogin.scope === wordpressScope(wordpress.site, wordpress.user)),
      storageError: wordpressStorageError, templates: diaryTemplates(state.diaryTemplates) }, planError: [...new Set([planError, sourceSyncError,
      ...Object.values(state.bindings).filter(binding => confirmedBinding(binding) && !binding.last).map(binding => binding.error),
    ].filter(Boolean))].join("；") };
}

async function saveCalendarOrder(entries) {
  state.move = { entries, attempted: 0 };
  try {
    await persist();
  } catch (error) {
    delete state.move;
    throw error;
  }
  await recoverDrop(false);
}

async function changeOrder(message) {
  const { day } = await api.clock("", []);
  const input = await readInputs(day, state.filter, state.settings);
  if (message.hideDone) input.rows = input.rows.filter(row => !row.completed && row.status !== "COMPLETED");
  if (message.shelfFilter === "hide") input.rows = input.rows.filter(row => !row.shelved);
  if (message.shelfFilter === "only") input.rows = input.rows.filter(row => row.shelved);
  if (message.target !== undefined) {
    if (message.descending !== Boolean(state.filter.descending)) throw Error("排序方向已变化，请重新拖动");
    const entries = planDrop({ ...input, universe: input.sortable }, message);
    if (!entries.length) return false;
    await saveCalendarOrder(entries);
    return true;
  }
  const item = input.rows.find(task => task.key === message.key);
  if (!item || item.readOnly) throw Error("任务已移出列表或不可写");
  if (!message.move) {
    if (message.original && JSON.stringify(message.original) !== JSON.stringify([item.key, item.effective, item.order])) {
      throw Error("该任务的排序号已变化，本次编辑已取消");
    }
    if (message.value !== null && (!positive(message.value) ||
        [...input.order].some(([key, value]) => key !== item.key && value === message.value))) {
      throw Error("排序号应为未占用的正整数");
    }
    if (message.value === item.order) return false;
    await api.setOrder(item, message.value, item.order);
    return true;
  }
  const display = message.descending ? [...input.rows].reverse() : input.rows;
  const other = display[display.findIndex(task => task.key === item.key) + message.move];
  if (!other || other.readOnly) throw Error("相邻任务不可交换");
  const snapshot = [item, other].map(t => [t.key, t.effective, t.order]);
  await saveCalendarOrder(planDrop({ ...input, universe: input.sortable },
    { key: item.key, target: other.key, snapshot }));
  return true;
}

async function recoverMove() {
  if (!state.move) return;
  if (state.move.entries) return recoverDrop();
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

async function recoverDrop(readCurrent = true) {
  const operation = state.move;
  const { entries } = operation;
  const pending = operation.rollback ? entries.slice(0, operation.attempted).reverse() : entries;
  try {
    for (const [index, { task, value }] of pending.entries()) {
      const current = readCurrent ? await api.getTask(task, true) : task;
      const target = operation.rollback ? task.order : value;
      const expected = operation.rollback ? value : task.order;
      if (current && current.order === target) continue;
      if (!current || current.order !== expected) {
        if (operation.rollback) continue; // Preserve a deletion or concurrent edit.
        throw Error("排序号已在其他客户端修改，请重新拖动");
      }
      if (!operation.rollback && operation.attempted <= index) {
        operation.attempted = index + 1;
        await persist();
      }
      await api.setOrder(task, target, expected);
      tell({ type: "planner-order-progress", done: index + 1, total: pending.length, rollback: !!operation.rollback });
    }
  } catch (error) {
    if (!operation.rollback) {
      operation.rollback = true;
      await persist();
      await recoverDrop();
    }
    throw error;
  }
  delete state.move;
  try {
    await persist();
  } catch (error) {
    state.move = operation;
    throw error;
  }
}

async function openPlanner(key = "", focusWindow = false) {
  async function focus(tab) {
    if (focusWindow && Number.isInteger(tab?.windowId) && browser.windows?.update) {
      try { await browser.windows.update(tab.windowId, { focused: true }); }
      catch (error) { console.warn("无法将 Thunderbird 窗口置前：", error.message); }
    }
  }
  const url = browser.runtime.getURL("ui/index.html") + (key ? "#" + encodeURIComponent(key) : "");
  if (planTab) {
    try {
      const tab = await browser.tabs.update(planTab, key ? { active: true, url } : { active: true });
      await focus(tab);
      if (!key) tell({ type: "planner-show-attention" });
      return;
    } catch { /* The user closed the tab. */ }
  }
  const tab = await browser.tabs.create({ url, active: true });
  planTab = tab.id;
  await focus(tab);
}

async function presentSlotDecisions(decisions, starts = []) {
  const requests = [...decisions, ...starts.map(item => ({ ...item, startPrompt: true }))];
  const attentionId = item => (item.startPrompt ? "start:" : "end:") + item.id;
  const due = new Set(requests.map(attentionId));
  for (const id of presentedDecisions) if (!due.has(id)) presentedDecisions.delete(id);
  const pending = requests.filter(decision => !presentedDecisions.has(attentionId(decision)));
  if (!pending.length) return;
  for (const decision of pending) if (!decision.startPrompt) state.bindings[decision.id].awaitingDecision = true;
  await persist();
  try {
    // Reuse the planner tab; a closed tab is recreated. Retry on the next tick
    // if Thunderbird cannot open it, even if awaitingDecision was persisted.
    await openPlanner("", true);
    for (const decision of pending) presentedDecisions.add(attentionId(decision));
  } catch (error) {
    console.warn("无法打开任务结束询问，稍后重试：", error.message);
  }
}

function boundTaskRefs() {
  const plan = state.settings.enabled && state.plan?.confirmed ? state.plan : null;
  const refs = new Map();
  for (const binding of Object.values(state.bindings)) {
    if (!confirmedBinding(binding) || !binding.last) continue;
    const archive = state.history[binding.uid];
    if ((!archive && binding.last.status === "CONFIRMED") ||
        (plan && (belongsToPlan(binding, plan) || binding.awaitingDecision) && archive?.reason === "时段已结束" && !state.slotDecisions[binding.uid])) {
      refs.set(binding.taskKey, binding.taskRef);
    }
  }
  for (const [key, shelf] of Object.entries(state.shelved)) refs.set(key, shelf.ref);
  const work = currentWork(state);
  if (work) refs.set(work.key, work.ref);
  return [...refs.values()];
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
const onCalendarChange = ({ kind, key, task, taskLifecycle }) => {
  if (kind === "task" && taskLifecycle && taskLifecycle.previous &&
      lifecycle(taskLifecycle.previous) !== lifecycle(taskLifecycle.current)) {
    // Read notifications in the serialized queue. A task may change twice
    // between maintenance ticks; use exact occurrence keys and transitions.
    run(async () => {
      if (!isShelved(state, key) && currentWork(state)?.key !== key) return;
      await executionWrite(() => observeLifecycle(state, key, taskLifecycle.current, now()));
      scheduleUpdate(true);
    }).catch(error => { planError = error.message; scheduleUpdate(true); });
  }
  if (kind === "network") {
    checkCalendar = true;
    attemptedSignature = "";
    refreshBoundSources();
  }
  if (kind === "task" && task && Object.values(state.bindings).some(binding => confirmedBinding(binding) && binding.last && !state.history[binding.uid] &&
      binding.taskRef.calendarId === task.calendarId && binding.taskRef.id === task.id &&
      (!task.recurrence || task.recurrence === binding.taskRef.recurrence))) {
    // A parent change can affect all of its recurring task occurrences.
    attemptedSignature = "";
    checkCalendar = true;
  }
  if (kind === "event" && Object.values(state.bindings).some(binding => protectedBinding(binding) && eventKey(binding) === key)) {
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
  guardTimer = setTimeout(() => {
    // Drain only the current batch. A change arriving during an awaited read
    // gets its own check, rather than being cleared by this older batch.
    const batch = [...managedChecks];
    managedChecks.clear();
    run(async () => {
      const update = [];
      for (const value of batch) {
        const binding = Object.values(state.bindings).find(entry => eventKey(entry) === value);
        if (!protectedBinding(binding)) continue;
        let actual;
        try {
          actual = await api.getEvent({ calendarId: binding.calendarId, id: binding.uid }, false);
        } catch (error) {
          binding.notice = "无法核对受保护事件，等待日历同步：" + error.message;
          update.push(binding);
          continue;
        }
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
      if (update.length) checkCalendar = true;
      await persist();
      if (update.length) scheduleUpdate();
      else tell({ type: "planner-changed" });
    }).catch(() => {});
  }, 400);
}

async function releasePlanProtection(key, cleanNote) {
  const binding = Object.values(state.bindings).find(value => eventKey(value) === key);
  if (binding?.released) return { warning: "" };
  if (!protectedBinding(binding)) throw Error("找不到受保护的计划事件");
  binding.released = true;
  try {
    await persist();
    const { planner } = await store.get("planner");
    if (planner?.bindings[binding.uid]?.released !== true) throw Error("解除保护后回读校验失败");
  } catch (error) {
    delete binding.released;
    throw error;
  }
  await api.setManaged(protectedKeys(state));
  let warning = "";
  if (cleanNote) {
    try {
      await api.releaseEvent({ calendarId: binding.calendarId, id: binding.uid });
    } catch (error) {
      warning = "已解除保护。日历备注清理失败：" + error.message;
    }
  }
  tell({ type: "planner-changed" });
  return { warning };
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (message.type !== "planner") return undefined;
  if (message.action === "rowMenu") {
    return api.rowMenu(message.identity, message).then(command => ({ command }),
      error => ({ error: error.message || "无法打开 Thunderbird 菜单" }));
  }
  if (message.action === "rowMenuCommand" && ["force-edit", "force-delete"].includes(message.command)) {
    return api.rowMenuCommand(message.identity, message.command).then(() => ({ ok: true }),
      error => ({ error: error.message || "无法执行日历操作" }));
  }
  if (message.action === "wordpressCertificateException") {
    return Promise.resolve().then(async () => {
      const origin = new URL(dailyLogEndpoint(message.site.trim())).origin;
      return { added: await api.addWordPressCertificateException(origin) };
    }).catch(error => ({ error: error.message || "无法添加证书例外" }));
  }
  if (message.action === "refreshEvents") {
    if (!eventRefreshJob) {
      const requestedAt = Date.now();
      eventRefreshJob = run(async () => {
        if (Date.now() - requestedAt >= 45000) throw Error("日历刷新请求已过期，请重试");
        return { failures: await api.refreshEventCalendars(null, state.settings.target,
          [...new Set(boundTaskRefs().map(ref => ref.calendarId))]) };
      }).catch(error => ({ error: error.message || "无法刷新事件" })).finally(() => {
        eventRefreshJob = undefined;
      });
    }
    return eventRefreshJob;
  }
  if (message.action === "testWordPress") {
    return wordpressReady.then(async () => ({ status: await testWordPress(wordPressDraft(message.settings, wordpressLogin)) }))
      .catch(error => ({ error: error.message || "WordPress 凭据验证失败" }));
  }
  const requestedAt = Date.now();
  return run(async () => {
    switch (message.action) {
      case "setShelved": {
        const source = await api.getTask(message.identity, true);
        if (!source || source.key !== message.identity.key) throw Error("任务已变化，请刷新");
        if (typeof message.value !== "boolean") throw Error("无效的搁置操作");
        if (state.continuationShift || Object.values(state.bindings).some(binding => binding.extension)) throw Error("正在恢复已确认的日历写入，请先重试日历更新");
        await executionWrite(() => setShelved(state, source, message.value, now()));
        pendingReview = undefined;
        await updatePlan(true);
        tell({ type: "planner-changed" });
        return { ok: true, planError };
      }
      case "startWork": {
        const plan = state.settings.enabled && state.plan?.confirmed ? state.plan : null;
        if (!plan) throw Error("计划已暂停");
        const binding = state.bindings[message.id];
        if (!confirmedBinding(binding) || !belongsToPlan(binding, plan)) throw Error("该计划事件已变化");
        const { day } = await api.clock("", []);
        const input = await readInputs(day, plan.filter, plan.settings);
        const source = await api.getTask(binding.taskRef, true);
        if (!source || terminal(source) || (source.start ?? 0) > now() || !startRequests(plan, input, now()).some(item => item.id === message.id))
          throw Error("该任务当前不能开始，请刷新");
        const event = await api.getEvent(binding.last, true);
        if (!event || !sameRevision(event.revision, binding.last.revision)) throw Error("日历事件已变化，请先核对");
        await executionWrite(() => startWork(state, binding, source, now()));
        pendingReview = undefined;
        scheduleUpdate();
        tell({ type: "planner-changed" });
        return { ok: true };
      }
      case "dismissStart": {
        const binding = state.bindings[message.id];
        if (!confirmedBinding(binding) || currentWork(state)?.id === message.id ||
            binding.last?.start > now() || binding.last?.end <= now()) throw Error("时段已变化");
        await executionWrite(() => { state.startDismissed[message.id] = true; });
        scheduleUpdate();
        tell({ type: "planner-changed" });
        return { ok: true };
      }
      case "stopWork":
      case "completeWork":
      case "cancelWork": {
        const work = currentWork(state);
        if (!work || work.id !== message.id) throw Error("当前实际执行已变化");
        const requestedEnd = now();
        let actualEnd = requestedEnd;
        if (message.action !== "stopWork") {
          const completing = message.action === "completeWork";
          await api.rowMenuCommand(work.ref, completing ? "complete-slot" : "cancel-task");
          const source = await api.getTask(work.ref, true);
          if (completing ? !source?.completed : source?.status !== "CANCELLED")
            throw Error("任务结束状态回读失败");
          if (completing && Number.isSafeInteger(source.completedAt) &&
              source.completedAt >= work.startedAt && source.completedAt <= now()) actualEnd = source.completedAt;
        }
        await executionWrite(() => stopWork(state, actualEnd, message.action === "completeWork" ? "complete" :
          message.action === "cancelWork" ? "cancel" : "stop"));
        pendingReview = undefined;
        if (message.action === "completeWork") {
          const { timeZone } = await api.clock("", []);
          await updatePlan(true);
          const archive = state.history[work.id];
          if (archive) {
            confirmDiary(archive, { action: "complete", earlyEnd: actualEnd < work.plannedEnd ? actualEnd : undefined }, timeZone);
            await persist();
            flushWordPress().catch(() => {});
          }
        } else if (message.action === "cancelWork") await updatePlan(true);
        else scheduleUpdate(true);
        tell({ type: "planner-changed" });
        return { ok: true, planError };
      }
      case "model":
        if (Date.now() - requestedAt >= 45000) throw Error("任务计划读取请求已过期，请重试");
        if (sender.tab?.id && sender.url?.startsWith(browser.runtime.getURL("ui/index.html"))) {
          planTab = sender.tab.id;
        }
        return model(message.previewDay);
      case "nativeFilter": return api.nativeFilter();
      case "openItem": await api.openItem(message.identity); break;
      case "rowMenuCommand": {
        await api.rowMenuCommand(message.identity, message.command);
        await syncTracked();
        scheduleUpdate(true);
        if (message.command.startsWith("postpone:")) {
          const task = await api.getTask(message.identity);
          if (task?.start == null && task?.due != null) {
            state.postponedUntil[task.key] = task.due;
            await persist();
          }
          scheduleUpdate(true);
        }
        break;
      }
      case "slotDecision": {
        const plan = state.settings.enabled && state.plan?.confirmed ? state.plan : null;
        if (!plan) throw Error("计划已暂停或变更");
        const { day, timeZone } = await api.clock("", []);
        const input = await readInputs(day, plan.filter, plan.settings);
        const time = now();
        const { decisions, queued } = attentionFor(plan, input, time);
        const decision = decisions.find(item => item.id === message.id) ??
          (message.choice === "complete" ? activeDiarySlots(plan, input, time).find(item => item.id === message.id) : undefined) ??
          (["complete", "unqueue"].includes(message.choice) ? queued.find(item => item.id === message.id) : undefined);
        if (!decision) throw Error("任务或计划已更新，请刷新后重试");
        const binding = state.bindings[decision.id];
        const source = await api.getTask(binding.taskRef);
        if (!source || source.status === "CANCELLED" || source.completed) {
          scheduleUpdate(true);
          throw Error("源任务已变更，请核对 Thunderbird 任务");
        }
        if (message.choice === "scheduled") {
          if (!decision.remainingBooked) throw Error("原续做时段已变更，请刷新后重试");
          await executionWrite(() => {
            if (currentWork(state)?.id === decision.id) stopWork(state, now(), "scheduled");
            state.slotDecisions[decision.id] = { action: "scheduled" };
            confirmDiary(state.history[decision.id], { action: "scheduled" }, timeZone);
          });
          scheduleUpdate();
          return { planError: "" };
        }
        if (decision.remainingBooked && !["complete", "scheduled"].includes(message.choice)) {
          throw Error("已有后续排程，请先确认是否按原计划继续");
        }
        if (message.choice === "unqueue") {
          if (decision.bookedSeconds !== 0) throw Error("已有续排时段，请刷新后核对");
          await executionWrite(() => {
            delete state.slotDecisions[decision.id];
            delete state.continuations[decision.key];
          });
          scheduleUpdate();
          return { planError: "" };
        }
        if (message.choice === "complete") {
          await api.rowMenuCommand(binding.taskRef, "complete-slot");
          const completed = await api.getTask(binding.taskRef, true);
          if (!completed?.completed) throw Error("任务完成状态回读失败");
          await executionWrite(() => {
            state.slotDecisions[decision.id] = { action: "complete" };
            delete state.continuations[decision.key];
            delete state.shelved[decision.key];
            const work = currentWork(state);
            const verifiedEnd = Number.isSafeInteger(completed.completedAt) && completed.completedAt <= now()
              && (!work || completed.completedAt >= work.startedAt) ? completed.completedAt : time;
            if (work?.key === decision.key) stopWork(state, verifiedEnd, "complete");
            if (!state.history[decision.id] && decision.early) {
              const { start, end, title } = binding.last;
              state.history[decision.id] = { archiveId: decision.id, id: decision.id, calendarId: binding.calendarId,
                day: binding.day, taskRef: binding.taskRef, taskKey: binding.taskKey, status: "CONFIRMED",
                title, start, end, archivedAt: time, reason: "源任务已提前完成" };
            }
            const savedArchive = state.history[decision.id];
            if (savedArchive) {
              savedArchive.completedAt = completed.completedAt ?? now();
              savedArchive.completionOrigin = completed.completedAt ? "task" : "observed";
              const earlyEnd = decision.early && savedArchive.completedAt < savedArchive.end ? savedArchive.completedAt : undefined;
              confirmDiary(savedArchive, { action: "complete", earlyEnd }, timeZone);
            }
          });
        } else {
          const seconds = message.seconds;
          if (!positive(seconds) || !Number.isSafeInteger(time + seconds)) throw Error("请输入有效的剩余时间");
          if (message.choice === "extend") {
            throw Error("延时需要先预览并明确确认开始、结束时间");
          } else if (message.choice === "requeue") {
            if (!input.tasks.some(task => task.key === decision.key)) throw Error("源任务不在当前计划筛选内，请先调整计划筛选");
            await executionWrite(() => {
              if (currentWork(state)?.id === decision.id) stopWork(state, now(), "requeue");
              state.slotDecisions[decision.id] = { action: "requeue" };
              state.continuations[decision.key] = { seconds, after: decision.end, anchor: decision.id };
              confirmDiary(state.history[decision.id], { action: "requeue", seconds }, timeZone);
            });
            scheduleUpdate();
            return { planError: "" };
          } else throw Error("未知操作");
        }
        await updatePlan(true);
        return { planError };
      }
      case "filter":
        state.filter = message.filter;
        await persist();
        break;
      case "reviewPlan": {
        const earliest = Math.ceil((now() + 30) / 60) * 60;
        const token = crypto.randomUUID();
        const orderReview = Boolean(message.orderReview && state.settings.enabled && state.plan?.confirmed);
        const review = await buildReview(token, earliest, orderReview);
        pendingReview = { token, earliest, orderReview, signature: review.signature };
        return { token, calendar: review.calendar, changes: review.changes, unscheduled: review.result.unscheduled.length,
          unscheduledDetails: review.result.unscheduled, shelved: review.input.shelved };
      }
      case "reviewContinue": {
        const earliest = Math.ceil((now() + 45) / 60) * 60;
        const token = crypto.randomUUID();
        const review = await buildContinueReview(message.id, message.seconds, earliest);
        pendingReview = { token, earliest, continuation: { id: message.id, seconds: message.seconds },
          signature: review.signature };
        return { token, calendar: review.calendar, changes: review.changes, unscheduled: 0, unscheduledDetails: [] };
      }
      case "reviewQueue": {
        const earliest = Math.ceil((now() + 30) / 60) * 60;
        const token = crypto.randomUUID();
        const review = await buildQueueReview(message.id, earliest);
        pendingReview = { token, earliest, queueId: message.id, signature: review.signature };
        return { token, calendar: review.calendar, changes: review.changes, unscheduled: review.result.unscheduled.length,
          unscheduledDetails: review.result.unscheduled };
      }
      case "discardReview":
        if (pendingReview?.token === message.token) pendingReview = undefined;
        break;
      case "confirmPlan": {
        const draft = pendingReview;
        if (!draft || draft.token !== message.token) throw Error("预览已失效，请重新预览计划");
        pendingReview = undefined;
        const review = draft.continuation ?
          await buildContinueReview(draft.continuation.id, draft.continuation.seconds, draft.earliest) :
          draft.queueId ? await buildQueueReview(draft.queueId, draft.earliest) : await buildReview(draft.token, draft.earliest, draft.orderReview);
        if (review.signature !== draft.signature) throw Error("任务、时段或日历已变化，请重新预览后确认");
        for (const { before } of review.changes) {
          if (!before) continue;
          const actual = await api.getEvent(before, true);
          if (!actual || !sameRevision(actual.revision, before.revision)) {
            throw Error("日历中的事件已变化，请核对原事件后再预览");
          }
        }
        const expired = review.changes.some(({ before, after }) =>
          (before && before.start <= now() && (!draft.continuation || after?.start !== before.start)) ||
          (after && (draft.continuation && before?.start === after.start ? after.end : after.start) <= now()));
        if (expired) throw Error("待确认的时段已开始，请重新预览");
        if (!review.changes.length) {
          pendingPlanChange = false;
          if (state.plan) {
            state.plan.pendingPlanChange = false;
            state.plan.pendingOrderReview = false;
            state.plan.confirmedInputDay = review.plan.day;
            state.plan.confirmedInputSignature = planSignature(review.plan.day, state.plan, review.input);
          }
          await persist();
          scheduleUpdate();
          return { result: { scheduled: 0, unscheduled: review.result.unscheduled.length }, planError: "" };
        }
        if (draft.continuation) {
          try {
            if (currentWork(state)?.id === draft.continuation.id) await executionWrite(() => stopWork(state, now(), "extend"));
            await startContinuationShift({ api, state, plan: review.plan, input: review.input,
              decisionId: draft.continuation.id, changes: review.changes, timeZone: review.timeZone,
              persist, recordDiary: recordContinuationDiary });
            return { result: { scheduled: review.changes.length, unscheduled: 0 }, planError: "" };
          } finally {
            scheduleUpdate();
          }
        }
        if (draft.queueId) {
          try {
            const scheduled = await writeUserSlots({ api, state, plan: review.plan, input: review.input,
              segments: review.result.segments, persist });
            if (scheduled !== review.changes.length) throw Error("有时段已过期，请重新预览剩余时间");
            const archive = state.history[draft.queueId];
            if (archive?.diaryDecision?.action === "requeue") {
              const decision = archive.diaryDecision;
              confirmDiary(archive, { ...decision, slots: [...(decision.slots ?? []), ...review.result.segments] }, decision.timeZone);
              await persist();
            }
            return { result: { scheduled, unscheduled: review.result.unscheduled.length }, planError: "" };
          } finally {
            scheduleUpdate();
          }
        }
        const previous = state.plan;
        const suspended = state.suspended;
        // A preview is not an applied plan. Keep an explicit dirty marker
        // until every event write/read-back succeeds, including across restart.
        // Otherwise a partial write would establish the new order as the
        // confirmed baseline and leave the remaining VEVENTs unchanged.
        state.plan = { ...review.plan, pendingOrderReview: true,
          ...(previous?.id === review.plan.id ? {
            confirmedInputDay: previous.confirmedInputDay,
            confirmedInputSignature: previous.confirmedInputSignature,
          } : {}) };
        state.suspended = "";
        try {
          await persist();
        } catch (error) {
          state.plan = previous;
          state.suspended = suspended;
          throw error;
        }
        const result = await updatePlan(true, false, review);
        return { result, planError };
      }
      case "settings": {
        const settings = validateSettings(message.settings);
        if (settings.availabilityCalendar && settings.availabilityCalendar !== state.settings.availabilityCalendar &&
            !(await api.calendars()).some(c => c.id === settings.availabilityCalendar && c.supportsEvents)) {
          throw Error("请选择支持事件的可用时段日历");
        }
        if (settings.target && settings.target !== state.settings.target &&
            !(await api.calendars()).some(c => c.id === settings.target && c.writable)) {
          throw Error("目标日历不可写，请选择其他日历");
        }
        const live = Object.values(state.bindings).some(binding => confirmedBinding(binding) && binding.last &&
          !state.history[binding.uid] && binding.last.end > now());
        if (live && state.plan?.settings.target !== settings.target) {
          throw Error("仍有未结束的计划事件，请保留当前目标日历");
        }
        const enabledChanged = state.settings.enabled !== settings.enabled;
        const next = { ...state, settings };
        if (enabledChanged && settings.enabled && state.plan?.confirmed) {
          const plan = state.plan;
          next.bindings = { ...state.bindings };
          for (const binding of Object.values(state.bindings)) {
            if (!confirmedBinding(binding) || !belongsToPlan(binding, plan) || state.history[binding.uid] ||
                binding.pausedAlarms || binding.last?.status !== "CONFIRMED" || binding.last.alarmCount !== 0 ||
                binding.last.start <= now() || (plan.settings.reminders === "first" && binding.ordinal > 1)) continue;
            next.bindings[binding.uid] = { ...binding, pausedAlarms: plan.settings.leads };
          }
        }
        await store.set({ planner: next });
        const { planner: confirmed } = await store.get("planner");
        if (JSON.stringify(confirmed?.settings) !== JSON.stringify(settings)) {
          throw Error("计划设置保存后校验失败，请重试");
        }
        Object.assign(state, next);
        if (enabledChanged || !settings.enabled) scheduleUpdate(true);
        else tell({ type: "planner-changed" });
        return { settings: confirmed.settings };
      }
      case "releasePlanEvent": return releasePlanProtection(message.key, true);
      case "order": {
        await recoverMove();
        try {
          const activePlan = state.settings.enabled && state.plan?.confirmed ? state.plan : null;
          const day = activePlan ? (await api.clock("", [])).day : null;
          const before = activePlan ? await readInputs(day, activePlan.filter, activePlan.settings).catch(() => null) : null;
          const changed = await changeOrder(message);
          let reviewOrder = false;
          if (changed && activePlan) {
            // Order writes were verified by setOrder. Re-read the actual task order,
            // not the stale table or a plan filtered by a different UI selection.
            const after = await readInputs(day, activePlan.filter, activePlan.settings).catch(() => null);
            const priorities = input => JSON.stringify(input.tasks.map(task => task.key));
            if (!before || !after || priorities(before) !== priorities(after)) {
              activePlan.pendingOrderReview = true;
              await persist();
            }
            if (after) {
              after.awaitingDecision = attentionFor(activePlan, after, now()).excluded;
              reviewOrder = needsReview({ ...activePlan, day }, after, now());
              if (!reviewOrder && !after.sourceUnavailable && activePlan.pendingOrderReview) {
                activePlan.pendingOrderReview = false;
                activePlan.confirmedInputDay = day;
                activePlan.confirmedInputSignature = planSignature(day, activePlan, after);
                await persist();
              }
            } else reviewOrder = true;
          }
          return { ok: true, changed, reviewOrder };
        } finally {
          scheduleUpdate();
        }
      }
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
      case "diaryTemplates":
        state.diaryTemplates = diaryTemplates(message.templates);
        await persist();
        return { templates: state.diaryTemplates };
      case "retryWordPress": flushWordPress(true).catch(() => {}); break;
      default: throw Error("未知操作");
    }
    return { ok: true };
  }).catch(error => ({ error: error.message || "操作失败" }));
});

try {
  api.onReleaseProtection?.addListener((key, cleanNote) => run(() => releasePlanProtection(key, cleanNote)));
  await api.setManaged(protectedKeys(state));
  await api.activate();
  // 0.1.41 saved a deletion journal even after archiving a successful delete.
  // Confirm the old event really is gone before removing its stale protection.
  let migrated = false;
  for (const binding of Object.values(state.bindings)) {
    if (!binding.deleting || binding.last?.status !== "CANCELLED" || !state.history[binding.uid]) continue;
    try {
      const actual = await api.getEvent({ calendarId: binding.calendarId, id: binding.uid }, true);
      if (!actual && !(await api.calendarOffline(binding.calendarId))) {
        binding.removedFromCalendar = true;
        delete binding.deleting;
        migrated = true;
      }
    } catch { /* Keep protection until the calendar can be read. */ }
  }
  if (migrated) {
    await persist();
    await api.setManaged(protectedKeys(state));
  }
  api.onOpenPlan.addListener(key => openPlanner(key));
  api.onChanged.addListener(onCalendarChange);
  for (const binding of Object.values(state.bindings).filter(protectedBinding)) scheduleManagedCheck(eventKey(binding));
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
