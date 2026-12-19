import { sameRevision } from "./event-revision.mjs";
import { freeIntervals } from "../generated/planner.js";
import { belongsToPlan, busyEvents, confirmedBinding, protectedKeys, sameAlarms } from "./reconcile.mjs";

const identity = event => ({ calendarId: event.calendarId, id: event.id });
const fields = ["id", "calendarId", "owner", "title", "start", "end", "status"];
const matches = (actual, expected) => actual && fields.every(field => actual[field] === expected[field]) &&
  sameAlarms(actual, expected);

export function continueChanges(state, plan, input, decision, seconds, start, now) {
  const taskByKey = new Map(input.tasks.map(task => [task.key, task]));
  const movable = Object.values(state.bindings).filter(binding =>
    confirmedBinding(binding) && belongsToPlan(binding, plan) && !state.history[binding.uid] &&
    binding.last?.status === "CONFIRMED" && binding.last.end > start && taskByKey.has(binding.taskKey))
    .sort((a, b) => a.last.start - b.last.start || a.uid.localeCompare(b.uid));
  const movingIds = new Set(movable.map(binding => binding.uid));
  const blocked = [...busyEvents(input, { ...plan.settings, avoidBusy: true }), ...(input.legacySlots ?? []),
    ...(input.protectedSlots ?? []).filter(slot => !movingIds.has(slot.id))];
  const free = freeIntervals(input.windows, blocked, start, false);
  if (free[0]?.start !== start || free[0].end < start + seconds) {
    throw Error("这段继续时间与可用时段或其他日历事件冲突。请缩短剩余时间，或重新排队。");
  }

  const ordinals = new Map();
  for (const binding of Object.values(state.bindings)) {
    ordinals.set(binding.taskKey, Math.max(ordinals.get(binding.taskKey) ?? 0, binding.ordinal ?? 0));
  }
  function create(taskKey, title, from, to) {
    const ordinal = (ordinals.get(taskKey) ?? 0) + 1;
    ordinals.set(taskKey, ordinal);
    return { action: "create", taskKey, ordinal, after: {
      calendarId: plan.settings.target, title, start: from, end: to, status: "CONFIRMED",
      alarms: plan.settings.reminders === "first" && ordinal > 1 ? [] : plan.settings.leads,
    } };
  }

  const continuation = create(decision.key, decision.title, start, start + seconds);
  const changes = [continuation];
  let cursor = continuation.after.end;
  for (const binding of movable) {
    const before = binding.last;
    const task = taskByKey.get(binding.taskKey);
    const duration = before.end - Math.max(start, before.start);
    const earliest = Math.max(cursor, before.start, task.scheduleStart ?? 0);
    const opening = free.find(slot => Math.max(earliest, slot.start) + duration <= slot.end);
    if (!opening) throw Error("可用时段放不下顺延后的任务。请缩短剩余时间，或重新排队。");
    const from = Math.max(earliest, opening.start);
    const to = from + duration;
    if (before.start < start) {
      changes.push({ action: "shorten", before, after: { ...before, end: start } });
      changes.push(create(binding.taskKey, before.title, from, to));
    } else if (from !== before.start) {
      if (before.start <= now) throw Error("任务已开始，请重新预览");
      changes.push({ action: "update", before, after: { ...before, start: from, end: to } });
    }
    cursor = to;
  }
  return changes;
}

export async function startContinuationShift({ api, state, plan, input, decisionId, changes, timeZone, persist, recordDiary }) {
  if (state.continuationShift) throw Error("已有顺延正在同步，请先重试日历更新");
  const tasks = new Map(input.tasks.map(task => [task.key, task]));
  const ordered = [
    ...changes.filter(change => change.action === "update").reverse(),
    ...changes.filter(change => change.action === "shorten"),
    ...changes.slice(1).filter(change => change.action === "create"),
    changes[0],
  ];
  const writes = ordered.map(change => {
    if (change.action !== "create") return { ...change, day: input.dayOf(change.after.start) };
    const task = tasks.get(change.taskKey);
    const uid = crypto.randomUUID();
    const after = { ...change.after, id: uid, owner: uid };
    return { ...change, after, binding: {
      uid, planId: plan.id, calendarId: after.calendarId, confirmed: true, fixedExtension: true,
      taskKey: task.key, ordinal: change.ordinal, day: input.dayOf(after.start),
      taskRef: { calendarId: task.calendarId, id: task.id, recurrence: task.recurrence,
        recurrenceTimezone: task.recurrenceTimezone },
    } };
  });
  state.continuationShift = { decisionId, writes, next: 0, timeZone, continuation: changes[0].after };
  try {
    await persist();
  } catch (error) {
    delete state.continuationShift;
    throw error;
  }
  await finishContinuationShift({ api, state, persist, recordDiary });
}

export async function finishContinuationShift({ api, state, persist, recordDiary }) {
  const job = state.continuationShift;
  if (!job) return;
  for (; job.next < job.writes.length;) {
    const { action, before, after, binding, day } = job.writes[job.next];
    const ref = identity(after);
    const actual = await api.getEvent(ref, true);
    let saved = actual;
    if (!matches(actual, after)) {
      const now = Math.floor(Date.now() / 1000);
      if ((before && (!actual || !sameRevision(actual.revision, before.revision))) || (!before && actual)) {
        throw Error("顺延中有日历事件被修改，请核对已同步的时段");
      }
      const expired = job.continuation.start <= now || (action === "update" && before.start <= now);
      if (expired && job.next === 0) {
        // The authoritative read matched the original state, so this shift never started.
        delete state.continuationShift;
        try {
          await persist();
        } catch (error) {
          state.continuationShift = job;
          throw error;
        }
        throw Error("顺延的切换时间已过，未写入日历，请重新预览");
      }
      saved = action === "shorten" ? await api.closePlanSlot(ref, actual, after.end, true) :
        await api.writeEvent(after, actual?.revision ?? null, expired);
      if (!matches(saved, after)) throw Error("顺延写入后回读不一致");
    }
    const current = binding ?? state.bindings[after.id];
    state.bindings[after.id] = { ...current, day: day ?? current.day, last: saved };
    job.next++;
    await persist();
    await api.setManaged(protectedKeys(state));
  }
  state.slotDecisions[job.decisionId] = { action: "extend" };
  recordDiary(job);
  delete state.continuationShift;
  await persist();
}
