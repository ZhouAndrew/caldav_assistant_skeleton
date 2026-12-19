import { positive } from "../generated/planner.js";

export const baseFilter = { mode: "all", text: "", calendarIds: null, descending: false };
export const defaults = {
  windows: [], availabilityCalendar: "", enabled: true, target: "", policy: "defer", minimum: 600, shortTail: true,
  fallback: null, avoidBusy: true, busyExemptCalendarIds: [], startNext: false, leads: [0], reminders: "every",
  surplus: "cancel", retry: "auto", missingNote: "restore", external: "ask", deletedSource: "show",
};
const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const validDay = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  new Date(value).toJSON()?.slice(0, 10) === value;

export function lastPlanDay(day, settings) {
  return settings.windows.reduce((last, window) => window.day > last ? window.day : last, day);
}
const choices = {
  policy: ["defer", "split", "fill"], reminders: ["every", "first"],
  surplus: ["cancel", "delete"], retry: ["auto", "manual"], missingNote: ["restore", "warn"],
  external: ["ask", "restore"], deletedSource: ["show", "hide"],
};

export function normalizeSettings(input = {}) {
  const { lead, through, ...saved } = input;
  const leads = saved.leads ?? (lead === undefined ? defaults.leads : [lead]);
  const busyExemptCalendarIds = Array.isArray(saved.busyExemptCalendarIds)
    ? [...new Set(saved.busyExemptCalendarIds.filter(id => typeof id === "string" && id))].sort()
    : [];
  return { ...defaults, ...saved, leads, busyExemptCalendarIds };
}

export function isPlanReady(settings) {
  return settings.enabled && Boolean(settings.target) &&
    (Boolean(settings.availabilityCalendar) || settings.windows.length > 0);
}

export function validateSettings(input) {
  const value = normalizeSettings(input);
  if (typeof value.availabilityCalendar !== "string") throw Error("请选择可用时段日历");
  if (!Array.isArray(value.windows) || value.windows.length > 20) throw Error("最多可设置 20 个时间段");
  value.windows = value.windows.map((window, index) => {
    if (window.day && !validDay(window.day)) throw Error(`请选择第 ${index + 1} 个时间段的有效日期`);
    if (!window.start || !window.end) throw Error(`请填写第 ${index + 1} 个时间段的开始和结束时间`);
    if (!validTime.test(window.start) || !(validTime.test(window.end) || window.end === "24:00") ||
        window.start >= window.end) throw Error("每个时间段的结束必须晚于开始");
    return { day: window.day || "", start: window.start, end: window.end };
  }).sort((a, b) => a.day.localeCompare(b.day) || a.start.localeCompare(b.start));
  if (value.windows.some((window, i) => i && window.day === value.windows[i - 1].day &&
      window.start < value.windows[i - 1].end)) {
    throw Error("可用时间段不能重叠");
  }
  if (!positive(value.minimum) || value.minimum > 86400 ||
      (value.fallback !== null && (!positive(value.fallback) || value.fallback > 86400))) {
    throw Error("计划设置含有无效耗时");
  }
  if (!Array.isArray(value.leads) || !value.leads.length ||
      !value.leads.every(lead => Number.isSafeInteger(lead) && lead >= 0 && lead <= 86400)) {
    throw Error("请填写一个或多个有效的提醒时间");
  }
  value.leads = [...new Set(value.leads)].sort((a, b) => a - b);
  for (const [key, allowed] of Object.entries(choices)) {
    if (!allowed.includes(value[key])) throw Error("无效的计划设置");
  }
  return value;
}
