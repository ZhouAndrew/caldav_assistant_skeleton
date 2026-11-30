import { previewColumns, previewEntries } from "./day-preview.mjs";

const $ = id => document.getElementById(id);
const settingsForm = $("settingsForm");
const wordpressForm = $("wordpressForm");
const statusText = $("status");
let data;
let page = "plan";
let selected = "";
let descending = false;
let serial = 0;
let timer;
let savedSettingsLoaded = false;
let savedWordPressLoaded = false;
let wordPressProbeTimer;
let wordPressRevision = 0;
let wordPressProbe;
let wordPressInputScope;
let filterLoaded = false;
let orderTarget = "";
let previousTarget;
let menuRequest = 0;

async function send(action, values = {}) {
  const answer = await browser.runtime.sendMessage({ type: "planner", action, ...values });
  if (!answer) throw Error("任务计划后台尚未就绪");
  if (answer.error) throw Error(answer.error);
  return answer;
}
function show(message, error = false) {
  statusText.textContent = message;
  statusText.classList.toggle("error", error);
}
const invoke = action => async event => {
  try { await action(event); } catch (error) { show(error.message, true); }
};
function node(tag, text = "") {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}
function appendRow(parent, values) {
  const row = node("tr");
  for (const value of values) {
    const cell = node("td");
    if (value instanceof Node) cell.append(value);
    else cell.textContent = value ?? "";
    row.append(cell);
  }
  parent.append(row);
  return row;
}
function bindRowMenu(row, target) {
  const open = invoke(async event => {
    event.preventDefault();
    const request = ++menuRequest;
    const keyboard = event.type === "keydown" || (!event.screenX && !event.screenY);
    const rect = row.getBoundingClientRect();
    const x = keyboard ? window.mozInnerScreenX + rect.left : event.screenX;
    const y = keyboard ? window.mozInnerScreenY + rect.bottom : event.screenY;
    row.focus({ preventScroll: true });
    const { identity, source, order } = target();
    const { command } = await send("rowMenu", {
      identity, x: Math.round(x), y: Math.round(y), hasSource: Boolean(source), order,
    });
    if (request !== menuRequest) return;
    if (row.isConnected) row.focus({ preventScroll: true });
    if (!command) return;
    if (command === "source") await send("openItem", { identity: source });
    else if (command === "order") editOrder(identity);
    else if (command === "up" || command === "down") {
      await moveTask(identity.key, command === "up" ? -1 : 1);
    } else {
      await send("rowMenuCommand", { identity, command });
      await refresh();
    }
  });
  row.oncontextmenu = open;
  row.addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) open(event);
  });
}

function format(seconds) {
  return seconds === null ? "—" :
    [Math.floor(seconds / 60) + " 分", seconds % 60 ? seconds % 60 + " 秒" : ""].filter(Boolean).join(" ");
}
const t = seconds => calendarTimeFormat({
  hour: "2-digit", minute: "2-digit", ...(seconds % 60 ? { second: "2-digit" } : {}),
}).format(seconds * 1000);
const timeRange = row => row.allDay ? "全天" : t(row.start) + " – " + t(row.end);
const taskRows = () => descending ? [...data.tasks].reverse() : data.tasks;
const taskSelected = () => data?.tasks.find(task => task.key === selected);

function loadFilter(filter) {
  $("mode").value = filter.mode;
  $("search").value = filter.text;
  descending = Boolean(filter.descending);
  $("filterCalendars").replaceChildren(...data.calendars.map(calendar => {
    const label = node("label");
    const check = node("input");
    check.type = "checkbox";
    check.value = calendar.id;
    check.checked = filter.calendarIds === null || filter.calendarIds.includes(calendar.id);
    check.addEventListener("change", invoke(publishFilter));
    label.append(check, calendar.name);
    return label;
  }));
  filterLoaded = true;
}

