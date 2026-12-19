import { isShelved, metrics } from "./execution.mjs";
import { sameRevision } from "./event-revision.mjs";
import { freeIntervals, makeSchedule } from "../generated/planner.js";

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

export function busyEvents(input, settings) {
  const exemptCalendars = new Set(settings.busyExemptCalendarIds);
  return input.events.filter(event => event.status !== "CANCELLED" &&
    (event.owner || input.linkedEventKeys?.has(event.key) ||
      (settings.avoidBusy && event.busy && !exemptCalendars.has(event.calendarId))));
}

export function reservedFor(input, plan, locked) {
  const otherPlans = (input.protectedSlots ?? []).filter(slot => !belongsToPlan(slot, plan));
  return [...locked, ...(input.legacySlots ?? []), ...otherPlans];
}

export function scheduleFor(input, settings, locked, now, plan) {
  const excluded = input.awaitingDecision ?? new Set();
  const busy = busyEvents(input, settings);
  const reserved = reservedFor(input, plan, locked);
  const result = makeSchedule(input.tasks.filter(task => !excluded.has(task.key)), input.windows, busy, reserved,
    { ...settings, now });
  if (!result.unscheduled.some(entry => entry.seconds !== null)) return result;
  const openings = freeIntervals(input.windows, [...busy, ...reserved, ...result.segments], now, settings.startNext);
  const futureWindows = input.windows.filter(window => window.end > now);
  const allowedWindows = futureWindows.filter(window => !settings.startNext || window.start >= now);
  for (const entry of result.unscheduled) {
    if (entry.seconds === null) continue;
    const earliest = Math.max(now, entry.task.scheduleStart ?? now);
    const available = openings.filter(slot => slot.end > earliest)
      .map(slot => ({ ...slot, start: Math.max(slot.start, earliest) }));
    const longest = available.reduce((best, slot) =>
      !best || slot.end - slot.start > best.end - best.start ? slot : best, null);
    const total = available.reduce((sum, slot) => sum + slot.end - slot.start, 0);
    const reason = input.sourceUnavailable ? "unavailable" : !input.windows.length ? "noWindows" :
      !futureWindows.length ? "elapsed" : !allowedWindows.length ? "skipped" :
      !allowedWindows.some(window => window.end > earliest) ? "taskStart" :
      !longest ? "occupied" : settings.policy !== "split" && longest.end - longest.start < entry.seconds ? "continuous" :
      total < entry.seconds ? "insufficient" : settings.policy === "split" ? "splitRules" : "order";
    entry.diagnostic = { reason, now, earliest, longest, total, minimum: settings.minimum };
  }
  return result;
}

export function decisionsDue(state, plan, input, now) {
  if (!plan?.confirmed) return [];
  const tasks = new Map((input.decisionTasks ?? input.tasks)
    .filter(task => !task.completed && task.status !== "COMPLETED" && task.status !== "CANCELLED")
    .map(task => [task.key, { ...task, scheduleStart: task.scheduleStart ?? task.start ?? (state.postponedUntil?.[task.key] === task.due ? task.due : null) }]));
  for (const task of input.tasks) tasks.set(task.key, task);
  const latest = new Map();
  const remaining = new Map();
  for (const binding of Object.values(state.bindings)) {
    if (!confirmedBinding(binding) || (!belongsToPlan(binding, plan) && !binding.awaitingDecision) ||
        binding.last?.status !== "CONFIRMED" || !tasks.has(binding.taskKey)) continue;
    const archive = state.history[binding.uid];
    if (!archive && binding.last.end > now) {
      const seconds = binding.last.end - Math.max(now, binding.last.start);
      remaining.set(binding.taskKey, (remaining.get(binding.taskKey) ?? 0) + seconds);
      continue;
    }
    if (archive?.reason !== "时段已结束" || binding.last.end > now) continue;
    const prior = latest.get(binding.taskKey);
    if (!prior || prior.last.end < binding.last.end) latest.set(binding.taskKey, binding);
  }
  for (const slot of input.legacySlots ?? []) {
    if (slot.end > now) remaining.set(slot.taskKey, (remaining.get(slot.taskKey) ?? 0) +
      slot.end - Math.max(now, slot.start));
  }
  return [...latest.values()].filter(binding => !state.slotDecisions?.[binding.uid] &&
    (tasks.get(binding.taskKey).scheduleStart ?? 0) <= now)
    .map(binding => ({ id: binding.uid, key: binding.taskKey, title: tasks.get(binding.taskKey).title,
      readOnly: tasks.get(binding.taskKey).readOnly, end: binding.last.end,
      remainingBooked: remaining.get(binding.taskKey) ?? 0 }))
    .sort((a, b) => a.end - b.end);
}

