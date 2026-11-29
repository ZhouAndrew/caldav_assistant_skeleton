import { makeSchedule } from "../generated/planner.js";

const fields = ["title", "start", "end", "status"];
const noteMarker = "【计划事件 · 只读】";
const eventRef = record => ({ calendarId: record.calendarId, id: record.uid });
function alarmOffsets(event) {
  return event.alarms ?? (event.alarm == null ? [] : [event.alarm]);
}

export function sameAlarms(a, b) {
  return JSON.stringify(alarmOffsets(a)) === JSON.stringify(alarmOffsets(b));
}

const unchanged = (a, b) => a && b && fields.every(key => a[key] === b[key]) && sameAlarms(a, b);
const format = value => new Date(value * 1000).toISOString();

export function scheduleFor(input, settings, locked, now) {
  const busy = input.events.filter(event => event.busy && event.status !== "CANCELLED" && !event.owner);
  return makeSchedule(input.tasks, input.windows, settings.avoidBusy ? busy : [], locked,
    { ...settings, now });
}

function requestEvent(binding, segment, settings) {
  return {
    ...eventRef(binding), owner: binding.uid, title: segment.title, start: segment.start, end: segment.end,
    alarms: settings.reminders === "first" && segment.ordinal > 1 ? [] : settings.leads,
    status: "CONFIRMED",
  };
}

function cancelled(event) {
  return { ...event, alarms: [], status: "CANCELLED" };
}

function completionFor(source, previous, now) {
  if (!source?.completed) return undefined;
  if (Number.isSafeInteger(source.completedAt) && source.completedAt > 0 && source.completedAt <= now) {
    return { at: source.completedAt, origin: "task" };
  }
  return previous && !previous.reopened ? previous : { at: now, origin: "observed" };
}

function snapshot(binding, state, reason, currentTime, sourceMissing = false, completion) {
  if (state.history[binding.uid]) return;
  const { title, start, end, status } = binding.last;
  state.history[binding.uid] = {
    archiveId: binding.uid, day: binding.day, taskKey: binding.taskKey, taskRef: binding.taskRef,
    ordinal: binding.ordinal, title, start, end, status, reason, sourceMissing, archivedAt: currentTime,
    ...eventRef(binding),
    ...(completion ? { completedAt: completion.at, completionOrigin: completion.origin } : {}),
    logText: title + " | " + format(start) + " – " + format(end) + " | " + reason +
      (completion ? " | " + (completion.origin === "task" ? "实际完成 " : "检测到完成 ") + format(completion.at) : ""),
  };
}

function createBinding(state, plan, task, segment) {
  const binding = {
    uid: crypto.randomUUID(), day: plan.day, calendarId: plan.settings.target,
    taskKey: task.key, taskRef: { calendarId: task.calendarId, id: task.id, recurrence: task.recurrence },
    ordinal: segment.ordinal, last: null,
  };
  state.bindings[binding.uid] = binding;
  return binding;
}

export function lockedSegments(state, day, now) {
  return Object.values(state.bindings).filter(binding => binding.day === day && binding.last &&
    binding.last.status === "CONFIRMED" && binding.last.start <= now).map(binding => {
    const archive = state.history[binding.uid];
    const completion = state.taskCompletions?.[binding.taskKey];
    const { start, end } = binding.last;
    return { ...binding.last, taskKey: binding.taskKey, ordinal: binding.ordinal,
      end: Math.max(start, Math.min(end, archive?.completedAt ?? end)),
      countsTowardEstimate: !(archive && completion && start <= completion.at) };
  }).filter(segment => segment.start < segment.end);
}