function sortDetails() {
  const rows = taskRows();
  const index = rows.findIndex(task => task.key === selected);
  $("up").disabled = index <= 0 || rows[index]?.readOnly || rows[index - 1]?.readOnly;
  $("down").disabled = index < 0 || index >= rows.length - 1 || rows[index]?.readOnly || rows[index + 1]?.readOnly;
  $("orderEdit").disabled = index < 0 || rows[index]?.readOnly;
  $("openTask").disabled = index < 0;
  $("orderHeader").setAttribute("aria-sort", descending ? "descending" : "ascending");
  $("sort").textContent = descending ? "排序号 ↓" : "排序号 ↑";
}
function select(task, focus = false) {
  selected = task.key;
  const rows = [...$("tasks").rows];
  for (const row of rows) row.setAttribute("aria-selected", String(row.dataset.key === selected));
  if (focus) rows.find(row => row.dataset.key === selected)?.focus();
  sortDetails();
}
function renderTasks() {
  const body = $("tasks");
  const focused = body.contains(document.activeElement) ? selected : "";
  body.replaceChildren();
  for (const task of taskRows()) {
    const title = node("span");
    const check = node("input");
    check.type = "checkbox";
    check.checked = task.completed;
    check.disabled = true;
    check.setAttribute("aria-label", "任务已完成");
    title.append(check, " ", task.title);
    const row = appendRow(body, [String(task.effective), title, task.status, format(task.estimate), task.calendarName]);
    row.dataset.key = task.key;
    row.tabIndex = 0;
    row.setAttribute("aria-selected", String(task.key === selected));
    row.onclick = () => select(task);
    bindRowMenu(row, () => {
      select(task);
      return { identity: task, order: { edit: !$("orderEdit").disabled, up: !$("up").disabled, down: !$("down").disabled } };
    });
    row.ondblclick = invoke(() => send("openItem", { identity: task }));
    row.cells[0].ondblclick = event => {
      event.stopPropagation();
      if (!task.readOnly) {
        select(task);
        editOrder(task);
      }
    };
    row.onkeydown = invoke(async event => {
      if (event.key === "Enter") await send("openItem", { identity: task });
      if (event.key === " " || event.key.startsWith("Arrow")) {
        event.preventDefault();
        const rows = taskRows();
        const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
        select(rows[rows.indexOf(task) + step] || task, true);
      }
    });
    if (task.key === focused) row.focus();
  }
  if (!data.tasks.length) appendRow(body, ["", "没有符合当前条件的任务"]);
  sortDetails();
}

function renderAgenda() {
  const body = $("agenda");
  body.replaceChildren();
  const native = data.existing.map(event => ({ ...event, type: "日历事件", open: event }));
  const planned = data.planned.segments.map(segment => {
    const task = data.tasks.find(task => task.key === segment.taskKey);
    const linked = data.events.find(event => event.taskKey === segment.taskKey &&
      event.ordinal === segment.ordinal && !event.archived && event.start === segment.start && event.end === segment.end);
    if (linked) return { ...segment, ...linked, type: "计划事件 · 已排程", open: linked };
    return { ...segment, type: "计划任务 · 预览", open: task, preview: true };
  });
  const stored = data.events.filter(event => !event.archived && event.status !== "CANCELLED" && !planned.some(row => row.taskKey === event.taskKey &&
    row.ordinal === event.ordinal && row.start === event.start && row.end === event.end))
    .map(event => ({ ...event, type: "计划事件 · 已排程", open: event }));
  const rows = [...native, ...planned, ...stored].sort((a, b) =>
    Number(Boolean(b.allDay)) - Number(Boolean(a.allDay)) || a.start - b.start);
  const target = targetEvent();
  for (const event of rows) {
    const calendar = node("span", event.calendarName || "");
    const color = node("span");
    color.className = "calendar-color";
    if (event.color && CSS.supports("color", event.color)) {
      color.style.setProperty("--calendar-color", event.color);
      calendar.prepend(color);
    }
    const title = event.title + (event.notice ? " · " + event.notice : "");
    const row = appendRow(body, [timeRange(event), event.type, title, calendar]);
    if (event.open) {
      row.tabIndex = 0;
      const open = () => send("openItem", { identity: event.open });
      row.ondblclick = invoke(open);
      row.onkeydown = invoke(e => e.key === "Enter" && open());
      bindRowMenu(row, () => {
        for (const item of body.rows) item.setAttribute("aria-selected", String(item === row));
        return { identity: event.open, source: event.taskRef };
      });
    }
    if (target && target === event.key) {
      row.setAttribute("aria-selected", "true");
      row.scrollIntoView({ block: "nearest" });
    }
  }
  $("agendaTitle").textContent = data.day + " · 今日时间表";
  if (!rows.length) appendRow(body, ["", "", "今天尚无排程"]);
  $("unscheduled").replaceChildren(...data.planned.unscheduled.map(entry =>
    node("li", entry.task.title + (entry.seconds === null ? " · 待补预计耗时" : " · 今日未排入，剩余 " + format(entry.seconds)))));
}