export function queuedTasks(state, plan, input) {
  if (!plan?.confirmed) return [];
  return input.tasks.flatMap(task => {
    const request = task.continuation;
    if (!request) return [];
    const anchor = request.anchor ?? Object.values(state.bindings).find(binding =>
      binding.taskKey === task.key && binding.last?.end === request.after &&
      state.slotDecisions[binding.uid]?.action === "requeue")?.uid;
    if (!anchor) return [];
    const used = Object.values(state.bindings).filter(binding => confirmedBinding(binding) &&
      binding.taskKey === task.key && binding.last?.status === "CONFIRMED" && binding.last.start >= request.after)
      .reduce((seconds, binding) => seconds + binding.last.end - binding.last.start, 0);
    return used < request.seconds ? [{ id: anchor, key: task.key, title: task.title,
      seconds: request.seconds - used, bookedSeconds: used, readOnly: task.readOnly }] : [];
  });
}

export function availabilityWindows(markers, dayStart, dayEnd) {
  const intervals = markers.filter(event => Number.isSafeInteger(event.start) && Number.isSafeInteger(event.end))
    .map(event => ({ start: Math.max(dayStart, event.start), end: Math.min(dayEnd, event.end) }))
    .filter(window => window.start < window.end)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const windows = [];
  for (const interval of intervals) {
    const previous = windows.at(-1);
    if (previous && interval.start < previous.end) previous.end = Math.max(previous.end, interval.end);
    else windows.push(interval);
  }
  return windows;
}

const segmentAlarms = (segment, settings) => segment.alarms ??
  (settings.reminders === "first" && segment.ordinal > 1 ? [] : settings.leads);

function requestEvent(binding, segment, settings) {
  return {
    ...eventRef(binding), owner: binding.uid, title: segment.title, start: segment.start, end: segment.end,
    alarms: segmentAlarms(segment, settings),
    status: "CONFIRMED",
  };
}

function cancelled(event) {
  return { ...event, alarms: [], alarmCount: 0, busy: false, status: "CANCELLED" };
}

function completionFor(source, previous, now) {
  if (!source?.completed) return undefined;
  if (Number.isSafeInteger(source.completedAt) && source.completedAt > 0 && source.completedAt <= now) {
    return { at: source.completedAt, origin: "task" };
  }
  return previous && !previous.reopened ? previous : { at: now, origin: "observed" };
}

function snapshot(binding, state, reason, currentTime, sourceMissing = false, completion, planned = binding.last) {
  if (state.history[binding.uid]) return;
  const { title, start, end, status } = planned;
  state.history[binding.uid] = {
    archiveId: binding.uid, day: binding.day, taskKey: binding.taskKey, taskRef: binding.taskRef,
    ordinal: binding.ordinal, title, start, end, status, reason, sourceMissing, archivedAt: currentTime,
    ...eventRef(binding),
    ...(state.workRecords?.[binding.uid] ? metrics(state, binding.uid) : {}),
    ...(completion ? { completedAt: completion.at, completionOrigin: completion.origin } : {}),
    logText: title + " | " + format(start) + " – " + format(end) + " | " + reason +
      (completion ? " | " + (completion.origin === "task" ? "实际完成 " : "检测到完成 ") + format(completion.at) : ""),
  };
}

function createBinding(state, plan, task, segment) {
  const binding = {
    uid: crypto.randomUUID(), day: segment.day || plan.day, planId: plan.id, calendarId: plan.settings.target,
    taskKey: task.key, taskRef: { calendarId: task.calendarId, id: task.id, recurrence: task.recurrence,
      recurrenceTimezone: task.recurrenceTimezone },
    ordinal: segment.ordinal, last: null, confirmed: true,
  };
  state.bindings[binding.uid] = binding;
  return binding;
}

export const belongsToPlan = (binding, plan) => binding.planId ? binding.planId === plan.id : binding.day === plan.day;
export const confirmedBinding = binding => binding?.confirmed === true && !binding.released && !binding.duplicateRemoved;
export const protectedBinding = binding => confirmedBinding(binding) && binding.last && !binding.removedFromCalendar &&
  !(binding.cancellationApplied && binding.last.status === "CANCELLED");
