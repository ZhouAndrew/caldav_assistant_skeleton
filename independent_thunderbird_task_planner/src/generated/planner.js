export function positive(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
export function assignOrder(tasks, firstSeen) {
    const occupied = new Set(tasks.flatMap(task => positive(task.order) ? [task.order] : []));
    const order = new Map();
    const sorted = [...tasks].sort((a, b) => (a.created ?? firstSeen[a.key] ?? 0) - (b.created ?? firstSeen[b.key] ?? 0) ||
        a.key.localeCompare(b.key));
    const claimed = new Set();
    let candidate = 1;
    for (const task of sorted) {
        if (!positive(task.order))
            continue;
        if (!claimed.has(task.order)) {
            claimed.add(task.order);
            order.set(task.key, task.order);
            continue;
        }
        let replacement = task.order + 1;
        while (Number.isSafeInteger(replacement) && occupied.has(replacement))
            replacement++;
        if (!Number.isSafeInteger(replacement)) {
            while (occupied.has(candidate))
                candidate++;
            replacement = candidate++;
        }
        occupied.add(replacement);
        order.set(task.key, replacement);
    }
    for (const task of sorted) {
        if (order.has(task.key))
            continue;
        while (occupied.has(candidate))
            candidate++;
        order.set(task.key, candidate++);
    }
    return order;
}
export function freeIntervals(windows, busy, now, startNext) {
    const free = [];
    const blockers = [...busy].sort((a, b) => a.start - b.start);
    for (const window of [...windows].sort((a, b) => a.start - b.start)) {
        if (startNext && window.start < now)
            continue;
        let start = Math.max(window.start, now);
        for (const event of blockers) {
            if (event.end <= start || event.start >= window.end)
                continue;
            if (event.start > start)
                free.push({ start, end: event.start });
            start = Math.max(start, event.end);
        }
        if (start < window.end)
            free.push({ start, end: window.end });
    }
    return free;
}
export function makeSchedule(tasks, windows, busy, started, options) {
    const segments = [];
    const unscheduled = [];
    const pending = tasks.flatMap(task => {
        const estimate = task.continuation?.seconds ?? task.estimate ?? options.fallback;
        if (!positive(estimate)) {
            unscheduled.push({ task, seconds: null });
            return [];
        }
        const previous = started.filter(entry => entry.taskKey === task.key);
        const seconds = estimate - previous.reduce((sum, entry) => sum +
            (entry.countsTowardEstimate === false || entry.start < (task.continuation?.after ?? 0) ? 0 : entry.end - entry.start), 0);
        const ordinal = Math.max(0, ...previous.map(entry => entry.ordinal)) + 1;
        return seconds > 0 ? [{ task, seconds, ordinal }] : [];
    });
    const free = freeIntervals(windows, [...busy, ...started], options.now, options.startNext);
    for (const interval of free) {
        let start = interval.start;
        while (start < interval.end && pending.length) {
            const available = interval.end - start;
            const index = pending.findIndex(entry => (entry.task.scheduleStart ?? 0) <= start &&
                (options.policy !== "fill" || entry.seconds <= available));
            if (index < 0) {
                start = pending.reduce((next, entry) => {
                    const earliest = entry.task.scheduleStart ?? 0;
                    return earliest > start ? Math.min(next, earliest) : next;
                }, interval.end);
                continue;
            }
            const entry = pending[index];
            let seconds = entry.seconds;
            if (seconds > available) {
                if (options.policy !== "split" || available < options.minimum)
                    break;
                seconds = available;
                if (!options.shortTail && entry.seconds - seconds < options.minimum) {
                    const adjusted = entry.seconds - options.minimum;
                    if (adjusted >= options.minimum)
                        seconds = adjusted;
                    else
                        break;
                }
            }
            else if (options.policy === "split" && entry.ordinal > 1 && !options.shortTail &&
                seconds < options.minimum) {
                break;
            }
            const end = start + seconds;
            segments.push({ taskKey: entry.task.key, title: entry.task.title, start, end, ordinal: entry.ordinal++ });
            start = end;
            entry.seconds -= seconds;
            if (!entry.seconds)
                pending.splice(index, 1);
        }
    }
    return { segments, unscheduled: [...unscheduled, ...pending.map(({ task, seconds }) => ({ task, seconds }))] };
}
