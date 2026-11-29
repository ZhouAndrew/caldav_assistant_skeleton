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

function snapshot(binding, state, reason, currentTime, sourceMissing = false) {
  if (state.history[binding.uid]) return;
  const { title, start, end, status } = binding.last;
  state.history[binding.uid] = {
    archiveId: binding.uid, day: binding.day, taskKey: binding.taskKey, taskRef: binding.taskRef,
    ordinal: binding.ordinal, title, start, end, status, reason, sourceMissing, archivedAt: currentTime,
    ...eventRef(binding),
    logText: title + " | " + format(start) + " – " + format(end) + " | " + reason,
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
    binding.last.status === "CONFIRMED" && binding.last.start <= now).map(binding => ({
    ...binding.last, taskKey: binding.taskKey, ordinal: binding.ordinal,
  }));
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

async function exitedSources(api, bindings, state, tasks, universe) {
  const known = new Map(universe.map(task => [task.key, task]));
  const exits = new Map();
  for (const binding of bindings) {
    if (state.history[binding.uid] || tasks.has(binding.taskKey) || exits.has(binding.taskKey)) continue;
    const source = known.get(binding.taskKey) ?? await api.getTask(binding.taskRef);
    const reason = !source ? "源任务已删除" : source.completed ? "源任务已完成" :
      source.status === "CANCELLED" ? "源任务已取消" : "源任务已退出计划筛选";
    exits.set(binding.taskKey, { missing: !source, reason });
  }
  return exits;
}

export async function reconcile({ api, state, plan, input, now, persist, manual, paused = false }) {
  const settings = plan.settings;
  const tasks = new Map(input.tasks.map(task => [task.key, task]));
  const bindings = Object.values(state.bindings).filter(binding => binding.day === plan.day);
  const exits = await exitedSources(api, bindings, state, tasks, input.universe ?? input.tasks);
  const future = [];
  const failures = [];
  for (const binding of bindings) {
    if (state.history[binding.uid]) continue;
    if (binding.last?.end <= now || (binding.last?.start <= now && !tasks.has(binding.taskKey))) {
      const exit = exits.get(binding.taskKey);
      snapshot(binding, state, binding.last.end <= now ? "时段已结束" : exit.reason,
        now, exit?.missing);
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
  for (const binding of future.filter(value => !used.has(value.uid))) {
    try {
      const actual = await api.getEvent(eventRef(binding), true);
      if (actual && actual.owner !== binding.uid) throw Error("待取消的事件归属不一致");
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
        snapshot(binding, state, exit ? "未开始，已取消（" + exit.reason + "）" : "未开始，已取消",
          now, exit?.missing);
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
    let missing = false;
    try { missing = !(await api.getTask(binding.taskRef)); } catch { /* Keep the existing source identity. */ }
    snapshot(binding, state, "时段已结束", now, missing);
    changed = true;
  }
  if (changed) await persist();
}