export const protectedKeys = state => Object.values(state.bindings).filter(protectedBinding)
  .map(binding => JSON.stringify([binding.calendarId, binding.uid, ""]));

export function lockedSegments(state, plan, now) {
  return Object.values(state.bindings).filter(binding => confirmedBinding(binding) && belongsToPlan(binding, plan) && binding.last &&
    binding.last.status === "CONFIRMED" && (binding.last.start <= now || binding.fixedExtension)).map(binding => {
    const archive = state.history[binding.uid];
    const completion = state.taskCompletions?.[binding.taskKey];
    const { start, end } = binding.last;
    return { ...binding.last, taskKey: binding.taskKey, ordinal: binding.ordinal,
      end: Math.max(start, Math.min(end, archive?.completedAt ?? end, archive?.releasedAt ?? end)),
      countsTowardEstimate: !(archive && completion && start <= completion.at) };
  }).filter(segment => segment.start < segment.end);
}

export async function releaseCancelledTasks({ api, state, now, persist }) {
  const tasks = new Map();
  const failures = new Set();
  let locksChanged = false;
  for (const binding of Object.values(state.bindings)) {
    const previous = binding.last;
    if (!previous || binding.released || binding.cancellationApplied) continue;
    const archive = state.history[binding.uid];
    const archivedCancellation = ["源任务已取消", "未开始，已取消（源任务已取消）"].includes(archive?.reason);
    if (!archivedCancellation && binding.cancelledAt === undefined && (archive || previous.end <= now)) continue;
    try {
      let cutoff = binding.cancelledAt ?? (archivedCancellation ? archive.archivedAt : undefined);
      if (cutoff === undefined) {
        if (!tasks.has(binding.taskKey)) tasks.set(binding.taskKey, api.getTask(binding.taskRef).catch(() => undefined));
        const source = await tasks.get(binding.taskKey);
        if (source?.status !== "CANCELLED") continue;
        cutoff = now;
      }
      const ref = eventRef(binding);
      const actual = await api.getEvent(ref, true);
      const shortened = actual && cutoff > previous.start && actual.start === previous.start &&
        actual.end === cutoff && actual.title === previous.title && actual.status === previous.status &&
        !(actual.alarmCount ?? alarmOffsets(actual).length);
      if (actual && (actual.owner !== binding.uid || (!shortened &&
          (!unchanged(actual, previous) || (!confirmedBinding(binding) && actual.revision !== previous.revision))))) {
        if (!confirmedBinding(binding)) continue;
        throw Error("日历事件已在其他客户端修改，请核对后再释放时段");
      }
      const unused = cutoff <= previous.start || previous.status === "CANCELLED";
      if (actual && !shortened && (unused || actual.end > cutoff)) {
        binding.cancelledAt = cutoff;
        await persist();
        const saved = await api.closePlanSlot(ref, actual, unused ? actual.start : cutoff);
        binding.last = saved ?? cancelled(previous);
      } else {
        binding.last = actual ?? (unused ? cancelled(previous) : { ...previous, end: Math.min(previous.end, cutoff) });
      }
      // Keep the originally planned end in the archive, separately from the released calendar time.
      if (confirmedBinding(binding) && !archive) {
        snapshot(binding, state, unused ? "未开始，已取消（源任务已取消）" : "源任务已取消", now,
          false, undefined, unused ? cancelled(previous) : previous);
      }
      if (state.history[binding.uid]) state.history[binding.uid].releasedAt = cutoff;
      binding.cancellationApplied = true;
      delete binding.cancelledAt;
      binding.error = "";
      await persist();
      locksChanged ||= unused && confirmedBinding(binding);
    } catch (error) {
      failures.add("取消任务后释放时段失败：" + error.message);
    }
  }
  if (locksChanged) await api.setManaged(protectedKeys(state));
  return [...failures];
}

const overlaps = (a, b) => a.start < b.end && b.start < a.end;

