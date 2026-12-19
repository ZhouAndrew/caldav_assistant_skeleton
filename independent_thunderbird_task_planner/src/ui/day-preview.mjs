export function previewEntries(model, showOtherEvents) {
  const { tasks, events, planned, calendarEvents, calendars, settings } = model;
  const tasksByKey = new Map(tasks.map(task => [task.key, task]));
  const links = new Map();
  const legacy = new Map(model.linkCalendars);
  const ambiguous = [];
  for (const task of tasks) {
    let needsRepair = false;
    for (const link of task.eventLinks) {
      const candidates = legacy.get(link.id) || [];
      const calendarId = link.calendarId || (candidates.length === 1 ? candidates[0] : "");
      if (!link.calendarId && candidates.length > 1) needsRepair = true;
      if (!calendarId) continue;
      const key = JSON.stringify([calendarId, link.id]);
      if (!links.has(key)) links.set(key, new Set());
      links.get(key).add(task);
    }
    if (needsRepair) ambiguous.push(task);
  }
  const stored = new Map(events.map(event => [event.key, event]));
  const target = calendars.find(calendar => calendar.id === settings.target);
  const rows = [];
  for (const event of calendarEvents) {
    if (stored.has(event.key) || event.status === "CANCELLED") continue;
    const linked = links.get(JSON.stringify([event.calendarId, event.id]));
    const legacyTask = tasksByKey.get(event.legacyTaskKey);
    if (showOtherEvents || linked?.size || legacyTask) {
      rows.push({ ...event, source: linked?.size === 1 ? [...linked][0] : legacyTask, open: event });
    }
  }
  for (const event of events) {
    if (event.status === "CANCELLED" || (!showOtherEvents && !tasksByKey.has(event.taskKey))) continue;
    rows.push({ ...event, color: calendars.find(calendar => calendar.id === event.calendarId)?.color || event.color,
      source: event.taskRef, open: event });
  }
  for (const segment of planned.segments) {
    if (events.some(event => event.status !== "CANCELLED" && event.taskKey === segment.taskKey &&
        event.ordinal === segment.ordinal && event.start === segment.start && event.end === segment.end)) continue;
    const source = tasksByKey.get(segment.taskKey);
    if (!source) continue;
    rows.push({ ...segment, key: JSON.stringify([segment.taskKey, segment.ordinal]), preview: true,
      calendarName: target?.name, color: target?.color, open: source });
  }
  rows.sort((a, b) => a.start - b.start || b.end - a.end || a.key.localeCompare(b.key));
  return { rows, ambiguous };
}

// Assign overlapping events to the first free column in their overlap group.
export function previewColumns(entries) {
  let group = [];
  let ends = [];
  let groupEnd = 0;
  function finishGroup() {
    for (const entry of group) entry.columns = ends.length;
    group = [];
    ends = [];
  }
  const placed = [];
  for (const entry of entries) {
    if (entry.top >= groupEnd) {
      finishGroup();
      groupEnd = entry.bottom;
    }
    groupEnd = Math.max(groupEnd, entry.bottom);
    const available = ends.findIndex(end => end <= entry.top);
    const column = available < 0 ? ends.length : available;
    ends[column] = entry.bottom;
    const placedEntry = { ...entry, column };
    group.push(placedEntry);
    placed.push(placedEntry);
  }
  finishGroup();
  return placed;
}