async function synchronize(api, binding, desired, settings) {
  const ref = eventRef(binding);
  const actual = await api.getEvent(ref, true);
  if (actual && actual.owner && actual.owner !== binding.uid) throw Error("事件 UID 已被其他记录占用");
  if (!actual && binding.last && settings.external !== "restore") throw Error("已有计划事件被外部删除");
  if (actual && binding.last && !unchanged(actual, binding.last) &&
      !unchanged(actual, desired) && settings.external !== "restore") {
    throw Error("计划事件被其他客户端更改，请确认");
  }
  if (actual && unchanged(actual, desired) && actual.owner === binding.uid) {
    if (actual.note.includes(noteMarker)) return actual;
    if (settings.missingNote === "warn") {
      binding.notice = "只读便条缺失，事件继续锁定";
      return actual;
    }
  }
  return api.writeEvent(desired, actual?.revision ?? null);
}

async function exitedSources(api, bindings, state, tasks, universe, now) {
  const known = new Map(universe.map(task => [task.key, task]));
  const exits = new Map();
  const completions = state.taskCompletions ??= {};
  const activeKeys = new Set(bindings.filter(binding => !state.history[binding.uid]).map(binding => binding.taskKey));
  const checked = new Set();
  for (const binding of bindings) {
    const key = binding.taskKey;
    if (checked.has(key)) continue;
    checked.add(key);
    const source = known.get(key) ?? (activeKeys.has(key) ? await api.getTask(binding.taskRef) : undefined);
    if (source?.completed) completions[key] = completionFor(source, completions[key], now);
    else if (source && completions[key] && !completions[key].reopened) {
      completions[key] = { ...completions[key], reopened: true };
    }
    if (!activeKeys.has(key) || tasks.has(key)) continue;
    const reason = !source ? "源任务已删除" : source.completed ? "源任务已完成" :
      source.status === "CANCELLED" ? "源任务已取消" : "源任务已退出计划筛选";
    exits.set(key, { missing: !source, reason, completion: source?.completed ? completions[key] : undefined });
  }
  return exits;
}

export async function reconcile({ api, state, plan, input, now, persist, manual, paused = false }) {
  const settings = plan.settings;
  const tasks = new Map(input.tasks.map(task => [task.key, task]));
  const bindings = Object.values(state.bindings).filter(binding => binding.day === plan.day);
  const exits = await exitedSources(api, bindings, state, tasks, input.universe ?? input.tasks, now);
  const future = [];
  const failures = [];
  for (const binding of bindings) {
    if (state.history[binding.uid]) continue;
    if (binding.last?.end <= now || (binding.last?.start <= now && !tasks.has(binding.taskKey))) {
      const exit = exits.get(binding.taskKey);
      const completion = exit?.completion;
      const reason = completion?.at <= binding.last.start ? "源任务在时段开始前已完成" :
        completion?.at < binding.last.end ? "源任务已提前完成" :
        binding.last.end <= now ? "时段已结束" : exit.reason;
      snapshot(binding, state, reason, now, exit?.missing, completion?.at < binding.last.end ? completion : undefined);
    } else if ((!binding.last || binding.last.start > now) && (!paused || exits.has(binding.taskKey))) {
      future.push(binding);
    }
  }
  await persist();
  if (state.suspended && !manual) {
    return { segments: [], unscheduled: [], failures: [state.suspended] };
  }

  const result = paused ? { segments: [], unscheduled: [] }
    : scheduleFor(input, settings, lockedSegments(state, plan.day, now), now);
  const used = new Set();
  function remember(binding, error) {
    binding.error = error.message || "日历更新失败";
    failures.push(binding.error);
  }
  async function retire(binding) {
    try {
      const actual = await api.getEvent(eventRef(binding), true);
      if (actual && actual.owner !== binding.uid) throw Error("待取消的事件归属不一致");
      if (actual?.start <= now && actual.status !== "CANCELLED") {
        throw Error("计划事件已开始，保留原事件");
      }
      if (actual && binding.last && !unchanged(actual, binding.last) &&
          actual.status !== "CANCELLED" && settings.external !== "restore") {
        throw Error("待取消的事件被其他客户端更改");
      }
      if (actual) {
        if (settings.surplus === "delete" && tasks.has(binding.taskKey)) {
          // Persist a verified snapshot before deletion, in case its response is lost.
          binding.last = actual;
          binding.deleting = true;
          await persist();
          await api.deleteEvent(eventRef(binding), actual);
        } else {
          const previous = cancelled(actual);
          binding.last = unchanged(previous, actual) ? actual
            : await api.writeEvent(previous, actual.revision);
        }
      }
      if (binding.last && (actual || binding.deleting)) {
        if (binding.deleting) binding.last = cancelled(binding.last);
        const exit = exits.get(binding.taskKey);
        const reason = exit?.completion ? "未开始，已取消（源任务已完成）" :
          exit ? "未开始，已取消（" + exit.reason + "）" : "未开始，已取消";
        snapshot(binding, state, reason, now, exit?.missing, exit?.completion);
      } else if (binding.last) {
        throw Error("待取消的事件已被外部删除");
      } else {
        delete state.bindings[binding.uid];
      }
      binding.error = "";
    } catch (error) {
      remember(binding, error);
    }
    await persist();
  }
  for (const binding of future.filter(value => exits.has(value.taskKey))) await retire(binding);
  if (!failures.length) {
    for (const segment of result.segments) {
      const binding = future.find(value => value.taskKey === segment.taskKey && value.ordinal === segment.ordinal)
        ?? createBinding(state, plan, tasks.get(segment.taskKey), segment);
      used.add(binding.uid);
      await persist();
      await api.setManaged(Object.values(state.bindings).map(value =>
        JSON.stringify([value.calendarId, value.uid, ""])));
      try {
        binding.notice = "";
        binding.last = await synchronize(api, binding, requestEvent(binding, segment, settings), settings);
        binding.error = "";
      } catch (error) {
        remember(binding, error);
      }
      await persist();
    }
    for (const binding of future.filter(value => !used.has(value.uid) && !exits.has(value.taskKey))) {
      await retire(binding);
    }
  }
  state.suspended = failures.length && settings.retry === "manual" ? failures.join("；") : "";
  await persist();
  return { ...result, failures };
}