export async function removeDuplicateSlots({ api, state, now, persist }) {
  const groups = new Map();
  for (const binding of Object.values(state.bindings)) {
    if (binding.released || binding.duplicateRemoved || state.history[binding.uid] ||
        binding.last?.status !== "CONFIRMED" || binding.last.end <= now || !binding.taskKey) continue;
    if (!groups.has(binding.taskKey)) groups.set(binding.taskKey, []);
    groups.get(binding.taskKey).push(binding);
  }
  const failures = new Set();
  let changed = false;
  for (const group of groups.values()) {
    group.sort((a, b) => a.last.start - b.last.start);
    if (!group.some((binding, index) => binding.duplicateOf ||
        (index > 0 && overlaps(group[index - 1].last, binding.last)))) continue;
    const priority = binding => binding.confirmed && state.plan?.id === binding.planId ? 2 : Number(Boolean(binding.confirmed));
    const keep = [];
    for (const binding of group.sort((a, b) => priority(b) - priority(a) || a.last.start - b.last.start ||
        a.ordinal - b.ordinal || a.uid.localeCompare(b.uid))) {
      try {
        const ref = eventRef(binding);
        const actual = await api.getEvent(ref, true);
        if (!actual) {
          if (!binding.duplicateOf) continue;
        } else {
          if (actual.owner !== binding.uid || !sameRevision(actual.revision, binding.last.revision) ||
              !unchanged(actual, binding.last)) continue;
          const original = keep.find(item => overlaps(item, actual));
          if (!original) {
            keep.push(actual);
            continue;
          }
          binding.duplicateOf = original.id;
          await persist();
          await api.closePlanSlot(ref, actual, actual.start);
        }
        binding.last = cancelled(binding.last);
        binding.duplicateRemoved = true;
        binding.error = "";
        await persist();
        changed = true;
      } catch (error) {
        failures.add("去除重叠的重复排程失败：" + error.message);
      }
    }
  }
  if (changed) await api.setManaged(protectedKeys(state));
  return [...failures];
}

function futurePlanBindings(state, plan, now) {
  return Object.values(state.bindings).filter(binding => confirmedBinding(binding) && belongsToPlan(binding, plan) &&
    binding.last?.status === "CONFIRMED" && binding.last.start > now && !binding.fixedExtension && !state.history[binding.uid]);
}

function savedSegment(binding) {
  const { title, start, end } = binding.last;
  return { taskKey: binding.taskKey, ordinal: binding.ordinal, title, start, end, alarms: alarmOffsets(binding.last) };
}

export function futurePlanSlots(state, plan, now) {
  return futurePlanBindings(state, plan, now).map(savedSegment);
}

export function reviewChanges(state, plan, input, result, now) {
  const future = futurePlanBindings(state, plan, now);
  const changes = result.segments.flatMap(segment => {
    const binding = future.find(value => value.taskKey === segment.taskKey && value.ordinal === segment.ordinal);
    const after = { ...segment, alarms: segmentAlarms(segment, plan.settings), status: "CONFIRMED" };
    if (!binding) return [{ action: "create", after }];
    future.splice(future.indexOf(binding), 1);
    return unchanged(binding.last, after) ? [] : [{ action: "update", before: binding.last, after }];
  });
  for (const binding of future) {
    const remove = plan.settings.surplus === "delete" && input.tasks.some(task => task.key === binding.taskKey);
    changes.push({ action: remove ? "remove" : "cancel", before: binding.last });
  }
  return changes;
}

async function synchronize(api, binding, desired, settings, reviewed) {
  const ref = eventRef(binding);
  const actual = await api.getEvent(ref, true);
  if (actual && actual.owner && actual.owner !== binding.uid) throw Error("事件 UID 已被其他记录占用");
  if (reviewed && binding.last && !sameRevision(actual?.revision, binding.last.revision)) {
    throw Error("已预览的事件发生并发修改，请重新核对");
  }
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
    const reason = isShelved(state, key) ? "任务已搁置" : !source ? "源任务已删除" : source.completed ? "源任务已完成" :
      source.status === "CANCELLED" ? "源任务已取消" : "源任务已退出计划筛选";
    exits.set(key, { missing: !source, reason, completion: source?.completed ? completions[key] : undefined });
  }
  return exits;
}

