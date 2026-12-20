import { createReadCoordinator, withReadDeadline } from "./read-coordinator.mjs";
import { diaryDefaults, diaryTemplates, diaryText } from "../application/diary-templates.mjs";
import { previewColumns, previewEntries } from "./day-preview.mjs";
import { connectPreviewViewport } from "./preview-viewport.mjs";

const $ = id => document.getElementById(id);
const settingsForm = $("settingsForm");
const wordpressForm = $("wordpressForm");
const diaryForm = $("diaryTemplatesForm");
let diaryFormLoaded = false;
const statusText = $("status");
const taskBody = $("tasks");
let data;
let page = "plan";
let selected = "";
let descending = false;
let serial = 0;
let timer;
let savedSettingsLoaded = false;
let savedSettingsDraft;
let savedWordPressLoaded = false;
let wordPressProbeTimer;
let wordPressRevision = 0;
let wordPressProbe;
let wordPressInputScope;
let filterLoaded = false;
let orderTarget = "";
let previousTarget;
let menuRequest = 0;
let requestedPreviewDay = "";
let reviewToken;
let reviewQueueId;
let reviewContinuation;
let reviewOrder = false;
const seenDecisions = new Set();
let taskDrag;
let orderSaving = false;
let pageClosing = false;
let modelRetryTimer;
let modelFailed = false;
let orderReadAllowed = false;
const MODEL_TIMEOUT = 45000;
window.addEventListener("pagehide", () => {
  pageClosing = true;
  clearTimeout(modelRetryTimer);
  modelReads.cancelPending();
});

async function send(action, values = {}) {
  const request = () => browser.runtime.sendMessage({ type: "planner", action, ...values });
  if (pageClosing) throw Error("任务计划页面已关闭");
  const answer = await (["model", "refreshEvents"].includes(action)
    ? withReadDeadline(request, MODEL_TIMEOUT, "读取日历或等待后台超时，请检查连接后重试")
    : request());
  if (!answer) throw Error("任务计划后台尚未就绪");
  if (answer.error) throw Error(answer.error);
  return answer;
}
function show(message, error = false) {
  statusText.textContent = message;
  statusText.classList.toggle("error", error);
}
const invoke = action => async event => {
  try { await action(event); } catch (error) { if (!pageClosing) show(error.message, true); }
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
      if (command === "cancel-task" && !window.confirm("取消该任务？已确认的未执行时段将释放。")) return;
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
const hideKey = "task-planner.hideDone";
const toggles = [$("hideDone"), $("hideDoneSettings")];
let hideDone = false;
let stale = false;
let deferredRead = false;
let retryReadTimer;
let originalOrder;
try { hideDone = localStorage.getItem(hideKey) === "1"; } catch {}
function syncVisibility(value) {
  hideDone = value;
  for (const control of toggles) control.checked = value;
  if (data) renderTasks();
}
syncVisibility(hideDone);
for (const control of toggles) control.onchange = () => {
  syncVisibility(control.checked);
  try { localStorage.setItem(hideKey, hideDone ? "1" : "0"); }
  catch { show("无法保存隐藏偏好，本次仍有效", true); }
};
window.addEventListener("storage", e => {
  if (e.key === hideKey) syncVisibility(e.newValue === "1");
});
const shelfControls = [$("shelfFilter"), $("shelfFilterSettings")];
const shelfKey = "task-planner.shelfFilter";
let shelfFilter = "all";
try { const value = localStorage.getItem(shelfKey); if (["all","hide","only"].includes(value)) shelfFilter = value; } catch {}
function syncShelfFilter(value) {
  shelfFilter = value;
  for (const control of shelfControls) control.value = value;
  if (data) renderTasks();
}
for (const control of shelfControls) control.onchange = () => {
  syncShelfFilter(control.value);
  try { localStorage.setItem(shelfKey, shelfFilter); } catch { show("无法保存搁置筛选偏好", true); }
};
syncShelfFilter(shelfFilter);
window.addEventListener("storage", e => { if (e.key === shelfKey) syncShelfFilter(e.newValue ?? "all"); });
const taskRows = () => {
  let rows = hideDone ? data.tasks.filter(t => !t.completed && t.status !== "COMPLETED") : data.tasks;
  if (shelfFilter === "hide") rows = rows.filter(task => !task.shelved);
  if (shelfFilter === "only") rows = rows.filter(task => task.shelved);
  return descending ? [...rows].reverse() : rows;
};
function lockTasks() {
  const locked = orderSaving || stale;
  const editing = !$("orderForm").hidden;
  for (const el of [taskBody.closest(".table"), $("up").parentElement, $("filter"), ...toggles, ...shelfControls]) {
    el.inert = locked || editing;
  }
  $("orderForm").inert = locked;
  taskBody.setAttribute("aria-busy", String(locked));
  $("orderNotice").hidden = !locked;
  $("retryOrderRead").hidden = !stale || orderSaving;
  $("orderProgress").hidden = stale && !orderSaving;
}
async function saveOrder(values) {
  if (orderSaving || (stale && values)) return;
  ++menuRequest;
  clearTimeout(retryReadTimer);
  orderSaving = true;
  ++serial;
  lockTasks();
  $("orderProgress").removeAttribute("value");
  $("orderText").textContent = "正在核对任务顺序…";
  let error, result;
  try {
    if (values) result = await send("order", { ...values, hideDone, shelfFilter });
  } catch (e) { error = e; }
  try {
    $("orderForm").hidden = true;
    $("orderProgress").removeAttribute("value");
    $("orderText").textContent = "正在刷新任务列表…";
    deferredRead = false;
    await refresh(true);
    stale = false;
    show(error ? error.message + "。已自动刷新列表" : result?.changed ? "已保存任务顺序" : "已刷新列表", !!error);
  } catch (e) {
    stale = true;
    $("orderText").textContent = "列表刷新失败，已暂停编辑。" + e.message;
    if (values) retryReadTimer = setTimeout(() => {
      if (stale && !orderSaving) saveOrder(null);
    }, 1800);
    if (error) show(error.message, true);
  } finally {
    orderSaving = false;
    lockTasks();
    if (deferredRead && !stale) invoke(refresh)();
  }
  if (!error && !stale && result?.reviewOrder) {
    // The user explicitly changed priority; immediately show the corresponding
    // actual VEVENT changes. Existing confirmation semantics stay intact.
    await openReview(undefined, undefined, true);
  }
}
$("retryOrderRead").onclick = () => saveOrder(null);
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
  const task = rows[index];
  $("shelveTask").disabled = !task || task.completed || task.status === "CANCELLED" || task.key === data.currentWork?.key;
  $("shelveTask").textContent = task?.shelved ? "解除搁置" : "搁置";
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
  if (!$("orderForm").hidden) return;
  if (taskDrag) {
    taskDrag.needsRender = true;
    return;
  }
  const body = taskBody;
  const focused = document.activeElement.closest("#tasks tr")?.dataset.key;
  body.replaceChildren();
  const visible = taskRows();
  for (const task of visible) {
    const title = node("span");
    const check = node("input");
    check.type = "checkbox";
    check.checked = task.completed;
    check.disabled = true;
    check.setAttribute("aria-label", "任务已完成");
    title.append(check, " ", task.title);
    const order = node("span");
    if (!task.readOnly && visible.length > 1) {
      const grip = node("span");
      grip.className = "task-drag-grip";
      grip.draggable = true;
      grip.title = "拖到目标任务上，互换两项的序列号";
      grip.setAttribute("aria-hidden", "true");
      order.append(grip);
    }
    order.append(String(task.effective));
    const inactive = task.completed ? "已完成" : task.status === "CANCELLED" ? "已取消" : "";
    const estimate = format(task.estimate);
    const duration = inactive
      ? inactive + (task.estimate == null ? "" : "（原估时 " + estimate + "）")
      : task.estimate == null ? estimate : "预计 " + estimate;
    const row = appendRow(body, [order, title, (task.shelved ? "搁置 · " : "") + (task.key === data.currentWork?.key ? "实际执行中 · " : "") + task.status, duration, task.calendarName]);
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
      if ([" ", "ArrowUp", "ArrowDown"].includes(event.key)) {
        event.preventDefault();
        const rows = taskRows();
        const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
        select(rows[rows.indexOf(task) + step] || task, true);
      }
    });
    if (task.key === focused) row.focus({ preventScroll: true });
  }
  if (!visible.length) appendRow(body, ["", "没有符合当前条件的任务"]);
  sortDetails();
}

