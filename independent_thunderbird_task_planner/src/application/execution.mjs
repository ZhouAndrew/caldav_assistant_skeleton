// Execution is local planner metadata. Never infer a start from a calendar time
// or from a native VTODO status. All times are integer UTC epoch seconds.
export const refFor = task => ({ calendarId: task.calendarId, id: task.id,
  recurrence: task.recurrence, recurrenceTimezone: task.recurrenceTimezone });
export const terminal = task => !task || task.completed || ["COMPLETED", "CANCELLED"].includes(task.status);
export function lifecycle(task) {
  if (!task) return "missing";
  if (terminal(task)) return task.status === "CANCELLED" ? "cancelled" : "completed";
  return task.status === "IN-PROCESS" || task.percent > 0 ? "active" : (task.status || "NEEDS-ACTION");
}
export function initExecution(state) {
  state.shelved ??= {};
  state.workRecords ??= {};
  state.startDismissed ??= {};
  state.currentWorkId ??= null;

}
export const isShelved = (state, key) => Object.hasOwn(state.shelved ?? {}, key);
export function setShelved(state, task, value, now) {
  if (!value) { delete state.shelved[task.key]; return; }
  if (terminal(task) || state.currentWorkId === task.key) throw Error("正在实际执行或已结束的任务不能搁置，请先停止执行");
  state.shelved[task.key] = { ref: refFor(task), title: task.title, lifecycle: lifecycle(task), at: now };
}
export function metrics(state, id) {
  const record = state.workRecords?.[id];
  if (!record?.sessions.length) return { actualStart: null, actualEnd: null, actualDuration: 0 };
  const latest = record.sessions.at(-1);
  return { actualStart: record.sessions[0].start, actualEnd: latest.end,
    actualDuration: record.sessions.reduce((sum, s) => sum + (s.end == null ? 0 : Math.max(0, s.end - s.start)), 0) };
}
export function currentWork(state) {
  if (!state.currentWorkId) return null;
  const open = Object.entries(state.workRecords ?? {}).filter(([,record]) => record.sessions.at(-1)?.end === null);
  if (open.length !== 1 || open[0][1].taskKey !== state.currentWorkId)
    throw Error("实际执行记录与当前任务指针不一致，请保留数据并检查");
  const [id, record] = open[0];
  return { ...record, id, key: state.currentWorkId, startedAt: record.sessions.at(-1).start, ...metrics(state, id) };
}
export function startWork(state, binding, task, time) {
  if (terminal(task) || isShelved(state, task.key)) throw Error("任务已结束或仍处于搁置状态");
  if (state.currentWorkId || Object.values(state.workRecords).some(record => record.sessions.at(-1)?.end === null)) throw Error("已有任务正在计时，请先结束或停止它");
  const slot = binding.last;
  if (!slot || slot.status !== "CONFIRMED" || time < slot.start || time >= slot.end ||
      state.history[binding.uid] || state.startDismissed[binding.uid]) throw Error("此计划时段当前不能开始");
  const record = state.workRecords[binding.uid] ??= { title: task.title, ref: refFor(task),
    taskKey: task.key, plannedStart: slot.start, plannedEnd: slot.end, sessions: [] };
  record.sessions.push({ start: time, end: null });
  record.lifecycle = lifecycle(task);
  record.readOnly = Boolean(task.readOnly);
  state.currentWorkId = task.key;
  delete state.shelved[task.key];
}
export function stopWork(state, time, reason) {
  const work = currentWork(state);
  if (!work) return false;
  const session = state.workRecords[work.id].sessions.at(-1);
  session.end = Math.max(session.start, time);
  session.reason = reason;
  state.currentWorkId = null;
  delete state.shelved[work.key];
  if (state.history[work.id]) Object.assign(state.history[work.id], metrics(state, work.id));
  return true;
}
export function observeLifecycle(state, key, task, time) {
  let changed = false;
  const shelf = state.shelved[key];
  const next = lifecycle(task);
  if (shelf && (terminal(task) || shelf.lifecycle !== next)) {
    delete state.shelved[key];
    changed = true;
  }
  const work = currentWork(state);
  if (work?.key === key && (terminal(task) || (work.lifecycle === "active" && next !== "active"))) {
    const completedAt = task?.completedAt;
    const cutoff = Number.isSafeInteger(completedAt) && completedAt <= time && completedAt >= work.startedAt ? completedAt : time;
    changed = stopWork(state, cutoff, terminal(task) ? next : "external-stop") || changed;
  } else if (work?.key === key && work.lifecycle !== next) {
    state.workRecords[work.id].lifecycle = next;
    changed = true;
  }
  return changed;
}
export function shelfSummary(tasks, settings) {
  return tasks.map(task => ({ key: task.key, title: task.title,
    seconds: task.continuation?.seconds ?? task.estimate ?? settings.fallback ?? null }));
}
