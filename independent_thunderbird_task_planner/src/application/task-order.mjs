// A floating exception and a zoned exception can refer to the same local occurrence.
export function completedOccurrenceAliases(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    if (!task.recurrence || !Number.isSafeInteger(task.recurrenceAt)) continue;
    const slot = JSON.stringify([task.calendarId, task.id, task.recurrenceAt]);
    if (!groups.has(slot)) groups.set(slot, []);
    groups.get(slot).push(task);
  }
  const aliases = new Map();
  for (const group of groups.values()) {
    if (group.length !== 2) continue;
    const floating = group.find(task => task.recurrenceFloating);
    const zoned = group.find(task => !task.recurrenceFloating);
    if (!floating || !zoned || !zoned.completed || floating.completed ||
        floating.status !== "NEEDS-ACTION") continue;
    aliases.set(floating.key, zoned);
  }
  return aliases;
}

export function planDrop(input, { key, target, snapshot }) {
  const a = input.rows.find(task => task.key === key);
  const b = input.rows.find(task => task.key === target);
  if (!a || !b || JSON.stringify([a, b].map(t => [t.key, t.effective, t.order])) !== JSON.stringify(snapshot)) {
    throw Error("任务列表已变化，本次交换已取消");
  }
  if (a === b) return [];
  if (a.readOnly || b.readOnly) throw Error("无法交换只读任务的序列号");
  if (input.universe.some(t => t.key !== key && t.key !== target &&
      (t.order === a.effective || t.order === b.effective))) {
    throw Error("其他任务占用了相同序列号，请先处理重复编号");
  }
  return [{ task: a, value: b.effective }, { task: b, value: a.effective }]
    .filter(({ task, value }) => task.order !== value);
}
