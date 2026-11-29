export interface Task {
  readonly key: string;
  readonly title: string;
  readonly created: number | null;
  readonly estimate: number | null;
  readonly order: number | null;
}
export interface Interval { readonly start: number; readonly end: number }
export interface Segment extends Interval {
  readonly taskKey: string;
  readonly title: string;
  readonly ordinal: number;
  readonly countsTowardEstimate?: boolean;
}
interface Unscheduled {
  readonly task: Task;
  readonly seconds: number | null;
}
export interface SchedulingOptions {
  readonly policy: "defer" | "split" | "fill";
  readonly minimum: number;
  readonly shortTail: boolean;
  readonly fallback: number | null;
  readonly now: number;
  readonly startNext: boolean;
}

export function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function assignOrder(tasks: readonly Task[], firstSeen: Readonly<Record<string, number>>) {
  const occupied = new Set(tasks.flatMap(task => positive(task.order) ? [task.order] : []));
  const order = new Map<string, number>();
  const sorted = [...tasks].sort((a, b) =>
    (a.created ?? firstSeen[a.key] ?? 0) - (b.created ?? firstSeen[b.key] ?? 0) ||
    a.key.localeCompare(b.key));
  const claimed = new Set<number>();
  let candidate = 1;
  for (const task of sorted) {
    if (!positive(task.order)) continue;
    if (!claimed.has(task.order)) {
      claimed.add(task.order);
      order.set(task.key, task.order);
      continue;
    }
    let replacement = task.order + 1;
    while (Number.isSafeInteger(replacement) && occupied.has(replacement)) replacement++;
    if (!Number.isSafeInteger(replacement)) {
      while (occupied.has(candidate)) candidate++;
      replacement = candidate++;
    }
    occupied.add(replacement);
    order.set(task.key, replacement);
  }
  for (const task of sorted) {
    if (order.has(task.key)) continue;
    while (occupied.has(candidate)) candidate++;
    order.set(task.key, candidate++);
  }
  return order;
}

export function freeIntervals(
  windows: readonly Interval[], busy: readonly Interval[], now: number, startNext: boolean
): Interval[] {
  const free: Interval[] = [];
  const blockers = [...busy].sort((a, b) => a.start - b.start);
  for (const window of [...windows].sort((a, b) => a.start - b.start)) {
    if (startNext && window.start < now) continue;
    let start = Math.max(window.start, now);
    for (const event of blockers) {
      if (event.end <= start || event.start >= window.end) continue;
      if (event.start > start) free.push({ start, end: event.start });
      start = Math.max(start, event.end);
    }
    if (start < window.end) free.push({ start, end: window.end });
  }
  return free;
}

export function makeSchedule(
  tasks: readonly Task[], windows: readonly Interval[], busy: readonly Interval[],
  started: readonly Segment[], options: SchedulingOptions
): { segments: Segment[]; unscheduled: Unscheduled[] } {
  const segments: Segment[] = [];
  const unscheduled: Unscheduled[] = [];
  const pending = tasks.flatMap(task => {
    const estimate = task.estimate ?? options.fallback;
    if (!positive(estimate)) {
      unscheduled.push({ task, seconds: null });
      return [];
    }
    const previous = started.filter(entry => entry.taskKey === task.key);
    const seconds = estimate - previous.reduce((sum, entry) =>
      sum + (entry.countsTowardEstimate === false ? 0 : entry.end - entry.start), 0);
    const ordinal = Math.max(0, ...previous.map(entry => entry.ordinal)) + 1;
    return seconds > 0 ? [{ task, seconds, ordinal }] : [];
  });
  const free = freeIntervals(windows, [...busy, ...started], options.now, options.startNext);
  for (const interval of free) {
    let start = interval.start;
    while (start < interval.end && pending.length) {
      const available = interval.end - start;
      const index = options.policy === "fill" ? pending.findIndex(entry => entry.seconds <= available) : 0;
      if (index < 0) break;
      const entry = pending[index];
      let seconds = entry.seconds;
      if (seconds > available) {
        if (options.policy !== "split" || available < options.minimum) break;
        seconds = available;
        if (!options.shortTail && entry.seconds - seconds < options.minimum) {
          const adjusted = entry.seconds - options.minimum;
          if (adjusted >= options.minimum) seconds = adjusted;
          else break;
        }
      } else if (options.policy === "split" && entry.ordinal > 1 && !options.shortTail &&
                 seconds < options.minimum) {
        break;
      }
      const end = start + seconds;
      segments.push({ taskKey: entry.task.key, title: entry.task.title, start, end, ordinal: entry.ordinal++ });
      start = end;
      entry.seconds -= seconds;
      if (!entry.seconds) pending.splice(index, 1);
    }
  }
  return { segments, unscheduled: [...unscheduled, ...pending.map(({ task, seconds }) => ({ task, seconds }))] };
}