function markTaskDrop(row) {
  if (taskDrag.marked === row) return;
  if (taskDrag.marked) delete taskDrag.marked.dataset.swapTarget;
  taskDrag.marked = row;
  if (row) row.dataset.swapTarget = "true";
}

function finishTaskDrag() {
  if (!taskDrag) return;
  markTaskDrop(null);
  taskDrag.source.classList.remove("task-dragging");
  const { needsRender } = taskDrag;
  taskDrag = null;
  if (needsRender) renderTasks();
}

function taskDropAt(event) {
  if (!taskDrag || taskDrag.descending !== descending) return null;
  const row = event.target.closest("tr[data-key]");
  if (!row || row.parentNode !== taskBody) return null;
  const { rows, from } = taskDrag;
  const anchor = rows.findIndex(task => task.key === row.dataset.key);
  if (anchor < 0) return null;
  if (from === anchor || rows[from].readOnly || rows[anchor].readOnly) return null;
  return { row, anchor };
}

taskBody.addEventListener("dragstart", event => {
  if (!event.target.closest(".task-drag-grip")) return;
  if (orderSaving || stale || !$("orderForm").hidden) {
    event.preventDefault();
    return;
  }
  const source = event.target.closest("tr");
  const rows = taskRows();
  const from = rows.findIndex(task => task.key === source.dataset.key);
  if (from < 0 || rows[from].readOnly) {
    event.preventDefault();
    return;
  }
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("application/x-task-planner-row", rows[from].key);
  const { left, top } = source.getBoundingClientRect();
  event.dataTransfer.setDragImage(source, event.clientX - left, event.clientY - top);
  taskDrag = { source, rows, from, descending };
  select(rows[from]);
  source.classList.add("task-dragging");
});
taskBody.addEventListener("dragover", event => {
  if (!taskDrag) return;
  const drop = taskDropAt(event);
  markTaskDrop(drop?.row ?? null);
  if (!drop) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
});
taskBody.addEventListener("dragleave", event => {
  if (taskDrag && !taskBody.contains(event.relatedTarget)) markTaskDrop(null);
});
taskBody.addEventListener("dragend", finishTaskDrag);
taskBody.addEventListener("drop", invoke(async event => {
  if (!taskDrag) return;
  event.preventDefault();
  const drop = taskDropAt(event);
  const { source, rows, from, descending } = taskDrag;
  finishTaskDrag();
  if (!drop) return;
  const { row, anchor } = drop;
  const snapshot = [rows[from], rows[anchor]]
    .map(task => [task.key, task.effective, task.order]);
  await saveOrder({ key: source.dataset.key, target: row.dataset.key, descending, snapshot });
}));

function renderAgenda() {
  const body = $("agenda");
  body.replaceChildren();
  const native = data.existing.map(event => ({ ...event, type: event.availability ? "可用时段" : "日历事件", open: event }));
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
    const date = calendarTimeFormat({ month: "short", day: "numeric" }).format(event.start * 1000);
    const endDate = calendarTimeFormat({ month: "short", day: "numeric" }).format((event.end - Number(event.allDay ?? false)) * 1000);
    const timing = date === endDate ? date + " " + timeRange(event) :
      event.allDay ? date + " – " + endDate + " 全天" :
        date + " " + t(event.start) + " – " + endDate + " " + t(event.end);
    const row = appendRow(body, [timing, event.type, title, calendar]);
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
  $("agendaTitle").textContent = (data.day === data.lastDay ? data.day : data.day + " 至 " + data.lastDay) + " · 计划时间表";
  if (!rows.length) appendRow(body, ["", "", "当前日期范围尚无排程"]);
  $("unscheduled").replaceChildren(...data.planned.unscheduled.map(entry => node("li", unscheduledText(entry))));
  $("shelvedSummary").textContent = shelfText(data.shelved);
  $("shelvedSummary").hidden = !data.shelved?.length;
}