const hourHeight = 64;
const minimumMinutes = 17;
let previewDay;
let selectedPreview = "";

function calendarTimeFormat(options, locale) {
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: data.dayClock.timeZone });
  } catch {
    return new Intl.DateTimeFormat(locale, options);
  }
}

function renderDayPreview() {
  const [start, end] = data.dayClock.values;
  const options = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  const time = calendarTimeFormat(options);
  const wall = calendarTimeFormat({ ...options, second: "2-digit" }, "en");
  const minutes = stamp => {
    if (stamp <= start) return 0;
    if (stamp >= end) return 1440;
    const parts = wall.formatToParts(stamp * 1000);
    const value = name => Number(parts.find(part => part.type === name).value);
    return value("hour") * 60 + value("minute") + value("second") / 60;
  };
  const showOther = $("allPreviewEvents").checked;
  const preview = previewEntries(data, showOther);
  const rows = preview.rows.filter(event => event.start < end && (event.end > start || event.start === start));
  const notice = $("previewLinkNotice");
  notice.hidden = !preview.ambiguous.length;
  notice.textContent = preview.ambiguous.length ?
    "关联事件有同名 UID，无法确认原日历。请打开以下任务，移除旧关联后重新选择事件：" +
      preview.ambiguous.map(task => task.title).join("、") : "";
  const allDay = rows.filter(event => event.allDay);
  const timed = rows.filter(event => !event.allDay).map(event => {
    const top = minutes(event.start);
    return { event, top, bottom: Math.max(minutes(event.end), top + minimumMinutes) };
  }).sort((a, b) => a.top - b.top || b.bottom - a.bottom);
  const list = $("previewEvents");
  const allDayList = $("previewAllDayEvents");
  const overflow = timed.reduce((minutes, row) => Math.max(minutes, row.bottom - 1440), 0);
  $("previewHours").style.paddingBottom = overflow / 60 * hourHeight + "px";
  const focused = document.activeElement?.dataset.previewKey;
  const date = $("previewDate");
  date.dateTime = data.day;
  date.textContent = data.day;
  $("previewAllDay").hidden = !allDay.length;
  $("previewEmpty").hidden = Boolean(rows.length);
  $("previewEmpty").textContent = showOther ? "今天没有日历事件。" : "当前任务今天没有生成或关联的事件。";

  function card(event) {
    const label = event.preview ? "预计排程" : event.archived ? "已归档" : "";
    const timing = event.allDay ? "全天" : time.format(event.start * 1000) + "–" + time.format(event.end * 1000);
    const name = [event.title, timing, label, event.calendarName, event.notice].filter(Boolean).join(" · ");
    const item = node("button");
    item.type = "button";
    item.className = "preview-event";
    item.classList.toggle("preview-unwritten", Boolean(event.preview));
    item.dataset.previewKey = event.key;
    item.title = name;
    item.setAttribute("aria-label", name);
    item.setAttribute("aria-pressed", String(selectedPreview === event.key || targetEvent() === event.key));
    if (event.color && CSS.supports("color", event.color)) item.style.setProperty("--event-color", event.color);
    item.append(node("span", (event.preview ? "预计 · " : "") + event.title));
    if (event.alarmCount || event.alarms?.length) {
      const alarm = node("span", "🔔︎");
      alarm.className = "preview-alarm";
      alarm.setAttribute("aria-label", "有提醒");
      item.append(alarm);
    }
    const selectCard = () => {
      selectedPreview = event.key;
      for (const current of $("dayPreview").querySelectorAll(".preview-event")) {
        current.setAttribute("aria-pressed", String(current === item));
      }
      const source = data.tasks.find(task => task.key === event.taskKey || task.key === event.source?.key ||
        (event.source?.calendarId === task.calendarId && event.source.id === task.id &&
          (event.source.recurrence || "") === task.recurrence));
      if (source) select(source);
    };
    const open = () => send("openItem", { identity: event.open });
    item.onclick = selectCard;
    item.ondblclick = invoke(open);
    item.onkeydown = invoke(e => e.key === "Enter" && open());
    bindRowMenu(item, () => {
      selectCard();
      return { identity: event.open, source: event.source };
    });
    return item;
  }

  allDayList.replaceChildren(...allDay.map(card));
  list.replaceChildren(...previewColumns(timed).map(({ event, top, bottom, column, columns }) => {
    const item = card(event);
    item.style.top = top / 60 * hourHeight + "px";
    item.style.height = (bottom - top) / 60 * hourHeight + "px";
    item.style.insetInlineStart = 100 * column / columns + "%";
    item.style.width = "calc(" + 100 / columns + "% - 2px)";
    return item;
  }));
  if (data.now >= start && data.now < end) {
    const marker = node("div");
    marker.className = "preview-now";
    marker.style.top = minutes(data.now) / 60 * hourHeight + "px";
    marker.setAttribute("aria-hidden", "true");
    list.append(marker);
  }
  if (previewDay !== data.day) {
    previewDay = data.day;
    const hours = Array.from({ length: 24 }, (_, hour) => node("div", String(hour).padStart(2, "0") + ":00"));
    $("previewHours").replaceChildren(...hours);
    $("previewGrid").style.setProperty("--hour-height", hourHeight + "px");
    const anchor = timed.find(row => row.event.key === targetEvent())?.top ?? timed[0]?.top ?? minutes(data.now);
    $("previewScroll").scrollTop = Math.max(0, (anchor - 45) / 60 * hourHeight);
  }
  if (focused) {
    [...$("dayPreview").querySelectorAll(".preview-event")].find(item =>
      item.dataset.previewKey === focused)?.focus({ preventScroll: true });
  }
}

