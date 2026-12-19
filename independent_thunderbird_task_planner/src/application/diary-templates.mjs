export const diaryDefaults = {
  main: "{实际开始}–{实际结束} {任务名称}",
  early: "提前完成。原定 {原定结束} 结束，实际 {实际结束} 完成。",
  extend: "延时 {剩余分钟} 分钟。新增安排 {新增时段}。",
  requeue: "重新排队，预计还需 {剩余分钟} 分钟。续排时段 {新增时段}。",
};

export function diaryTemplates(value) {
  return Object.fromEntries(Object.entries(diaryDefaults).map(([key, fallback]) => {
    const text = value?.[key];
    return [key, typeof text === "string" && text.trim() && text.length <= 500 ? text.trim() : fallback];
  }));
}

export function diaryText(templates, archive, decision, timeZone) {
  const format = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone });
  const clock = seconds => format.format(seconds * 1000);
  const range = slot => clock(slot.start) + "–" + clock(slot.end);
  const actualEnd = archive.actualEnd ?? decision.earlyEnd ?? archive.end;
  const fields = {
    任务名称: archive.title, 实际开始: clock(archive.actualStart ?? archive.start), 实际结束: clock(actualEnd),
    原定结束: clock(archive.end), 剩余分钟: decision.seconds ? String(Math.ceil(decision.seconds / 60)) : "",
    新增时段: decision.slots?.length ? decision.slots.map(range).join("、") : "待确认",
  };
  const render = template => template.replace(/\r?\n/g, " ").replace(/\{([^{}]+)\}/g, (match, field) => fields[field] ?? match).replace(/[\r\n]+/g, " ");
  const note = decision.earlyEnd ? "early" : decision.action;
  return [render(templates.main), ...(Number.isSafeInteger(archive.actualDuration) ? ["累计实际耗时 " + archive.actualDuration + " 秒（不含停止间隔）"] : []),
    ...(templates[note] ? [render(templates[note])] : [])].join("\n");
}
