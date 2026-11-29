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
function format(seconds) {
  return seconds === null ? "—" :
    [Math.floor(seconds / 60) + " 分", seconds % 60 ? seconds % 60 + " 秒" : ""].filter(Boolean).join(" ");
}
const t = seconds => new Date(seconds * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit",
  ...(seconds % 60 ? { second: "2-digit" } : {}) });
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
    return { ...segment, type: "计划任务 · 预览", open: task };
  });
  const stored = data.events.filter(event => !event.archived && !planned.some(row => row.taskKey === event.taskKey &&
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
      row.ondblclick = invoke(() => send("openItem", { identity: event.open }));
      row.onkeydown = invoke(e => e.key === "Enter" && send("openItem", { identity: event.open }));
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
    const row = appendRow(body, [entry.day, timeRange(entry), title, entry.reason,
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
  if (data.planError) show(data.planError, true);
  if (page === "plan") { renderTasks(); renderAgenda(); }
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
    input.required = true;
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
function loadSettings() {
  const select = settingsForm.elements.target;
  select.replaceChildren(new Option("请选择", ""), ...data.calendars.filter(c => c.writable)
    .map(c => new Option(c.name, c.id)));
  for (const [key, value] of Object.entries(data.settings)) {
    const input = settingsForm.elements[key];
    if (!input) continue;
    if (input.type === "checkbox") input.checked = value;
    else if (key === "leads") input.value = value.map(seconds => seconds / 60).join("，");
    else if (["minimum", "fallback"].includes(key)) input.value = value === null ? "" : value / 60;
    else input.value = value;
  }
  $("windows").replaceChildren();
  for (const window of data.settings.windows) addWindow(window);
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
for (const [id, move] of [["up", -1], ["down", 1]]) $(id).onclick = invoke(async () => {
  await send("order", { key: selected, move, descending });
  await refresh();
});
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
$("retryPlan").onclick = invoke(async () => { await send("retryPlan"); await refresh(); });
$("restorePlan").onclick = invoke(async () => {
  await send("retryPlan", { restore: true });
  await refresh();
});
$("addWindow").onclick = () => addWindow();
settingsForm.onsubmit = invoke(async event => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(settingsForm));
  for (const check of settingsForm.querySelectorAll('input[type="checkbox"]')) fields[check.name] = check.checked;
  for (const key of ["minimum", "fallback"]) fields[key] = fields[key] === "" ? null : Number(fields[key]) * 60;
  fields.leads = fields.leads.trim().split(/[\s,，、]+/u).map(value =>
    /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 60 : NaN);
  fields.windows = [...$("windows").children].map(row => {
    const [start, end] = [...row.querySelectorAll("input")].map(input => input.value);
    return { start, end: end === "00:00" ? "24:00" : end };
  });
  await send("settings", { settings: fields });
  show("已保存计划设置");
  await refresh();
});
function wordPressStatus(message, error = false) {
  $("wordpressStatus").textContent = message;
  $("wordpressStatus").classList.toggle("error", error);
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
wordpressForm.onsubmit = async event => {
  event.preventDefault();
  clearTimeout(wordPressProbeTimer);
  const settings = readWordPressForm();
  const revision = wordPressRevision;
  const save = wordpressForm.querySelector('button[type="submit"]');
  if (save.disabled) return;
  save.disabled = true;
  try {
    const verified = !settings.clearPassword && (settings.password || settings.enabled)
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