function targetEvent() {
  try { return decodeURIComponent(location.hash.slice(1)); } catch { return ""; }
}
function activatePage(name) {
  page = name;
  for (const item of document.querySelectorAll("nav button")) {
    $(item.dataset.page).hidden = item.dataset.page !== name;
    if (item.dataset.page === name) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
}
function renderHistory() {
  const body = $("archives");
  body.replaceChildren();
  const states = { blocked: "待处理", sent: "已上传", pending: data.wordpress.enabled ? "等待上传" : "未启用" };
  for (const entry of data.history) {
    const title = entry.title + (entry.sourceMissing && data.settings.deletedSource === "show" ? " · 源任务已删除" : "");
    const completion = entry.completedAt === undefined ? "" :
      " · " + (entry.completionOrigin === "task" ? "实际完成 " : "检测到完成 ") +
      calendarTimeFormat({ dateStyle: "short", timeStyle: "medium" }).format(entry.completedAt * 1000);
    const row = appendRow(body, [entry.day, timeRange(entry), title, entry.reason + completion,
      (states[entry.upload] || entry.upload) + (entry.uploadError ? " · " + entry.uploadError : "")]);
    if (targetEvent() === JSON.stringify([entry.calendarId, entry.id, ""])) {
      row.setAttribute("aria-selected", "true");
      row.scrollIntoView({ block: "nearest" });
    }
  }
  if (!data.history.length) appendRow(body, ["", "", "暂无归档"]);
}
function render() {
  const target = targetEvent();
  if (target !== previousTarget) {
    previousTarget = target;
    if (target && data.history.some(row => target === JSON.stringify([row.calendarId, row.id, ""]))) {
      activatePage("history");
    } else if (target) activatePage("plan");
  }
  if (!filterLoaded) loadFilter(data.filter);
  $("applyPlanFilter").hidden = !data.settings.enabled || !data.planFilter || JSON.stringify(data.filter) === JSON.stringify(data.planFilter);
  $("retryPlan").hidden = !data.planError;
  $("restorePlan").hidden = !/外部|其他客户端/.test(data.planError);
  $("planError").textContent = data.planError;
  $("planError").hidden = !data.planError;
  const syncStatus = $("planSyncStatus");
  syncStatus.textContent = data.planError ? "日历更新失败。已保存的设置会保留。" + data.planError : "";
  syncStatus.classList.toggle("error", Boolean(data.planError));
  if (page === "plan") { renderTasks(); renderDayPreview(); renderAgenda(); }
  if (page === "history") renderHistory();
  if (page === "settings" && !savedSettingsLoaded) loadSettings();
  if (page === "settings") {
    if (!savedWordPressLoaded) loadWordPress();
    wordpressForm.elements.password.placeholder = data.wordpress.configured ? "已保存，留空保留" : "";
    if (data.wordpress.storageError) wordPressStatus(data.wordpress.storageError, true);
  }
}
async function refresh() {
  const seq = ++serial;
  const result = await send("model");
  if (seq !== serial) return;
  data = result;
  render();
}
async function publishFilter() {
  const checks = [...$("filterCalendars").querySelectorAll("input")];
  const calendarIds = checks.every(check => check.checked) ? null : checks.filter(check => check.checked).map(check => check.value);
  await send("filter", { filter: { mode: $("mode").value, text: $("search").value, calendarIds, descending } });
  await refresh();
}
function addWindow(window = { start: "", end: "" }) {
  const row = node("div");
  row.className = "window";
  for (const [key, title] of [["start", "开始"], ["end", "结束"]]) {
    const label = node("label", title + " ");
    const input = node("input");
    input.type = "time";
    input.value = window[key] === "24:00" ? "00:00" : window[key];
    input.dataset.bound = key;
    label.append(input);
    row.append(label);
  }
  const remove = node("button", "移除时间段");
  remove.type = "button";
  remove.onclick = () => row.remove();
  row.append(remove);
  $("windows").append(row);
}
function loadSettings(settings = data.settings) {
  const select = settingsForm.elements.target;
  select.replaceChildren(new Option("请选择", ""), ...data.calendars.filter(c => c.writable)
    .map(c => new Option(c.name, c.id)));
  if (settings.target && ![...select.options].some(option => option.value === settings.target)) {
    const name = data.calendars.find(calendar => calendar.id === settings.target)?.name ?? "原目标日历";
    select.add(new Option(name + "（暂不可写）", settings.target));
  }
  for (const [key, value] of Object.entries(settings)) {
    const input = settingsForm.elements[key];
    if (!input) continue;
    if (input.type === "checkbox") input.checked = value;
    else if (key === "leads") input.value = value.map(seconds => seconds / 60).join("，");
    else if (["minimum", "fallback"].includes(key)) input.value = value === null ? "" : value / 60;
    else input.value = value;
  }
  $("windows").replaceChildren();
  for (const window of settings.windows) addWindow(window);
  savedSettingsLoaded = true;
}
function loadWordPress() {
  wordpressForm.elements.enabled.checked = data.wordpress.enabled;
  wordpressForm.elements.site.value = data.wordpress.site;
  wordpressForm.elements.user.value = data.wordpress.user;
  savedWordPressLoaded = true;
}

for (const button of document.querySelectorAll("nav button")) button.onclick = () => {
  activatePage(button.dataset.page);
  if (data) render();
};
$("allPreviewEvents").onchange = () => { if (data) renderDayPreview(); };
$("filter").onsubmit = event => event.preventDefault();
$("mode").onchange = invoke(publishFilter);
$("search").oninput = () => {
  clearTimeout(timer);
  timer = setTimeout(invoke(publishFilter), 180);
};
$("native").onclick = invoke(async () => {
  const filter = { ...await send("nativeFilter"), descending };
  loadFilter(filter);
  await send("filter", { filter });
  show("已复制 Thunderbird 当前筛选");
  await refresh();
});
$("applyPlanFilter").onclick = invoke(async () => {
  await send("usePlanFilter");
  await refresh();
});
$("sort").onclick = invoke(async () => {
  descending = !descending;
  await publishFilter();
});
async function moveTask(key, move) {
  await send("order", { key, move, descending });
  await refresh();
}
for (const [id, move] of [["up", -1], ["down", 1]]) $(id).onclick = invoke(() => moveTask(selected, move));
$("openTask").onclick = invoke(() => send("openItem", { identity: taskSelected() }));
function editOrder(task) {
  orderTarget = task.key;
  $("orderValue").value = task.order ?? "";
  $("orderForm").hidden = false;
  $("orderValue").focus();
}
$("orderEdit").onclick = () => editOrder(taskSelected());
$("closeOrder").onclick = () => { $("orderForm").hidden = true; };
$("orderForm").onsubmit = invoke(async event => {
  event.preventDefault();
  const value = $("orderValue").value === "" ? null : Number($("orderValue").value);
  await send("order", { key: orderTarget, value });
  $("orderForm").hidden = true;
  await refresh();
});
$("refreshEvents").onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  formStatus("eventRefreshStatus", "正在刷新…");
  try {
    const { failures } = await send("refreshEvents");
    await refresh();
    formStatus("eventRefreshStatus", failures.length ? failures.join("；") : "已刷新", failures.length > 0);
  } catch (error) {
    formStatus("eventRefreshStatus", error.message, true);
  } finally {
    button.disabled = false;
  }
};
$("retryPlan").onclick = invoke(async () => { await send("retryPlan"); await refresh(); });
$("restorePlan").onclick = invoke(async () => {
  await send("retryPlan", { restore: true });
  await refresh();
});
$("addWindow").onclick = () => addWindow();
function formStatus(id, message, error = false) {
  $(id).textContent = message;
  $(id).classList.toggle("error", error);
}
for (const [form, status] of [[settingsForm, "planSettingsStatus"], [wordpressForm, "wordpressStatus"]]) {
  form.addEventListener("invalid", event => {
    const field = event.target;
    const label = field.labels?.[0]?.textContent.trim();
    formStatus(status, [label, field.validationMessage].filter(Boolean).join("。"), true);
  }, true);
}
settingsForm.onsubmit = async event => {
  event.preventDefault();
  const save = settingsForm.querySelector('button[type="submit"]');
  if (save.disabled) return;
  const fields = Object.fromEntries(new FormData(settingsForm));
  for (const check of settingsForm.querySelectorAll('input[type="checkbox"]')) fields[check.name] = check.checked;
  for (const key of ["minimum", "fallback"]) fields[key] = fields[key] === "" ? null : Math.round(Number(fields[key]) * 60);
  fields.leads = fields.leads.trim().split(/[\s,，、]+/u).map(value =>
    /^\d+(?:\.\d+)?$/.test(value) ? Math.round(Number(value) * 60) : NaN);
  fields.windows = [...$("windows").children].flatMap(row => {
    const [start, end] = [...row.querySelectorAll("input")].map(input => input.value);
    return start || end ? [{ start, end: end === "00:00" ? "24:00" : end }] : [];
  });
  save.disabled = true;
  for (const group of settingsForm.querySelectorAll("fieldset")) group.disabled = true;
  formStatus("planSettingsStatus", "正在保存计划设置…");
  try {
    const { settings } = await send("settings", { settings: fields });
    loadSettings(settings);
    const pending = settings.enabled && (!settings.target || !settings.windows.length);
    const message = pending ? "已保存计划设置。选择目标日历并填写可用时段后开始排程。" : "已保存计划设置";
    formStatus("planSettingsStatus", message);
    show("已保存计划设置");
  } catch (error) {
    formStatus("planSettingsStatus", error.message, true);
  } finally {
    for (const group of settingsForm.querySelectorAll("fieldset")) group.disabled = false;
    save.disabled = false;
  }
};
function wordPressStatus(message, error = false) {
  formStatus("wordpressStatus", message, error);
}
function readWordPressForm() {
  return { ...Object.fromEntries(new FormData(wordpressForm)),
    enabled: wordpressForm.elements.enabled.checked, clearPassword: wordpressForm.elements.clearPassword.checked };
}
function verifyWordPress(settings) {
  if (wordPressProbe) return wordPressProbe;
  const revision = wordPressRevision;
  wordPressStatus("正在验证 WordPress 凭据…");
  wordPressProbe = send("testWordPress", { settings }).then(result => {
    if (revision === wordPressRevision) wordPressStatus(result.status);
    return result.status;
  }, error => {
    if (revision === wordPressRevision) {
      wordPressProbe = null;
      wordPressStatus(error.message, true);
    }
    throw error;
  });
  return wordPressProbe;
}
wordpressForm.addEventListener("input", event => {
  if (!["site", "user", "password", "clearPassword"].includes(event.target.name)) return;
  clearTimeout(wordPressProbeTimer);
  wordPressRevision++;
  wordPressProbe = null;
  const settings = readWordPressForm();
  const scope = settings.site && settings.user ? JSON.stringify([settings.site, settings.user]) : "";
  if (event.target.name === "password") wordPressInputScope = scope;
  if (wordPressInputScope && scope !== wordPressInputScope) {
    wordpressForm.elements.password.value = "";
    wordPressInputScope = "";
    wordPressStatus("站点或用户名已更改，请重新输入对应的应用密码");
    return;
  }
  wordpressForm.elements.password.disabled = settings.clearPassword;
  if (settings.clearPassword) {
    wordpressForm.elements.password.value = "";
    wordPressStatus("保存后将清除密码并停用 WordPress 上传");
    return;
  }
  wordPressStatus("");
  if (settings.site && settings.user && settings.password && wordpressForm.elements.site.validity.valid) {
    wordPressInputScope = scope;
    wordPressProbeTimer = setTimeout(() => verifyWordPress(settings).catch(() => {}), 850);
  }
});
$("wordpressCertificate").onclick = async event => {
  const button = event.currentTarget;
  const { site } = readWordPressForm();
  if (!site || !wordpressForm.elements.site.reportValidity()) {
    wordPressStatus("请先填写 WordPress HTTPS 站点地址", true);
    return;
  }
  const revision = wordPressRevision;
  clearTimeout(wordPressProbeTimer);
  button.disabled = true;
  try {
    const { added } = await send("wordpressCertificateException", { site });
    if (revision !== wordPressRevision) return;
    if (!added) {
      wordPressStatus("没有添加证书例外");
      return;
    }
    wordPressProbe = null;
    const settings = readWordPressForm();
    const hasSavedPassword = data.wordpress.configured && settings.site.trim() === data.wordpress.site &&
      settings.user.trim() === data.wordpress.user;
    if (!settings.clearPassword && settings.user && (settings.password || hasSavedPassword)) {
      await verifyWordPress(settings);
    } else {
      wordPressStatus("已为此站点添加证书例外。填写应用密码后将自动验证。");
    }
  } catch (error) {
    if (revision === wordPressRevision) wordPressStatus(error.message, true);
  } finally {
    button.disabled = false;
  }
};
wordpressForm.onsubmit = async event => {
  event.preventDefault();
  clearTimeout(wordPressProbeTimer);
  const settings = readWordPressForm();
  const revision = wordPressRevision;
  const save = wordpressForm.querySelector('button[type="submit"]');
  if (save.disabled) return;
  save.disabled = true;
  try {
    const verified = !settings.clearPassword && settings.password
      ? await verifyWordPress(settings) : "";
    if (revision !== wordPressRevision) return;
    await send("wordpress", { settings });
    if (revision !== wordPressRevision) return;
    wordpressForm.elements.password.value = "";
    wordpressForm.elements.password.disabled = false;
    wordpressForm.elements.clearPassword.checked = false;
    savedWordPressLoaded = false;
    wordPressProbe = null;
    wordPressInputScope = "";
    await refresh();
    wordPressStatus(settings.clearPassword ? "已清除密码并停用 WordPress 上传" :
      [verified, "已保存 WordPress 设置"].filter(Boolean).join("。"));
  } catch (error) {
    if (revision === wordPressRevision) wordPressStatus(error.message, true);
  } finally {
    save.disabled = false;
  }
};
$("retryWordPress").onclick = invoke(async () => {
  await send("retryWordPress");
  show("已安排重试");
});
browser.runtime.onMessage.addListener(message => {
  if (["planner-changed", "planner-delivery-changed"].includes(message.type)) invoke(refresh)();
});
window.addEventListener("hashchange", () => data && render());
await invoke(refresh)();