function markdownText(value) {
  return value.trim().replace(/\s+/gu, " ").replace(/[\\`*_{}\[\]<>|~]/gu, "\\$&");
}

function markdownTable(body) {
  const table = body.closest("table");
  const header = [...table.tHead.rows[0].cells].map(cell => markdownText(cell.textContent));
  const line = values => "| " + values.join(" | ") + " |";
  const rows = [...body.rows].map(row =>
    line(header.map((_, index) => markdownText(row.cells[index]?.textContent ?? ""))));
  return [line(header), line(header.map(() => "---")), ...rows].join("\n");
}

const timelineLength = minutes => "calc(var(--hour-height) * " + minutes / 60 + ")";
// Keep short labels legible at compact scales without forcing a fixed 17-minute grid.
const minimumMinutes = () => Math.min(17, 1200 / previewViewport.pixelsPerHour);
const previewViewport = connectPreviewViewport($("previewScroll"), $("previewResize"), $("expandPreview"), $("previewGrid"));
let selectedPreview = "";
let hourScaleKey;

function selectedProtectedEvent() {
  return data.events.find(event => event.key === (selectedPreview || targetEvent()) && event.protected);
}

function updateReleaseButton() {
  $("releasePlanEvent").hidden = !selectedProtectedEvent();
}

function calendarTimeFormat(options, locale) {
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: data.dayClock.timeZone });
  } catch {
    return new Intl.DateTimeFormat(locale, options);
  }
}

$("previewGrid").addEventListener("scalechange", () => {
  if (data && page === "plan") renderDayPreview();
});
function renderDayPreview() {
  const [start, end] = data.dayClock.values;
  const options = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  const time = calendarTimeFormat(options);
  const dayMinutes = (end - start) / 60;
  const minutes = stamp => Math.min(dayMinutes, Math.max(0, (stamp - start) / 60));
  const scaleKey = JSON.stringify([start, end, data.dayClock.timeZone]);
  if (scaleKey !== hourScaleKey) {
    hourScaleKey = scaleKey;
    const hours = Array.from({ length: Math.ceil(dayMinutes / 60) }, (_, hour) => start + hour * 3600);
    const labels = hours.map(hour => time.format(hour * 1000));
    const offset = calendarTimeFormat({ ...options, timeZoneName: "shortOffset" });
    $("previewHours").replaceChildren(...hours.map((hour, index) => {
      const label = node("div", labels[index]);
      if (labels.indexOf(labels[index]) !== labels.lastIndexOf(labels[index])) {
        const zone = offset.formatToParts(hour * 1000).find(part => part.type === "timeZoneName");
        if (zone) {
          label.title = zone.value;
          label.append(node("small", zone.value));
        }
      }
      const duration = Math.min(60, dayMinutes - index * 60);
      if (duration < 60) label.style.height = timelineLength(duration);
      return label;
    }));
  }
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
    const bottom = Math.min(dayMinutes, Math.max(minutes(event.end), top + minimumMinutes()));
    return { event, top, bottom };
  }).sort((a, b) => a.top - b.top || b.bottom - a.bottom);
  const list = $("previewEvents");
  const allDayList = $("previewAllDayEvents");
  const focused = document.activeElement?.dataset.previewKey;
  const date = $("previewDate");
  date.dateTime = data.previewDay;
  date.textContent = data.previewDay;
  const dateInput = $("previewDateInput");
  dateInput.min = data.day;
  dateInput.max = data.lastDay;
  dateInput.value = data.previewDay;
  $("previewAllDay").hidden = !allDay.length;
  $("previewEmpty").hidden = Boolean(rows.length);
  $("previewEmpty").textContent = showOther ? "这一天没有日历事件。" : "这一天没有当前任务生成或关联的事件。";

  function card(event) {
    const label = event.preview ? "待确认" : event.archived ? "已归档" :
      event.availability ? "可用时段" : event.taskKey ? "已确认 · 受保护" : "";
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
    item.append(node("span", (event.preview ? "预计 · " : event.availability ? "可用 · " : "") + event.title));
    if (!event.allDay) {
      const stamp = node("span", timing);
      stamp.className = "preview-event-time";
      item.append(stamp);
    }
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
      updateReleaseButton();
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
    item.style.top = timelineLength(top);
    item.style.height = timelineLength(bottom - top);
    item.style.insetInlineStart = 100 * column / columns + "%";
    item.style.width = "calc(" + 100 / columns + "% - 2px)";
    return item;
  }));
  const today = data.now >= start && data.now < end;
  const currentMinute = minutes(data.now);
  if (today) {
    const marker = node("div");
    marker.className = "preview-now";
    marker.style.top = timelineLength(currentMinute);
    marker.setAttribute("aria-hidden", "true");
    list.append(marker);
  }
  const target = timed.find(row => row.event.key === targetEvent());
  previewViewport.layout(data.previewDay, today ? currentMinute : timed[0]?.top ?? 8 * 60, target);
  updateReleaseButton();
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
  for (const item of document.querySelectorAll("nav button[data-page]")) {
    $(item.dataset.page).hidden = item.dataset.page !== name;
    if (item.dataset.page === name) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  updateSettingsDirty();
}
function renderHistory() {
  const body = $("archives");
  body.replaceChildren();
  const states = { blocked: "待处理", sent: "已上传", pending: data.wordpress.enabled ? "等待上传" : "未启用", unconfirmed: "未确认执行" };
  for (const entry of data.history) {
    const title = entry.title + (entry.sourceMissing && data.settings.deletedSource === "show" ? " · 源任务已删除" : "");
    const completion = entry.completedAt === undefined ? "" :
      " · " + (entry.completionOrigin === "task" ? "实际完成 " : "检测到完成 ") +
      calendarTimeFormat({ dateStyle: "short", timeStyle: "medium" }).format(entry.completedAt * 1000);
    const cancellation = entry.releasedAt === undefined ? "" :
      " · 释放于 " + calendarTimeFormat({ dateStyle: "short", timeStyle: "medium" }).format(entry.releasedAt * 1000);
    const key = JSON.stringify([entry.calendarId, entry.id, ""]);
    let protection = "";
    if (entry.protected) {
      protection = node("button", "解除保护");
      protection.type = "button";
      protection.onclick = invoke(() => removeEventProtection({ title: entry.title, key }, protection));
    }
    const row = appendRow(body, [entry.day, timeRange(entry), title, entry.reason + completion + cancellation + (entry.actualStart != null ? " · 实际 " + t(entry.actualStart) + " – " + (entry.actualEnd == null ? "计时中" : t(entry.actualEnd)) + " · 累计 " + format(entry.actualDuration) : entry.actualDuration === 0 ? " · 未确认开始，未计时" : ""),
      (states[entry.upload] || entry.upload) + (entry.uploadError ? " · " + entry.uploadError : ""), protection]);
    if (targetEvent() === key) {
      row.setAttribute("aria-selected", "true");
      row.scrollIntoView({ block: "nearest" });
    }
  }
  if (!data.history.length) appendRow(body, ["", "", "暂无归档"]);
}
const attentionCards = new Map();

function showAttention() {
  if (!data?.decisions.length && !data?.queued.length && !data?.currentWork && !data?.startRequests?.length) return;
  activatePage("plan");
  render();
  $(data.startRequests?.length || data.currentWork ? "executionTitle" : "slotDecisionsTitle").focus();
}

function renderSlotDecisions() {
  const entries = [...data.decisions, ...data.queued.map(item => ({ ...item, queued: true }))];
  $("showAttention").hidden = !entries.length && !data.currentWork && !data.startRequests?.length;
  const pending = data.decisions.length + data.queued.length + (data.startRequests?.length ?? 0);
  const running = Boolean(data.currentWork);
  $("slotDecisionsTitle").textContent = running
    ? (pending ? "计划正在开展 · 待确认与续排" : "计划正在开展") : "待确认与续排";
  $("showAttention").textContent = pending ? `待处理（${pending}）` : "计划正在开展";
  $("slotDecisions").hidden = !entries.length;
  const ids = new Set(entries.map(item => item.id));
  for (const [id, card] of attentionCards) {
    if (!ids.has(id)) {
      if (card.form.contains(document.activeElement)) $("slotDecisionsTitle").focus();
      card.form.remove();
      attentionCards.delete(id);
    }
  }
  for (const entry of entries) {
    let card = attentionCards.get(entry.id);
    if (!card || card.entry.queued !== entry.queued || card.entry.early !== entry.early || Boolean(card.entry.remainingBooked) !== Boolean(entry.remainingBooked)) {
      const replacement = makeAttentionCard(entry);
      if (card?.entry.queued && !entry.queued) replacement.duration.value = Math.ceil(card.entry.seconds / 60);
      if (card) card.form.replaceWith(replacement.form);
      else $("slotDecisionRows").append(replacement.form);
      attentionCards.set(entry.id, replacement);
      card = replacement;
    }
    card.entry = entry;
    card.question.textContent = entry.queued ? `「${entry.title}」已排队 · 剩余 ${format(entry.seconds)}` :
      entry.early ? `「${entry.title}」正在进行` : `「${entry.title}」的计划时段已结束。任务做完了吗？`;
    card.buttons.complete.disabled = card.busy || entry.readOnly;
    card.buttons.complete.title = entry.readOnly ? "源任务只读" : "";
    if (entry.queued) card.buttons.unqueue.hidden = entry.bookedSeconds !== 0;
    if (entry.remainingBooked && !entry.queued && !entry.early) {
      card.hint.textContent = `已有后续排程，剩余约 ${format(entry.remainingBooked)}。如果还没做完，可以保留原计划。`;
    } else if (!entry.queued && !entry.early) {
      const limit = data.extensionMinutes;
      card.hint.textContent = limit ? `当前连续空档约 ${limit} 分钟。继续做须预览并确认时段。` :
        "继续做可预览后续任务的顺延。";
      card.buttons.extend.disabled = card.busy;
    }
  }
}
function makeAttentionCard(entry) {
  const form = node("form");
  form.className = "attention-card";
  const question = node("p");
  const hint = node("p");
  const status = node("p");
  status.setAttribute("role", "status");
  const controls = node("div");
  controls.className = "toolbar";
  const duration = node("input");
  duration.type = "number";
  duration.min = "1";
  duration.step = "1";
  duration.required = true;
  const actions = entry.queued ? [["preview", "预览续排"], ["complete", "完成任务"], ["unqueue", "撤回排队"]] :
    entry.early ? [["complete", "提前完成"]] : entry.remainingBooked ? [["complete", "完成任务"], ["scheduled", "按原计划继续"]] :
      [["complete", "完成任务"], ["extend", "继续做"], ["requeue", "重新排队"]];
  const buttons = {};
  const card = { entry, form, question, hint, status, buttons, duration, busy: false };
  async function submit(choice) {
    if (card.busy || (["extend", "requeue"].includes(choice) && !duration.reportValidity())) return;
    card.busy = true;
    status.classList.remove("error");
    status.textContent = choice === "preview" ? "正在查找可用时段…" : "正在处理…";
    for (const button of Object.values(buttons)) button.disabled = true;
    duration.disabled = true;
    try {
      if (choice === "extend") {
        await openReview(undefined, { id: card.entry.id, seconds: duration.valueAsNumber * 60 });
      } else if (choice === "preview") {
        if (!await openReview(card.entry.id)) {
          status.textContent = "当前时段排不下，剩余时间已保留。";
          return;
        }
      } else {
        const { planError } = await send("slotDecision", {
          id: card.entry.id, choice, seconds: duration.valueAsNumber * 60,
        });
        await refresh();
        if (planError) show(planError, true);
        else if (choice === "requeue") {
          const next = attentionCards.get(card.entry.id);
          next?.buttons.preview.focus();
          if (!await openReview(card.entry.id) && next) next.status.textContent = "当前时段排不下，剩余时间已保留。";
        } else if (choice === "unqueue") {
          attentionCards.get(card.entry.id)?.duration.focus({ preventScroll: true });
          show("已撤回排队，原任务仍待确认");
        } else {
          show(choice === "complete" ? "任务已完成" : choice === "scheduled" ? "已保留原续做时段" : "延时时段已写入日历");
        }
      }
      status.textContent = "";
    } catch (error) {
      const current = attentionCards.get(card.entry.id) ?? card;
      current.status.textContent = error.message;
      current.status.classList.add("error");
    } finally {
      card.busy = false;
      duration.disabled = false;
      for (const button of Object.values(buttons)) button.disabled = false;
      renderSlotDecisions();
    }
  }
  for (const [choice, title] of actions) {
    const button = node("button", title);
    button.type = "button";
    button.dataset.choice = choice;
    button.onclick = () => submit(choice);
    buttons[choice] = button;
    controls.append(button);
  }
  const label = node("label", "剩余时间（分钟） ");
  label.append(duration);
  form.onsubmit = event => {
    event.preventDefault();
    if (!entry.queued && !entry.early && !entry.remainingBooked) submit("requeue");
  };
  form.append(question);
  if (!entry.queued && !entry.early) {
    if (!entry.remainingBooked) form.append(label);
    form.append(hint);
  }
  form.append(controls, status);
  return card;
}
$("showAttention").onclick = showAttention;

function render() {
  const target = targetEvent();
  if (target !== previousTarget) {
    previousTarget = target;
    if (target && data.history.some(row => target === JSON.stringify([row.calendarId, row.id, ""]))) {
      activatePage("history");
    } else if (target) activatePage("plan");
  }
  if (!filterLoaded) loadFilter(data.filter);
  renderPlanGuidance();
  $("retryPlan").hidden = !data.planError;
  $("restorePlan").hidden = !/外部|其他客户端/.test(data.planError);
  $("planError").textContent = data.planError;
  $("planError").hidden = !data.planError;
  const syncStatus = $("planSyncStatus");
  syncStatus.textContent = data.planError ? "日历更新失败。已保存的设置会保留。" + data.planError : "";
  syncStatus.classList.toggle("error", Boolean(data.planError));
  renderSlotDecisions();
  renderExecution();
  renderShelvedSettings();
  if (page === "plan") { renderTasks(); renderDayPreview(); renderAgenda(); }
  if (page === "history") renderHistory();
  if (page === "settings") {
    if (!savedSettingsLoaded) loadSettings();
    else {
      loadAvailabilityCalendar(settingsForm.elements.availabilityCalendar.value);
      loadBusyExemptCalendars(busyExemptSelection());
    }
  }
  if (page === "settings") {
    if (!savedWordPressLoaded) loadWordPress();
    wordpressForm.elements.password.placeholder = data.wordpress.configured ? "已保存，留空保留" : "";
    if (data.wordpress.storageError) wordPressStatus(data.wordpress.storageError, true);
  }
}
function modelStatus(message, error = false, pending = false) {
  $("modelNotice").hidden = !message;
  $("modelStatus").textContent = message;
  $("modelStatus").classList.toggle("error", error);
  $("retryModel").hidden = !error;
  $("retryModel").disabled = pending;
  $("retryModelCalendars").hidden = !error;
  $("retryModelCalendars").disabled = pending;
  // Keep the last snapshot visible, but do not allow edits against a failed
  // snapshot or submit default values while the first model is loading.
  for (const id of ["plan", "settings", "history"]) $(id).inert = !data || modelFailed;
}
async function readModel() {
  if (pageClosing) return;
  if (orderSaving && !orderReadAllowed) { deferredRead = true; return; }
  const seq = ++serial;
  const result = await send("model", { previewDay: requestedPreviewDay });
  if (pageClosing || seq !== serial) return;
  const previous = data;
  data = result;
  try { render(); } catch (error) { data = previous; throw error; }
  modelFailed = false;
  modelStatus("");
  if (stale && !orderSaving) { stale = false; lockTasks(); }
  const due = new Set([...data.decisions.map(entry => "end:" + entry.id), ...(data.startRequests ?? []).filter(item => !item.resume).map(entry => "start:" + entry.id)]);
  for (const id of seenDecisions) if (!due.has(id)) seenDecisions.delete(id);
  if (!orderSaving && !reviewDialog.open && [...due].some(id => !seenDecisions.has(id))) {
    for (const id of due) seenDecisions.add(id);
    showAttention();
  }
}
const modelReads = createReadCoordinator(readModel);
async function refresh(force = false) {
  if (pageClosing) return;
  if (orderSaving && force !== true) { deferredRead = true; return; }
  clearTimeout(modelRetryTimer);
  if (!data || modelFailed) modelStatus("正在读取任务和日历…", modelFailed, true);
  try {
    // A model sent before the order write must not unlock the new list.
    if (force) {
      modelReads.cancelPending();
      await modelReads.idle().catch(() => {});
      orderReadAllowed = true;
    }
    try { await modelReads.request(); }
    finally { if (force) orderReadAllowed = false; }
  } catch (error) {
    if (pageClosing) return;
    modelFailed = true;
    modelStatus((data ? "读取失败，保留上次快照并暂停编辑。" : "任务计划加载失败。") + error.message, true);
    clearTimeout(modelRetryTimer);
    modelRetryTimer = setTimeout(() => { if (!pageClosing && !orderSaving) refresh().catch(() => {}); }, 15000);
    throw error;
  }
}
$("retryModel").onclick = () => refresh().catch(() => {});
$("retryModelCalendars").onclick = async () => {
  if (pageClosing || orderSaving) return;
  clearTimeout(modelRetryTimer);
  modelStatus("正在刷新日历…", true, true);
  try {
    const { failures } = await send("refreshEvents");
    if (failures.length) throw Error(failures.join("；"));
    await refresh();
  } catch (error) {
    if (!pageClosing) {
      modelFailed = true;
      modelStatus("刷新失败：" + error.message, true);
      clearTimeout(modelRetryTimer);
      modelRetryTimer = setTimeout(() => refresh().catch(() => {}), 15000);
    }
  }
};
async function publishFilter() {
  const checks = [...$("filterCalendars").querySelectorAll("input")];
  const calendarIds = checks.every(check => check.checked) ? null : checks.filter(check => check.checked).map(check => check.value);
  await send("filter", { filter: { mode: $("mode").value, text: $("search").value, calendarIds, descending } });
  await refresh();
}
function addWindow(window = { day: data.day, start: "", end: "" }) {
  const row = node("div");
  row.className = "window";
  for (const [key, title] of [["day", "日期（留空为当天）"], ["start", "开始"], ["end", "结束"]]) {
    const label = node("label", title + " ");
    const input = node("input");
    input.type = key === "day" ? "date" : "time";
    input.value = window[key] === "24:00" ? "00:00" : window[key] || "";
    input.dataset.bound = key;
    label.append(input);
    row.append(label);
  }
  const remove = node("button", "移除时间段");
  remove.type = "button";
  remove.onclick = () => { row.remove(); updateSettingsDirty(); };
  row.append(remove);
  $("windows").append(row);
}
function loadAvailabilityCalendar(selected) {
  const select = settingsForm.elements.availabilityCalendar;
  const options = [["", "手动填写时段"], ...data.calendars.filter(calendar => calendar.supportsEvents)
    .map(calendar => [calendar.id, calendar.name])];
  if (selected && !options.some(([id]) => id === selected)) {
    options.push([selected, "原可用时段日历（暂不可用）"]);
  }
  if (options.length !== select.options.length || options.some(([id, name], index) =>
    select.options[index].value !== id || select.options[index].text !== name)) {
    select.replaceChildren(...options.map(([id, name]) => new Option(name, id)));
  }
  select.value = selected;
  $("manualWindows").hidden = Boolean(selected);
}

function busyExemptSelection() {
  return [...$("busyExemptCalendars").querySelectorAll("input:checked")].map(input => input.value).sort();
}

function loadBusyExemptCalendars(selected) {
  const calendars = new Map(data.calendars.filter(calendar => calendar.supportsEvents)
    .map(calendar => [calendar.id, calendar.name]));
  for (const id of selected) {
    if (!calendars.has(id)) calendars.set(id, "日历暂不可用（" + id + "）");
  }
  const list = $("busyExemptCalendars");
  list.replaceChildren();
  if (!calendars.size) list.append(node("p", "暂无支持事件的日历"));
  for (const [id, name] of calendars) {
    const label = node("label");
    const check = node("input");
    check.type = "checkbox";
    check.value = id;
    check.checked = selected.includes(id);
    label.append(check, " " + name);
    const row = node("div");
    row.append(label);
    list.append(row);
  }
}

function loadSettings(settings = data.settings) {
  const select = settingsForm.elements.target;
  select.replaceChildren(new Option("请选择", ""), ...data.calendars.filter(c => c.writable)
    .map(c => new Option(c.name, c.id)));
  if (settings.target && ![...select.options].some(option => option.value === settings.target)) {
    const name = data.calendars.find(calendar => calendar.id === settings.target)?.name ?? "原目标日历";
    select.add(new Option(name + "（暂不可写）", settings.target));
  }
  loadAvailabilityCalendar(settings.availabilityCalendar);
  loadBusyExemptCalendars(settings.busyExemptCalendarIds);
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
  savedSettingsDraft = settingsDraft();
  updateSettingsDirty();
}

function settingsDraft() {
  const controls = [...settingsForm.querySelectorAll("input, select")]
    .filter(input => !$("busyExemptCalendars").contains(input))
    .map(input => input.type === "checkbox" ? input.checked : input.value);
  return JSON.stringify([controls, busyExemptSelection()]);
}

function updateSettingsDirty() {
  const dirty = savedSettingsDraft !== undefined && settingsDraft() !== savedSettingsDraft;
  $("planSettingsDirty").textContent = dirty ? "有未保存的修改" : "";
  $("unsavedSettings").hidden = !dirty || page === "settings";
  return dirty;
}

function unscheduledText(entry) {
  const title = entry.task.title + (entry.task.effective ? `（排序号 ${entry.task.effective}）` : "");
  if (entry.seconds === null) return title + " · 待补预计耗时";
  const detail = entry.diagnostic;
  if (!detail) return title + " · 剩余 " + format(entry.seconds);
  const stamp = calendarTimeFormat({ month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const date = value => stamp.format(value * 1000);
  const longest = detail.longest;
  const gap = longest ? `最长空档 ${format(longest.end - longest.start)}（${date(longest.start)}–${date(longest.end)}）` : "";
  const reasons = {
    unavailable: "可用时段日历暂时读不到",
    noWindows: "排程日期内未读取到可用时段",
    elapsed: "配置的可用时段均已结束",
    skipped: "剩余时段已开始，被「跳过已经开始的可用时段」设置排除",
    taskStart: `任务最早从 ${date(detail.earliest)} 开始，此后没有可用时段`,
    occupied: "扣除占用的日历事件和已排任务后，没有空档",
    continuous: `此排程方式需要一段连续时间，${gap}`,
    insufficient: `剩余空档合计 ${format(detail.total)}，${gap}`,
    splitRules: `剩余空档合计 ${format(detail.total)}，${gap}。当前最短分段为 ${format(detail.minimum)}，可检查拆分和末段设置`,
    order: `按当前顺序排程后仍有剩余。可检查任务顺序和剩余时间处理方式。${gap}`,
  };
  return `${title} · 尚需 ${format(entry.seconds)}。按 ${date(detail.now)} 起算，${reasons[detail.reason]}。`;
}


function shelfText(entries = []) {
  if (!entries.length) return "";
  const known = entries.filter(item => Number.isSafeInteger(item.seconds));
  const total = known.reduce((sum, item) => sum + item.seconds, 0);
  return `因搁置而排除 ${entries.length} 项（原符合任务筛选），预计合计 ${format(total)}` +
    (known.length < entries.length ? `，另有 ${entries.length - known.length} 项未填写耗时` : "") +
    "：" + entries.map(item => item.title + "（" + format(item.seconds ?? null) + "）").join("、");
}
let executionBusy = false;
let executionSignature;
async function changeShelf(identity, value) {
  if (executionBusy || orderSaving || stale || modelFailed) return;
  if (value && !window.confirm(`搁置「${identity.title}」？该任务将退出排程，已安排但未执行的时段将释放，任务本身保留。`)) return;
  executionBusy = true;
  try {
    const result = await send("setShelved", { identity, value });
    await refresh();
    show(result.planError ? "状态已保存，日历释放待重试：" + result.planError : value ? "已搁置" : "已解除搁置，请重新预览计划", Boolean(result.planError));
  } finally { executionBusy = false; }
}
$("shelveTask").onclick = invoke(() => {
  const task = data.tasks.find(task => task.key === selected);
  if (task) return changeShelf(task, !task.shelved);
});
function actionButton(label, handler, disabled = false) {
  const button = node("button", label);
  button.type = "button";
  button.disabled = disabled;
  button.onclick = invoke(async () => {
    if (executionBusy || orderSaving || stale || modelFailed) return;
    button.disabled = true;
    try { await handler(); } finally { if (button.isConnected) button.disabled = disabled; }
  });
  return button;
}
async function executionAction(action, id) {
  executionBusy = true;
  try {
    const result = await send(action, { id });
    await refresh();
    show(result.planError || ({ startWork: "已确认实际开始", stopWork: "已停止计时", completeWork: "已完成任务", cancelWork: "已取消任务", dismissStart: "本时段不会开始计时" }[action]), Boolean(result.planError));
  } finally { executionBusy = false; }
}
function renderExecution() {
  const work = data.currentWork;
  const requests = data.startRequests ?? [];
  $("executionPanel").hidden = !work && !requests.length;
  const signature = JSON.stringify([work, requests]);
  if (signature === executionSignature) return;
  executionSignature = signature;
  const current = $("currentWorkPanel");
  current.replaceChildren();
  if (work) {
    const card = node("div");
    card.className = "attention-card";
    const duration = node("strong");
    duration.id = "workElapsed";
    card.append(node("p", `「${work.title}」实际执行中 · 实际开始 ${t(work.startedAt)} · 原定结束 ${t(work.plannedEnd)}`), duration);
    const controls = node("div"); controls.className = "toolbar";
    controls.append(actionButton("停止计时", () => executionAction("stopWork", work.id)),
      actionButton("完成任务", () => executionAction("completeWork", work.id), work.readOnly),
      actionButton("取消任务", () => {
        if (window.confirm("取消当前任务并停止计时？")) return executionAction("cancelWork", work.id);
      }, work.readOnly));
    card.append(controls); current.append(card);
  }
  const rows = $("startRequests");
  rows.replaceChildren();
  for (const request of requests) {
    const card = node("div"); card.className = "attention-card";
    card.append(node("p", `「${request.title}」计划 ${t(request.start)} – ${t(request.end)}。` +
      (request.resume ? " 已停止计时，累计实际用时 " + format(request.actualDuration) + "。" : " 尚未计时。")));
    const controls = node("div"); controls.className = "toolbar";
    controls.append(actionButton(request.resume ? "确认恢复计时" : "确认开始并计时", () => executionAction("startWork", request.id), request.blocked),
      actionButton("本时段不开始", () => executionAction("dismissStart", request.id)));
    const task = data.tasks.find(task => task.key === request.key);
    if (task) controls.append(actionButton("搁置任务", () => changeShelf(task, true)));
    if (request.blocked) card.append(node("p", "已有任务正在计时，请先停止或完成。"));
    card.append(controls); rows.append(card);
  }
  updateWorkElapsed();
}
function updateWorkElapsed() {
  const target = $("workElapsed"), work = data?.currentWork;
  if (target && work) target.textContent = "累计实际用时 " + format(work.actualDuration + Math.max(0, Math.floor(Date.now() / 1000) - work.startedAt));
}
const executionTick = setInterval(updateWorkElapsed, 1000);
window.addEventListener("pagehide", () => clearInterval(executionTick));
function renderShelvedSettings() {
  const container = $("shelvedSettingsList");
  const rows = data.shelvedAll ?? [];
  container.replaceChildren();
  if (!rows.length) container.append(node("p", "暂无搁置任务"));
  for (const entry of rows) {
    const row = node("div"); row.className = "toolbar";
    row.append(node("span", entry.title || entry.key), actionButton("解除搁置", () =>
      changeShelf({ ...entry.ref, key: entry.key, title: entry.title }, false)));
    container.append(row);
  }
}

function renderPlanGuidance() {
  const { settings, planned, planFilter, filter } = data;
  const reasons = [];
  if (!settings.enabled) reasons.push("未启用计划日历事件");
  if (!settings.target) reasons.push("未选择目标日历");
  if (!settings.availabilityCalendar && !settings.windows.length) reasons.push("未设置可用时段");
  const missing = planned.unscheduled.filter(entry => entry.seconds === null).length;
  if (missing) reasons.push(`${missing} 项任务待补预计耗时。可打开任务填写，或在设置中填写默认分钟数`);
  const remaining = planned.unscheduled.length - missing;
  if (remaining) reasons.push(`${remaining} 项任务的时长未能全部排入所选日期的空档`);
  const noUpcoming = settings.enabled && Boolean(settings.availabilityCalendar || settings.windows.length) &&
    !data.hasUpcomingWindows;
  if (noUpcoming) {
    reasons.push("排程起算时间之后没有符合设置的可用时段");
  } else if (remaining && !data.hasFreeWindows) {
    reasons.push("可用时段已被日历事件或已排任务占用");
  }
  if (data.eligibleCount === 0) reasons.push("当前筛选没有可排程的未完成任务");
  if (planFilter && JSON.stringify(planFilter) !== JSON.stringify(filter)) {
    reasons.push("当前筛选和已应用的排程筛选不同。预览并确认后应用");
  }
  if (data.planSettingsPending) reasons.push("已保存的新设置将用于下一次确认");
  if (data.pendingPlanChange) reasons.unshift("计划有变化，请预览并确认");
  $("planGuidance").hidden = !reasons.length;
  $("planGuidanceText").textContent = reasons.join("。") + (reasons.length ? "。" : "");
  $("openPlanSettings").hidden = !missing && !noUpcoming && settings.enabled && Boolean(settings.target) &&
    Boolean(settings.availabilityCalendar || settings.windows.length);
}
function previewDiaryTemplates() {
  const templates = diaryTemplates(Object.fromEntries(new FormData(diaryForm)));
  const sample = { title: "Anki", start: 18000, end: 21600 };
  $("diaryTemplatePreview").textContent = [
    { action: "complete" },
    { action: "complete", earlyEnd: 20700 },
    { action: "extend", seconds: 1200, slots: [{ start: 21600, end: 22800 }] },
    { action: "requeue", seconds: 1200 },
  ].map(decision => diaryText(templates, sample, decision, "UTC")).join("\n\n");
}
function loadDiaryTemplates(templates) {
  for (const [key, text] of Object.entries(templates)) diaryForm.elements[key].value = text;
  diaryFormLoaded = true;
  previewDiaryTemplates();
}
diaryForm.oninput = previewDiaryTemplates;
diaryForm.onsubmit = invoke(async event => {
  event.preventDefault();
  const result = await send("diaryTemplates", { templates: Object.fromEntries(new FormData(diaryForm)) });
  loadDiaryTemplates(result.templates);
  show("已保存日志模板");
});
$("resetDiaryTemplates").onclick = () => loadDiaryTemplates(diaryDefaults);

function loadWordPress() {
  if (!diaryFormLoaded) loadDiaryTemplates(data.wordpress.templates);
  wordpressForm.elements.enabled.checked = data.wordpress.enabled;
  wordpressForm.elements.site.value = data.wordpress.site;
  wordpressForm.elements.user.value = data.wordpress.user;
  savedWordPressLoaded = true;
}

for (const button of document.querySelectorAll("nav button[data-page]")) button.onclick = () => {
  activatePage(button.dataset.page);
  if (data) render();
};
for (const id of ["openPlanSettings", "returnToSettings"]) $(id).onclick = () => {
  activatePage("settings");
  if (data) render();
  $("savePlanSettings").focus();
};
settingsForm.addEventListener("input", () => {
  formStatus("planSettingsStatus", "");
  updateSettingsDirty();
});
settingsForm.addEventListener("change", updateSettingsDirty);
window.addEventListener("beforeunload", event => {
  if (updateSettingsDirty()) {
    event.preventDefault();
    event.returnValue = true;
  }
});
$("allPreviewEvents").onchange = () => { if (data) renderDayPreview(); };
$("previewDateInput").onchange = invoke(async event => {
  requestedPreviewDay = event.target.value;
  await refresh();
});
$("filter").onsubmit = event => event.preventDefault();
$("mode").onchange = invoke(publishFilter);
$("search").oninput = () => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    invoke(publishFilter)();
  }, 180);
};
$("native").onclick = invoke(async () => {
  const filter = { ...await send("nativeFilter"), descending };
  loadFilter(filter);
  await send("filter", { filter });
  show("已复制 Thunderbird 当前筛选");
  await refresh();
});
function reviewEvent(event) {
  if (!event) return "—";
  const eventDate = calendarTimeFormat({ month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const alarms = (event.alarms ?? []).map(lead => lead ? `提前 ${lead / 60} 分钟` : "开始时").join("、");
  return [event.title, "开始 " + eventDate.format(event.start * 1000) + "\n结束 " + eventDate.format(event.end * 1000), alarms ? "提醒 " + alarms : "无提醒"].join("\n");
}
const reviewDialog = $("planReview");
const confirmButton = $("confirmPlan");
const closeReview = $("closePlanReview");
const refreshReview = $("refreshPlanReview");
closeReview.onclick = () => reviewDialog.close();
reviewDialog.addEventListener("close", () => {
  if (reviewDialog.open) return;
  const token = reviewToken;
  reviewToken = undefined;
  reviewQueueId = undefined;
  reviewContinuation = undefined;
  reviewOrder = false;
  if (token) send("discardReview", { token }).catch(() => {});
  invoke(refresh)();
});
refreshReview.onclick = invoke(async () => {
  const queueId = reviewQueueId;
  const continuation = reviewContinuation;
  const order = reviewOrder;
  reviewDialog.close();
  if (queueId || continuation || order) await openReview(queueId, continuation, order);
  else $("generatePlan").click();
});
async function removeEventProtection(item, button) {
  if (!item || !window.confirm(`解除「${item.title}」的保护？任务计划将停止管理此事件。事件和提醒会保留，可在 Thunderbird 编辑或删除。`)) return;
  button.disabled = true;
  try {
    const { warning } = await send("releasePlanEvent", { key: item.key });
    await refresh();
    show(warning || "已解除保护，可在 Thunderbird 编辑或删除。", Boolean(warning));
  } finally {
    button.disabled = false;
  }
}
$("releasePlanEvent").onclick = invoke(event => removeEventProtection(selectedProtectedEvent(), event.currentTarget));
reviewDialog.addEventListener("cancel", event => {
  if (closeReview.disabled) event.preventDefault();
});
$("generatePlan").onclick = invoke(async event => {
  if (updateSettingsDirty()) throw Error("请先保存修改过的计划设置，再预览计划");
  const button = event.currentTarget;
  button.disabled = true;
  try {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      await publishFilter();
    }
    await openReview();
  } finally {
    button.disabled = false;
  }
});
async function openReview(queueId, continuation, order = false) {
  if (reviewDialog.open) return;
  const draft = continuation ? await send("reviewContinue", continuation) :
    queueId ? await send("reviewQueue", { id: queueId }) : await send("reviewPlan", { orderReview: order });
  const details = draft.unscheduledDetails.map(unscheduledText);
  $("planReviewShelved").textContent = shelfText(draft.shelved);
  $("planReviewShelved").hidden = !draft.shelved?.length;
  if (!draft.changes.length && !draft.shelved?.length) {
    const message = queueId ? "当前可用时段排不下，任务仍在队列中。腾出时段后可再次预览。" :
      draft.unscheduled ? "没有需要写入的变更。请查看未排入的任务。" : "没有需要写入的变更。";
    show(details.length && !queueId ? details.join("\n") : message);
    return;
  }
  $("planReviewUnscheduled").replaceChildren(...details.map(detail => node("li", detail)));
  const actions = { create: "新增", update: "顺延或调整", shorten: "保留前段，余下顺延", cancel: "取消并移除提醒", remove: "删除" };
  const rows = $("planReviewRows");
  rows.replaceChildren();
  for (const change of draft.changes) appendRow(rows, [actions[change.action], reviewEvent(change.before), reviewEvent(change.after)]);
  reviewToken = draft.token;
  reviewQueueId = queueId;
  reviewContinuation = continuation;
  reviewOrder = order;
  confirmButton.disabled = !draft.changes.length;
  refreshReview.hidden = true;
  formStatus("planReviewStatus", "");
  $("planReviewTitle").textContent = continuation ? "继续做并顺延后续任务" : queueId ? "确认任务续排" : order ? "确认排序后的日历变更" : "确认日历变更";
  $("planReviewSummary").textContent = (continuation ?
    `确认后会把续做时段及顺延结果写入 ${draft.calendar}。` : queueId ? `将续排时段写入 ${draft.calendar}。` : `目标日历：${draft.calendar}。确认后才写入、设置提醒并保护本批新增事件。`) +
    (draft.unscheduled ? queueId ? "放不下的部分会留在队列中。" : `还有 ${draft.unscheduled} 项任务有未排入部分。` : "");
  show("");
  reviewDialog.showModal();
  return true;
}
confirmButton.onclick = async () => {
  confirmButton.disabled = closeReview.disabled = true;
  formStatus("planReviewStatus", "正在写入并回读日历…");
  try {
    const { result, planError } = await send("confirmPlan", { token: reviewToken });
    if (planError) throw Error("写入未全部完成。请返回核对计划与日历后重新预览。" + planError);
    reviewDialog.close();
    await refresh();
    show("已确认并同步日历变更。" +
      (result.unscheduled ? `还有 ${result.unscheduled} 项任务有未排入部分。` : ""));
  } catch (error) {
    if (reviewDialog.open) {
      formStatus("planReviewStatus", error.message, true);
      refreshReview.hidden = false;
    }
    else show(error.message, true);
    await refresh().catch(() => {});
  } finally {
    closeReview.disabled = false;
    if (reviewDialog.open) closeReview.focus();
  }
};
$("copyPlan").onclick = invoke(async () => {
  if (!data) throw Error("任务计划尚未加载");
  const skipped = [...$("unscheduled").children].map(item => "- " + markdownText(item.textContent));
  const sections = [
    "# " + markdownText($("agendaTitle").textContent),
    markdownText($("planGuidanceText").textContent),
    markdownTable($("agenda")),
    skipped.join("\n"),
    "## 任务\n\n" + markdownTable($("tasks")),
  ];
  if (data.planError) sections.push("日历更新失败 · " + markdownText(data.planError));
  await navigator.clipboard.writeText(sections.filter(Boolean).join("\n\n") + "\n");
  show("已复制任务计划的 Markdown");
});
$("sort").onclick = invoke(async () => {
  descending = !descending;
  await publishFilter();
});
async function moveTask(key, move) {
  const rows = taskRows();
  const i = rows.findIndex(t => t.key === key);
  const j = i + move;
  if (i < 0 || !rows[j]) return;
  const snapshot = [rows[i], rows[j]].map(t => [t.key,t.effective,t.order]);
  await saveOrder({ key, target: rows[j].key, descending, snapshot });
}
for (const [id, move] of [["up", -1], ["down", 1]]) $(id).onclick = invoke(() => moveTask(selected, move));
$("openTask").onclick = invoke(() => send("openItem", { identity: taskSelected() }));
function editOrder(task) {
  if (!task || orderSaving || stale) return;
  originalOrder = [task.key, task.effective, task.order];
  orderTarget = task.key;
  $("orderValue").value = task.order ?? "";
  $("orderForm").hidden = false;
  lockTasks();
  $("orderValue").focus();
}
$("orderEdit").onclick = () => editOrder(taskSelected());
$("closeOrder").onclick = () => { $("orderForm").hidden = true; lockTasks(); renderTasks(); };
$("orderForm").onsubmit = invoke(async event => {
  event.preventDefault();
  const value = $("orderValue").value === "" ? null : Number($("orderValue").value);
  await saveOrder({ key: orderTarget, value, original: originalOrder });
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
$("addWindow").onclick = () => { addWindow(); updateSettingsDirty(); };
settingsForm.elements.availabilityCalendar.onchange = event => {
  $("manualWindows").hidden = Boolean(event.target.value);
};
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
  for (const check of settingsForm.querySelectorAll('input[type="checkbox"][name]')) fields[check.name] = check.checked;
  fields.busyExemptCalendarIds = busyExemptSelection();
  for (const key of ["minimum", "fallback"]) fields[key] = fields[key] === "" ? null : Math.round(Number(fields[key]) * 60);
  fields.leads = fields.leads.trim().split(/[\s,，、]+/u).map(value =>
    /^\d+(?:\.\d+)?$/.test(value) ? Math.round(Number(value) * 60) : NaN);
  fields.windows = fields.availabilityCalendar ? data.settings.windows : [...$("windows").children].flatMap(row => {
    const [day, start, end] = [...row.querySelectorAll("input")].map(input => input.value);
    return start || end ? [{ day, start, end: end === "00:00" ? "24:00" : end }] : [];
  });
  save.disabled = true;
  for (const group of settingsForm.querySelectorAll("fieldset")) group.disabled = true;
  formStatus("planSettingsStatus", "正在保存计划设置…");
  try {
    const { settings } = await send("settings", { settings: fields });
    loadSettings(settings);
    const pending = settings.enabled && (!settings.target || (!settings.availabilityCalendar && !settings.windows.length));
    const message = pending ? "已保存计划设置。请选择目标日历和可用时段后开始排程。" : "已保存计划设置";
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
  if (message.type === "planner-order-progress" && orderSaving) {
    $("orderProgress").max = message.total;
    $("orderProgress").value = message.done;
    $("orderText").textContent = (message.rollback ? "正在恢复原顺序 " : "正在保存排序号 ") + message.done + "/" + message.total;
  }
  if (["planner-changed", "planner-delivery-changed"].includes(message.type) && !pageClosing && !modelFailed) {
    refresh().catch(() => {});
  }
  if (message.type === "planner-show-attention") invoke(async () => {
    await refresh();
    if (!reviewDialog.open) showAttention();
  })();
});
window.addEventListener("hashchange", () => data && render());
modelStatus("正在读取任务和日历…", false, true);
refresh().catch(() => {});