export async function disarmFutureEvents({ api, state, now, persist, verify }) {
  const failures = new Set();
  for (const binding of Object.values(state.bindings)) {
    if (state.history[binding.uid] || binding.last?.start <= now) continue;
    if (!verify && binding.last && !(binding.last.alarmCount ?? alarmOffsets(binding.last).length)) continue;
    try {
      const ref = eventRef(binding);
      const actual = await api.getEvent(ref, true);
      if (actual && actual.start <= now) continue;
      if (actual && actual.owner !== binding.uid) throw Error("待撤销提醒的事件归属不一致");
      const confirmed = actual?.alarmCount ? await api.clearEventAlarms(ref, actual.revision) : actual;
      if (confirmed?.alarmCount) continue;
      if (binding.last) binding.last = { ...binding.last, alarms: [], alarmCount: 0 };
      else if (confirmed?.owner === binding.uid) binding.last = confirmed;
      binding.error = "";
      await persist();
    } catch (error) {
      binding.error = error.message || "撤销计划提醒失败";
      failures.add(binding.error);
    }
  }
  return [...failures];
}

export async function archiveElapsed({ api, state, now, persist }) {
  let changed = false;
  for (const binding of Object.values(state.bindings)) {
    if (state.history[binding.uid] || !binding.last || binding.last.end > now) continue;
    let source;
    try { source = await api.getTask(binding.taskRef); } catch { /* Keep the existing source identity. */ }
    const completion = source?.completedAt ? completionFor(source, undefined, now) : undefined;
    const early = completion?.at < binding.last.end;
    if (completion) {
      const completions = state.taskCompletions ??= {};
      if (!completions[binding.taskKey] || completions[binding.taskKey].at < completion.at) {
        completions[binding.taskKey] = completion;
      }
    }
    const reason = early ? (completion.at <= binding.last.start ? "源任务在时段开始前已完成" : "源任务已提前完成")
      : "时段已结束";
    snapshot(binding, state, reason, now, source === null, early ? completion : undefined);
    changed = true;
  }
  if (changed) await persist();
}
