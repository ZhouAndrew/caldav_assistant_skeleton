// Ignore only top-level VEVENT bookkeeping. Preserve VALARM rules,
// ownership, SEQUENCE, recurrence and all other properties verbatim.
function eventRevisionParts(raw) {
  if (typeof raw !== "string") return null;
  const body = [], reminders = [], stack = [];
  let count = 0;
  for (const line of raw.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    if (line.startsWith("BEGIN:")) {
      stack.push(line.slice(6));
      if (line === "BEGIN:VEVENT") count++;
    } else if (line.startsWith("END:")) {
      if (stack.pop() !== line.slice(4)) return null;
    } else if (stack.at(-1) === "VEVENT") {
      if (/^(DTSTAMP|LAST-MODIFIED):\d{8}T\d{6}Z$/.test(line)) continue;
      if (/^X-MOZ-(?:LASTACK|SNOOZE-TIME(?:-\d+)?):\d{8}T\d{6}Z$/.test(line)) {
        reminders.push(line);
        continue;
      }
    }
    body.push(line);
  }
  return count === 1 && !stack.length ? { body: body.join("\n"), reminders: reminders.sort().join("\n") } : null;
}

export function sameRevision(left, right) {
  if (left === right) return true;
  const a = eventRevisionParts(left), b = eventRevisionParts(right);
  return Boolean(a && b && a.body === b.body);
}