export async function reconcile({ api, state, plan, input, now, persist, manual, paused = false, reviewed }) {
  const settings = plan.settings;
  const tasks = new Map(input.tasks.map(task => [task.key, task]));
  const bindings = Object.values(state.bindings).filter(binding => confirmedBinding(binding) && belongsToPlan(binding, plan) &&
    (binding.last || reviewed));
  const exits = await exitedSources(api, bindings, state, tasks, input.universe ?? input.tasks, now);
  const future = [];
  const failures = [];
  let locksChanged = false;
  for (const binding of bindings) {
    const slot = binding.last;
    const task = tasks.get(binding.taskKey);
    const postpone = slot && task?.scheduleStart > Math.max(slot.start, now);
    const exit = exits.get(binding.taskKey);
    const archive = state.history[binding.uid];
    const recoverRelease = archive && archive.releasedAt === undefined &&
      ["源任务已提前完成", "源任务在时段开始前已完成", "源任务已退出计划筛选", "源任务已删除", "任务已推迟"]
        .includes(archive.reason);
    if (slot?.status === "CONFIRMED" && slot.start <= now && (binding.closing ||
        (slot.end > now && (recoverRelease || (!archive && (exit || postpone)))))) {
      try {
        const completion = exit?.completion;
        const closure = binding.closing ?? {
          at: exit?.reason === "任务已搁置" && !state.workRecords?.[binding.uid] ? slot.start :
            Math.max(slot.start, Math.min(completion?.at ?? archive?.completedAt ?? archive?.archivedAt ?? now, now)),
          reason: archive?.reason ?? (postpone ? "任务已推迟" : completion ? "源任务已提前完成" : exit.reason),
          completion, missing: exit?.missing,
        };
        const actual = await api.getEvent(eventRef(binding), true);
        const alreadyClosed = actual && actual.start === slot.start && actual.end === closure.at &&
          actual.title === slot.title && actual.status === slot.status && !actual.alarmCount;
        if (actual && (actual.owner !== binding.uid || (!alreadyClosed && !sameRevision(actual.revision, slot.revision)))) {
          throw Error("提前结束前发现日历事件已被外部修改");
        }
        binding.closing = closure;
        await persist();
        const saved = actual && (alreadyClosed ? actual : await api.closePlanSlot(eventRef(binding), actual, closure.at));
        snapshot(binding, state, closure.reason, now, closure.missing, closure.completion, slot);
        state.history[binding.uid].releasedAt = closure.at;
        binding.last = saved ?? cancelled(slot);
        if (!saved) binding.removedFromCalendar = true;
        locksChanged ||= !saved;
        delete binding.closing;
        binding.error = "";
      } catch (error) {
        binding.error = error.message;
        failures.push(binding.error);
      }
      continue;
    }
    if (archive) continue;
    if (binding.last?.end <= now || (binding.last?.start <= now && !tasks.has(binding.taskKey))) {
      const exit = exits.get(binding.taskKey);
      const completion = exit?.completion;
      const reason = completion?.at <= binding.last.start ? "源任务在时段开始前已完成" :
        completion?.at < binding.last.end ? "源任务已提前完成" :
        binding.last.end <= now ? "时段已结束" : exit.reason;
      snapshot(binding, state, reason, now, exit?.missing, completion?.at < binding.last.end ? completion : undefined);
    } else if ((!binding.last || binding.last.start > now) && (!paused || exit || binding.deleting) &&
        (!binding.fixedExtension || exit || postpone)) {
      future.push(binding);
    }
  }
  await persist();
  if (locksChanged) await api.setManaged(protectedKeys(state));
  if (failures.length) return { segments: [], unscheduled: [], failures };
  if (state.suspended && !manual) {
    return { segments: [], unscheduled: [], failures: [state.suspended] };
  }

  const used = new Set();
  let applied = 0;
  function remember(binding, error) {
    binding.error = error.message || "日历更新失败";
    failures.push(binding.error);
  }
  async function retire(binding) {
    try {
      const actual = await api.getEvent(eventRef(binding), true);
      if (actual && actual.owner !== binding.uid) throw Error("待取消的事件归属不一致");
      if ((reviewed || binding.deleting) && !sameRevision(actual?.revision, binding.last?.revision) &&
          !(!actual && binding.deleting)) {
        throw Error("待取消的事件发生并发修改，请重新核对");
      }
      if (actual?.start <= now && actual.status !== "CANCELLED") {
        throw Error("计划事件已开始，保留原事件");
      }
      if (actual && binding.last && !unchanged(actual, binding.last) &&
          actual.status !== "CANCELLED" && settings.external !== "restore") {
        throw Error("待取消的事件被其他客户端更改");
      }
      const exit = exits.get(binding.taskKey);
      const previousReason = actual?.status === "CANCELLED"
        ? actual.note?.split(/\r?\n/).find(line => line.startsWith("取消原因："))?.slice("取消原因：".length)
          || "事件已取消，原原因未记录"
        : "";
      const reason = previousReason || (exit
        ? "未开始，已取消（" + exit.reason + "）"
        : "未开始，已取消（本次重排不再使用原时段）");
      if (actual) {
        if (binding.deleting || (settings.surplus === "delete" && tasks.has(binding.taskKey))) {
          // Persist a verified snapshot before deletion, in case its response is lost.
          binding.last = actual;
          binding.deleting = true;
          await persist();
          await api.deleteEvent(eventRef(binding), actual);
        } else {
          const desired = { ...cancelled(actual), cancellationReason: reason };
          if (actual.status === "CANCELLED" && !actual.note?.includes("取消原因：")) delete desired.cancellationReason;
          binding.last = unchanged(desired, actual) ? actual
            : await api.writeEvent(desired, actual.revision);
          delete binding.deleting;
        }
      }
      if (binding.last && (actual || binding.deleting)) {
        if (binding.deleting) {
          binding.last = cancelled(binding.last);
          binding.removedFromCalendar = true;
          delete binding.deleting;
        }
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
    if (binding.removedFromCalendar) await api.setManaged(protectedKeys(state));
  }
  // A lost response after our own delete must be completed from its persisted
  // journal before a missing slot could be treated as an external deletion.
  for (const binding of future.filter(value => value.deleting)) {
    await retire(binding);
    if (binding.removedFromCalendar) future.splice(future.indexOf(binding), 1);
  }
  const result = reviewed ?? {
    segments: paused ? [] : future.filter(binding => binding.last?.status === "CONFIRMED").map(savedSegment),
    unscheduled: [],
  };
  if (!failures.length) {
    for (const binding of future.filter(value => value.last && exits.has(value.taskKey))) await retire(binding);
  }
  if (!failures.length) {
    const pending = result.segments.map(segment => ({
      segment, previous: future.find(value => value.taskKey === segment.taskKey && value.ordinal === segment.ordinal),
    })).filter(entry => reviewed || entry.previous);
    const retained = new Set(pending.map(entry => entry.previous?.uid));
    const blocks = (binding, entry) => binding !== entry.previous && binding.taskKey === entry.segment.taskKey &&
      !state.history[binding.uid] && binding.last?.status === "CONFIRMED" && overlaps(binding.last, entry.segment);
    while (pending.length && !failures.length) {
      const next = pending.findIndex(entry => !future.some(binding => blocks(binding, entry)));
      if (next < 0) {
        const surplus = future.find(binding => !retained.has(binding.uid) && pending.some(entry => blocks(binding, entry)));
        if (surplus) await retire(surplus);
        else failures.push("同一任务仍有重叠时段，请核对原日历事件后重试");
        continue;
      }
      const [{ segment, previous }] = pending.splice(next, 1);
      const binding = previous ?? createBinding(state, plan, tasks.get(segment.taskKey),
        { ...segment, day: input.dayOf?.(segment.start) });
      used.add(binding.uid);
      const desired = requestEvent(binding, segment, settings);
      if (reviewed && binding.last && unchanged(binding.last, desired)) continue;
      await persist();
      try {
        binding.notice = "";
        binding.last = await synchronize(api, binding, desired, settings, reviewed);
        binding.day = input.dayOf?.(binding.last.start) || binding.day;
        binding.planId = plan.id;
        binding.error = "";
        applied++;
      } catch (error) {
        remember(binding, error);
      }
      await persist();
      await api.setManaged(protectedKeys(state));
    }
    if (!failures.length) {
      for (const binding of future.filter(value => value.last && !used.has(value.uid) && !exits.has(value.taskKey))) {
        await retire(binding);
      }
    }
  }
  state.suspended = failures.length && settings.retry === "manual" ? failures.join("；") : "";
  await persist();
  return { ...result, applied, failures };
}

export async function disarmFutureEvents({ api, state, now, persist, verify }) {
  const failures = new Set();
  for (const binding of Object.values(state.bindings)) {
    if (!confirmedBinding(binding) || !binding.last || state.history[binding.uid] || binding.last.start <= now) continue;
    if (!verify && binding.last && !(binding.last.alarmCount ?? alarmOffsets(binding.last).length)) continue;
    try {
      const ref = eventRef(binding);
      const actual = await api.getEvent(ref, true);
      if (actual && actual.start <= now) continue;
      if (!actual || actual.owner !== binding.uid) throw Error("找不到待暂停提醒的计划事件");
      if (actual.alarmCount && !binding.pausedAlarms) {
        binding.pausedAlarms = alarmOffsets(actual);
        await persist();
      }
      const confirmed = actual?.alarmCount ? await api.clearEventAlarms(ref, actual.revision) : actual;
      if (confirmed?.alarmCount) continue;
      if (confirmed?.owner === binding.uid) binding.last = confirmed;
      binding.error = "";
      await persist();
    } catch (error) {
      binding.error = error.message || "撤销计划提醒失败";
      failures.add(binding.error);
    }
  }
  return [...failures];
}

export async function restorePausedAlarms({ api, state, plan, input, now, persist }) {
  const eligible = new Map(input.tasks.map(task => [task.key, task]));
  const failures = [];
  for (const binding of Object.values(state.bindings)) {
    if (!binding.pausedAlarms?.length || !confirmedBinding(binding) || !belongsToPlan(binding, plan) ||
        state.history[binding.uid] || binding.last?.status !== "CONFIRMED" || binding.last.start <= now) continue;
    const task = eligible.get(binding.taskKey);
    if (!task || (task.scheduleStart ?? 0) > binding.last.start) continue;
    try {
      const actual = await api.getEvent(eventRef(binding), true);
      if (!actual || actual.owner !== binding.uid || !fields.every(field => actual[field] === binding.last[field])) {
        throw Error("恢复提醒前发现日历事件已变化");
      }
      const desired = { ...actual, alarms: binding.pausedAlarms };
      if (actual.alarmCount && !sameAlarms(actual, desired)) throw Error("提醒已由其他客户端修改");
      binding.last = sameAlarms(actual, desired) ? actual : await api.writeEvent(desired, actual.revision);
      delete binding.pausedAlarms;
      binding.error = "";
      await persist();
    } catch (error) {
      binding.error = error.message;
      failures.push(error.message);
    }
  }
  return failures;
}

export async function archiveElapsed({ api, state, now, persist, skip = new Set() }) {
  let changed = false;
  for (const binding of Object.values(state.bindings)) {
    if (skip.has(binding.uid) || !confirmedBinding(binding) || state.history[binding.uid] || binding.closing || !binding.last ||
        binding.last.status !== "CONFIRMED" || binding.last.end > now) continue;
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

export function extensionCapacity(input, plan, now) {
  const start = now + 5;
  const window = input.windows.find(item => item.start <= start && start < item.end);
  if (!window) return 0;
  let end = window.end;
  for (const slot of [...busyEvents(input, { ...plan.settings, avoidBusy: true }), ...(input.protectedSlots ?? [])]) {
    if (slot.end > start) end = Math.max(start, Math.min(end, slot.start));
  }
  return end - start;
}

export async function writeUserSlots({ api, state, plan, input, anchor, segments, persist }) {
  const permitted = new Set();
  for (const segment of segments) {
    const task = input.tasks.find(item => item.key === segment.taskKey);
    const binding = createBinding(state, plan, task, { day: input.dayOf(segment.start), ordinal: segment.ordinal });
    binding.fixedExtension = true;
    binding.extension = requestEvent(binding, segment, plan.settings);
    binding.extensionAnchor = anchor;
    permitted.add(binding.uid);
  }
  await persist();
  await finishExtensions({ api, state, persist, permitted });
  return [...permitted].filter(uid => state.bindings[uid]?.last).length;
}

export async function finishExtensions({ api, state, persist, permitted = new Set() }) {
  for (const binding of Object.values(state.bindings)) {
    if (!binding.extension) continue;
    const actual = await api.getEvent(eventRef(binding), true);
    if (actual && (actual.owner !== binding.uid || !unchanged(actual, binding.extension))) {
      throw Error("延时事件与已确认的安排不一致");
    }
    if (!actual && (!permitted.has(binding.uid) || binding.extension.start <= Math.floor(Date.now() / 1000))) {
      const anchor = binding.extensionAnchor;
      if (anchor && state.slotDecisions[anchor]?.action === "extend") delete state.slotDecisions[anchor];
      delete state.bindings[binding.uid];
      await persist();
      continue;
    }
    binding.last = actual ?? await api.writeEvent(binding.extension, null);
    delete binding.extension;
    delete binding.extensionAnchor;
    await persist();
    await api.setManaged(protectedKeys(state));
  }
}
