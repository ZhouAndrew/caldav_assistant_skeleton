"use strict";

const { ExtensionAPI, EventManager } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
).ExtensionCommon;
const { cal } = ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
const { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
const { CalEvent } = ChromeUtils.importESModule("resource:///modules/CalEvent.sys.mjs");
const { CalRelation } = ChromeUtils.importESModule("resource:///modules/CalRelation.sys.mjs");
const { CalAlarm } = ChromeUtils.importESModule("resource:///modules/CalAlarm.sys.mjs");
const { CalTransactionManager, CalBatchTransaction } = ChromeUtils.importESModule(
  "resource:///modules/CalTransactionManager.sys.mjs"
);
const { CalDavMultigetSyncHandler } = ChromeUtils.importESModule(
  "resource:///modules/caldav/CalDavRequestHandlers.sys.mjs"
);
const ESTIMATE = "X-ZHOUANDREW-PLANNER-ESTIMATE-SECONDS";
const ORDER = "X-ZHOUANDREW-PLANNER-ORDER";
const EVENT_CALENDAR = "X-ZHOUANDREW-PLANNER-CALENDAR";
const EVENT_RELATION = "X-ZHOUANDREW-PLANNER";
const OWNER = "X-ZHOUANDREW-PLANNER-BINDING";
const NOTE = "【计划事件 · 只读】由任务计划插件管理。请保留此标记。如需调整时间，请在插件中修改计划。";
const FILTERS = ["all", "notstarted", "overdue", "open", "completed", "today",
  "throughcurrent", "throughtoday", "throughsevendays", "thisCalendarMonth", "future", "current", "currentview"];
const TYPE = Ci.calICalendar;
const html = "http://www.w3.org/1999/xhtml";
const verificationReads = new Map();
const pendingRefreshes = new Map();
const itemReadChangeLog = {
  QueryInterface: ChromeUtils.generateQI(["calIGenericOperationListener"]),
  onResult() {},
};

// This private realm cannot be matched by a WordPress HTTP authentication prompt.
const wordpressOrigin = "chrome://messenger";
const wordpressRealm = "Thunderbird Task Planner · WordPress";

async function wordpressLogin() {
  const logins = await Services.logins.searchLoginsAsync({
    origin: wordpressOrigin, httpRealm: wordpressRealm,
  });
  if (logins.length > 1) throw Error("Thunderbird 密码管理器中有重复的任务计划凭据");
  return logins[0] ?? null;
}

async function saveWordPressLogin(credential) {
  const previous = await wordpressLogin();
  if (!credential) {
    if (previous) await Services.logins.removeLoginAsync(previous);
  } else {
    const login = Cc["@mozilla.org/login-manager/loginInfo;1"].createInstance(Ci.nsILoginInfo);
    login.init(wordpressOrigin, null, wordpressRealm, credential.scope, credential.password, "", "");
    if (previous) await Services.logins.modifyLoginAsync(previous, login);
    else await Services.logins.addLoginAsync(login);
  }
  const stored = await wordpressLogin();
  if (credential ? stored?.username !== credential.scope || stored.password !== credential.password : stored) {
    throw Error("Thunderbird 密码管理器回读校验失败");
  }
}

function mainWindow() {
  const win = Services.wm.getMostRecentWindow("mail:3pane");
  if (!win) throw Error("Thunderbird 主窗口尚未就绪");
  return win;
}

async function addWordPressCertificateException(site) {
  const uri = Services.io.newURI(site);
  if (uri.scheme !== "https" || uri.userPass || uri.pathQueryRef !== "/") {
    throw Error("证书例外仅适用于当前 WordPress HTTPS 站点");
  }
  const params = { location: uri.prePath, prefetchCert: true, exceptionAdded: false };
  const dialog = mainWindow().openDialog("chrome://pippki/content/exceptionDialog.xhtml", "",
    "chrome,centerscreen,dependent", params);
  if (!dialog) throw Error("无法打开 Thunderbird 证书窗口");
  dialog.addEventListener("load", () => {
    const location = dialog.document.getElementById("locationTextBox");
    if (location) location.readOnly = true;
  }, { once: true });
  await new Promise(resolve => {
    function closed(window) {
      if (window !== dialog) return;
      Services.obs.removeObserver(closed, "domwindowclosed");
      resolve();
    }
    Services.obs.addObserver(closed, "domwindowclosed");
  });
  return params.exceptionAdded;
}

function calendarById(id) {
  const calendar = cal.manager.getCalendarById(id);
  if (!calendar) throw Error("找不到原日历");
  return calendar;
}

function identity(item) {
  return { calendarId: item.calendar.id, id: item.id, recurrence: item.recurrenceId?.icalString ?? "" };
}

function key(ref) {
  return JSON.stringify([ref.calendarId, ref.id, ref.recurrence || ""]);
}

function seconds(date) {
  if (!date) return null;
  if (date.timezone.isFloating) {
    const local = date.clone();
    local.timezone = cal.dtz.defaultTimezone;
    return Math.floor(local.nativeTime / 1000000);
  }
  return Math.floor(date.nativeTime / 1000000);
}

function localDate(value) {
  if (!/^\d{8}T\d{6}$/.test(value)) throw Error("无效的日期或时间");
  const date = cal.createDateTime(value);
  date.timezone = cal.dtz.defaultTimezone;
  return date;
}

function utcDate(value) {
  const date = cal.createDateTime();
  date.resetTo(1970, 0, 1, 0, 0, 0, cal.dtz.UTC);
  date.nativeTime = value * 1000000;
  return date;
}

function intProperty(item, name) {
  const value = Number(item.getProperty(name));
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function setInteger(item, name, value) {
  if (value === null) item.deleteProperty(name);
  else if (Number.isSafeInteger(value) && value > 0) item.setProperty(name, String(value));
  else throw Error("请输入正整数");
}

function taggedEventRelation(relation) {
  return String(relation.getParameter(EVENT_RELATION)).toUpperCase() === "TRUE";
}

const eventLinkKey = (id, calendarId = "") => JSON.stringify([calendarId, id]);

function eventLink(relation) {
  return { id: relation.relId, calendarId: relation.getParameter(EVENT_CALENDAR) || "" };
}

function relationKey(relation) {
  const { id, calendarId } = eventLink(relation);
  return eventLinkKey(id, calendarId);
}

async function findLinkedEvents(id, sources) {
  const matches = await Promise.allSettled(sources.map(calendar => calendar.getItem(id)));
  return {
    events: matches.flatMap(match => match.status === "fulfilled" && match.value?.isEvent() ? [match.value] : []),
    complete: matches.every(match => match.status === "fulfilled"),
  };
}

async function eventLinkCalendars(ids) {
  const sources = calendars().filter(calendar => calendar.getProperty("capabilities.events.supported") !== false);
  return Promise.all(ids.map(async id => {
    const matches = await findLinkedEvents(id, sources);
    return [id, matches.complete ? matches.events.map(event => event.calendar.id) : []];
  }));
}

function taskView(item) {
  const ref = identity(item);
  return { ...ref, key: key(ref), title: item.title || "(无标题)", status: item.status || "",
    completed: item.isCompleted, completedAt: seconds(item.completedDate), created: seconds(item.creationDate), due: seconds(item.dueDate),
    start: seconds(item.entryDate), percent: item.percentComplete,
    eventLinks: item.getRelations().filter(relation => relation.relId &&
      (taggedEventRelation(relation) || String(relation.relType).toUpperCase() === "SIBLING")).map(eventLink),
    estimate: intProperty(item, ESTIMATE), order: intProperty(item, ORDER),
    calendarName: item.calendar.name, readOnly: !cal.acl.isCalendarWritable(item.calendar) ||
      !cal.acl.userCanModifyItem(item) };
}

function eventView(item) {
  const ref = identity(item);
  const alarms = item.getAlarms()
    .filter(alarm => alarm.action === "DISPLAY" && alarm.related === Ci.calIAlarm.ALARM_RELATED_START && alarm.offset)
    .map(alarm => -alarm.offset.inSeconds).sort((a, b) => a - b);
  return { ...ref, key: key(ref), title: item.title || "(无标题)", start: seconds(item.startDate),
    end: seconds(item.endDate), allDay: item.startDate?.isDate ?? false, busy: item.getProperty("TRANSP") !== "TRANSPARENT",
    status: item.status || "", owner: item.getProperty(OWNER) || "", note: String(item.getProperty("DESCRIPTION") || ""),
    alarms, alarmCount: item.getAlarms().length, revision: item.icalString,
    calendarName: item.calendar.name, color: item.calendar.getProperty("color") || "" };
}

async function findItem(calendar, ref) {
  const parent = await calendar.getItem(ref.id);
  if (!ref.recurrence) return parent;
  return parent?.recurrenceInfo?.getOccurrenceFor(cal.createDateTime(ref.recurrence)) || null;
}

function online(calendar) {
  if (calendar.type === "caldav" && Services.io.offline) throw Error("CalDAV 离线，等待重新连接");
}

async function authoritative(calendar, ref, existing) {
  if (calendar.type !== "caldav" || !existing) return existing;
  online(calendar);
  const exposed = calendar.wrappedJSObject || calendar;
  const provider = exposed.mUncachedCalendar?.wrappedJSObject || exposed;
  if (typeof provider.getUpdatedItem !== "function") throw Error("无法从 CalDAV 服务器回读");
  const calendarId = calendar.id;
  verificationReads.set(calendarId, (verificationReads.get(calendarId) || 0) + 1);
  let timeout;
  try {
    await new Promise((resolve, reject) => {
      timeout = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
      timeout.initWithCallback(() => reject(Error("CalDAV 回读超时")), 15000, Ci.nsITimer.TYPE_ONE_SHOT);
      provider.getUpdatedItem(existing.parentItem || existing, {
        QueryInterface: ChromeUtils.generateQI(["calIOperationListener"]),
        get wrappedJSObject() { return this; },
        onGetResult() {},
        async onOperationComplete(_calendar, status, _operation, _id, detail) {
          if (!Components.isSuccessCode(status)) {
            reject(Error("CalDAV 服务器回读失败"));
            return;
          }
          try {
            if (provider.isCached && detail?.id) {
              const cached = await provider.mOfflineStorage.getItem(detail.id);
              if (cached?.icalString !== detail.icalString) {
                await provider.mOfflineStorage.modifyItem(detail, null);
              }
            }
            resolve();
          } catch (error) {
            reject(error);
          }
        },
      // A cached provider otherwise treats every multiget as a calendar load
      // and starts a full sync. This request only verifies one item.
      }, provider.isCached ? itemReadChangeLog : undefined);
    });
  } finally {
    timeout?.cancel();
    const remaining = verificationReads.get(calendarId) - 1;
    if (remaining) verificationReads.set(calendarId, remaining);
    else verificationReads.delete(calendarId);
  }
  return findItem(provider, ref);
}

function calendars() {
  return cal.manager.getCalendars().filter(c => !c.getProperty("disabled"));
}

function chooseCalendars(ids) {
  const available = calendars();
  if (ids !== null && ids.some(id => !available.some(c => c.id === id))) {
    throw Error("筛选中有不可用的日历");
  }
  return ids === null ? available : available.filter(c => ids.includes(c.id));
}

async function tasks(query) {
  const win = mainWindow();
  const constructor = win.calFilter || win.document.getElementById("calendar-task-tree")?.mFilter?.constructor;
  if (!constructor) throw Error("原生任务筛选器尚未就绪");
  const filter = new constructor();
  filter.itemType = TYPE.ITEM_FILTER_TYPE_TODO;
  filter.applyFilter(FILTERS.includes(query.mode) ? query.mode : "all");
  if (query.day) filter.selectedDate = localDate(query.day.replaceAll("-", "") + "T000000");
  filter.filterText = query.text || "";
  const results = await Promise.all(chooseCalendars(query.calendarIds ?? null)
    .filter(c => c.getProperty("capabilities.tasks.supported") !== false)
    .map(c => cal.iterate.streamToArray(filter.getItems(c))));
  return results.flat().filter(item => item.isTodo()).map(taskView);
}

async function events(query) {
  const start = localDate(query.from.replaceAll("-", "") + "T000000");
  const end = localDate(query.to.replaceAll("-", "") + "T000000");
  end.day++;
  const results = await Promise.all(chooseCalendars(query.calendarIds ?? null)
    .filter(c => c.getProperty("capabilities.events.supported") !== false)
    .map(c => c.getItemsAsArray(TYPE.ITEM_FILTER_TYPE_EVENT | TYPE.ITEM_FILTER_CLASS_OCCURRENCES, 0, start, end)));
  return results.flat().map(eventView);
}

function refreshCalendar(calendar) {
  if (pendingRefreshes.has(calendar.id)) return pendingRefreshes.get(calendar.id);
  const refresh = new Promise((resolve, reject) => {
    let finished = false;
    const finish = error => {
      if (finished) return;
      finished = true;
      timer.cancel();
      calendar.removeObserver(observer);
      if (error) reject(error);
      else resolve();
    };
    const observer = {
      QueryInterface: ChromeUtils.generateQI(["calIObserver"]),
      onStartBatch() {}, onEndBatch() {},
      onAddItem() {}, onModifyItem() {}, onDeleteItem() {},
      onPropertyChanged() {}, onPropertyDeleting() {},
      onLoad() { finish(); },
      onError() { finish(Error("日历请求失败")); },
    };
    const timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
    timer.initWithCallback(() => finish(Error("等待日历刷新超时")), 15000, Ci.nsITimer.TYPE_ONE_SHOT);
    calendar.addObserver(observer);
    Promise.resolve().then(() => calendar.refresh()).catch(finish);
  }).finally(() => pendingRefreshes.delete(calendar.id));
  pendingRefreshes.set(calendar.id, refresh);
  return refresh;
}

async function refreshEventCalendars(ids, target, sourceIds) {
  const calendarsById = new Map(chooseCalendars(ids).map(calendar => [calendar.id, calendar]));
  for (const id of [target, ...sourceIds]) {
    const calendar = id && cal.manager.getCalendarById(id);
    if (calendar && !calendar.getProperty("disabled")) calendarsById.set(id, calendar);
  }
  const sources = new Set(sourceIds);
  const refreshable = [...calendarsById.values()].filter(calendar => calendar.canRefresh &&
    (sources.has(calendar.id) || calendar.getProperty("capabilities.events.supported") !== false));
  return refreshCalendars(refreshable);
}

async function refreshBoundTasks(calendar, ids) {
  online(calendar);
  const provider = calendar.wrappedJSObject?.mUncachedCalendar?.wrappedJSObject;
  if (calendar.type !== "caldav" || !provider?.isCached) return;

  const items = await Promise.all(ids.map(id => calendar.getItem(id)));
  const paths = items.filter(item => item?.isTodo()).map(item =>
    provider.ensureDecodedPath(provider.makeUri(provider.getItemLocationPath(item)).pathQueryRef));
  if (!paths.length) return;

  // A whole-calendar reload makes Thunderbird rebuild already-fired alarms.
  // The native multiget updates only these cached tasks and does not emit onLoad.
  const base = provider.makeUri();
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
      timer.initWithCallback(() => reject(Error("源任务回读超时")), 15000, Ci.nsITimer.TYPE_ONE_SHOT);
      const listener = {
        QueryInterface: ChromeUtils.generateQI(["calIGenericOperationListener"]),
        onResult(operation) {
          if (operation?.isPending) return;
          if (!operation || Components.isSuccessCode(operation.status)) resolve();
          else reject(Error("源任务回读失败"));
        },
      };
      new CalDavMultigetSyncHandler(paths, provider, base, null, false, null, listener).doMultiGet();
    });
  } finally {
    timer?.cancel();
  }
}

async function refreshTaskSources(refs) {
  const groups = new Map();
  for (const ref of refs) {
    if (!groups.has(ref.calendarId)) groups.set(ref.calendarId, new Set());
    groups.get(ref.calendarId).add(ref.id);
  }
  const errors = await Promise.all([...groups].map(async ([id, ids]) => {
    const calendar = cal.manager.getCalendarById(id);
    if (!calendar || calendar.getProperty("disabled")) return "源任务日历暂不可用";
    try {
      await refreshBoundTasks(calendar, [...ids]);
      return "";
    } catch (error) {
      return calendar.name + "：" + (error.message || "刷新失败");
    }
  }));
  return errors.filter(Boolean);
}

async function refreshCalendars(calendars) {
  const errors = await Promise.all(calendars.map(async calendar => {
    try {
      online(calendar);
      await refreshCalendar(calendar);
      return "";
    } catch (error) {
      return calendar.name + "：" + (error.message || "刷新失败");
    }
  }));
  return errors.filter(Boolean);
}

async function setOrder(ref, value, expected) {
  const calendar = calendarById(ref.calendarId);
  online(calendar);
  const original = await authoritative(calendar, ref, await findItem(calendar, ref));
  if (!original?.isTodo() || intProperty(original, ORDER) !== expected ||
      !cal.acl.isCalendarWritable(calendar) || !cal.acl.userCanModifyItem(original)) {
    throw Error("任务排序号已经变化或任务不可写");
  }
  if (ref.recurrence) {
    const parent = original.parentItem;
    const updated = parent.clone();
    const occurrence = updated.recurrenceInfo.getOccurrenceFor(original.recurrenceId).clone();
    setInteger(occurrence, ORDER, value);
    updated.recurrenceInfo.modifyException(occurrence, true);
    await calendar.modifyItem(updated, parent);
  } else {
    const updated = original.clone();
    setInteger(updated, ORDER, value);
    await calendar.modifyItem(updated, original);
  }
  const after = await authoritative(calendar, ref, await findItem(calendar, ref));
  if (!after || intProperty(after, ORDER) !== value) throw Error("排序号回读不一致");
  return taskView(after);
}

async function writeEvent(data, expected) {
  const calendar = calendarById(data.calendarId);
  online(calendar);
  if (!cal.acl.isCalendarWritable(calendar)) throw Error("计划日历不可写");
  const existing = await authoritative(calendar, data, await findItem(calendar, data));
  if ((existing?.icalString ?? null) !== expected ||
      (existing && existing.getProperty(OWNER) && existing.getProperty(OWNER) !== data.owner)) {
    throw Error("计划事件发生并发修改");
  }
  if (existing && seconds(existing.startDate) <= Math.floor(Date.now() / 1000)) {
    throw Error("计划事件已开始，保留原事件");
  }
  const item = existing ? existing.clone() : new CalEvent();
  item.calendar = calendar;
  item.id = data.id;
  item.title = data.title;
  item.startDate = utcDate(data.start);
  item.endDate = utcDate(data.end);
  item.status = data.status || "CONFIRMED";
  item.setProperty(OWNER, data.owner);
  item.setProperty("DESCRIPTION", NOTE);
  item.setProperty("TRANSP", item.status === "CANCELLED" ? "TRANSPARENT" : "OPAQUE");
  item.clearAlarms();
  for (const lead of data.alarms) {
    const alarm = new CalAlarm();
    alarm.action = "DISPLAY";
    alarm.description = data.title;
    alarm.related = Ci.calIAlarm.ALARM_RELATED_START;
    const offset = cal.createDuration();
    offset.inSeconds = -lead;
    alarm.offset = offset;
    item.addAlarm(alarm);
  }
  if (existing) await calendar.modifyItem(item, existing);
  else await calendar.addItem(item);
  const saved = await authoritative(calendar, data, await findItem(calendar, data));
  if (!saved) throw Error("找不到写入后的计划事件");
  const result = eventView(saved);
  if (["id", "calendarId", "owner", "title", "start", "end", "status"]
    .some(property => result[property] !== data[property]) ||
      JSON.stringify(result.alarms) !== JSON.stringify(data.alarms) ||
      saved.getAlarms().length !== data.alarms.length || !result.note.includes(NOTE)) {
    throw Error("计划事件回读不一致");
  }
  return result;
}

async function clearEventAlarms(ref, expected) {
  const calendar = calendarById(ref.calendarId);
  online(calendar);
  const existing = await authoritative(calendar, ref, await findItem(calendar, ref));
  if (!existing) return null;
  const view = eventView(existing);
  if (view.owner !== ref.id || view.revision !== expected) throw Error("计划事件发生并发修改");
  if (view.start <= Math.floor(Date.now() / 1000) || !view.alarmCount) return view;
  if (!cal.acl.isCalendarWritable(calendar)) throw Error("计划日历不可写");
  const item = existing.clone();
  item.clearAlarms();
  await calendar.modifyItem(item, existing);
  const saved = await authoritative(calendar, ref, await findItem(calendar, ref));
  if (!saved || saved.getProperty(OWNER) !== ref.id || saved.getAlarms().length) {
    throw Error("撤销提醒后回读不一致");
  }
  return eventView(saved);
}

function field(doc, tag, text = "") {
  const node = doc.createElementNS(html, tag);
  node.textContent = text;
  return node;
}

function dateInput(secondsValue) {
  const value = secondsValue === null ? cal.dtz.now() : utcDate(secondsValue).getInTimezone(cal.dtz.defaultTimezone);
  return value.icalString.slice(0, 8).replace(/^(....)(..)(..)$/, "$1-$2-$3");
}

function installEditor(win, owner) {
  const doc = win.document;
  const item = win.calendarItem;
  if (!item?.isTodo() || doc.getElementById("task-planner-tab") || !doc.getElementById("event-grid-tabs")) return;
  const tab = doc.createXULElement("tab");
  tab.id = "task-planner-tab";
  tab.label = "规划";
  const panel = doc.createXULElement("tabpanel");
  panel.setAttribute("orient", "vertical");
  panel.setAttribute("flex", "1");
  const body = field(doc, "section");
  body.style.cssText = "display:grid;gap:0.6em;padding:0.7em;overflow:auto;flex:1";
  const estimate = intProperty(item, ESTIMATE);
  const minutes = field(doc, "input");
  const secondsInput = field(doc, "input");
  for (const input of [minutes, secondsInput]) {
    input.type = "number";
    input.min = "0";
    input.step = "1";
    input.style.width = "6em";
  }
  secondsInput.max = "59";
  if (estimate !== null) {
    minutes.value = Math.floor(estimate / 60);
    secondsInput.value = estimate % 60;
  }
  const estimates = field(doc, "div");
  function label(text, input) {
    const element = field(doc, "label", text + " ");
    element.append(input);
    return element;
  }
  estimates.append(field(doc, "strong", "预计耗时 "), label("分钟", minutes), label("秒", secondsInput));
  const links = new Map();
  const originalEventRelations = new Set();
  const pendingEventRelations = new Map();
  const unlinked = new Set();
  const isEventRelation = relation => taggedEventRelation(relation) || originalEventRelations.has(relation.icalString);
  for (const relation of item.getRelations()) {
    const id = relation.relId;
    if (taggedEventRelation(relation)) {
      links.set(relationKey(relation), { ...eventLink(relation), title: id });
    } else if (String(relation.relType).toUpperCase() === "SIBLING") {
      const candidates = pendingEventRelations.get(id) || [];
      candidates.push(relation.icalString);
      pendingEventRelations.set(id, candidates);
    }
  }
  const error = field(doc, "p");
  error.setAttribute("role", "status");
  const list = field(doc, "ul");
  const add = field(doc, "button", "添加事件");
  const picker = field(doc, "section");
  picker.hidden = true;
  const from = field(doc, "input");
  const to = field(doc, "input");
  from.type = to.type = "date";
  from.value = to.value = dateInput(seconds(item.dueDate));
  const search = field(doc, "input");
  search.type = "search";
  const source = field(doc, "select");
  function option(value, text) {
    const node = field(doc, "option", text);
    node.value = value;
    source.append(node);
  }
  option("", "全部日历");
  for (const calendar of calendars()) option(calendar.id, calendar.name);
  const results = field(doc, "div");
  const apply = field(doc, "button", "添加所选事件");
  const checked = new Map();
  let serial = 0;
  const writable = win.mode !== "view" && cal.acl.isCalendarWritable(item.calendar) &&
    (!item.id || cal.acl.userCanModifyItem(item));
  let linksDirty = false;
  const initialEstimate = [minutes.value, secondsInput.value].join(":");
  function renderLinks() {
    list.replaceChildren(...[...links].map(([linkKey, event]) => {
      const entry = field(doc, "li", event.title);
      if (writable) {
        const remove = field(doc, "button", "移除关联");
        remove.addEventListener("click", () => {
          links.delete(linkKey);
          unlinked.add(linkKey);
          linksDirty = true;
          win.updateParentSaveControls?.();
          renderLinks();
        });
        entry.append(" ", remove);
      }
      return entry;
    }));
  }
  async function refreshEvents() {
    const request = ++serial;
    try {
      if (!from.value || !to.value || from.value > to.value ||
          (Date.parse(to.value) - Date.parse(from.value)) / 86400000 > 62) {
        throw Error("选择不超过 63 天的有效日期范围");
      }
      const found = await events({ from: from.value, to: to.value, calendarIds: source.value ? [source.value] : null });
      if (request !== serial || win.closed) return;
      error.textContent = "";
      const query = search.value.trim().toLocaleLowerCase();
      const seen = new Set();
      const rows = [];
      for (const event of found.sort((a, b) => a.start - b.start)) {
        const linkKey = eventLinkKey(event.id, event.calendarId);
        if (seen.has(linkKey) || owner.isManaged(event) || !event.title.toLocaleLowerCase().includes(query)) continue;
        seen.add(linkKey);
        const check = field(doc, "input");
        check.type = "checkbox";
        const legacy = links.get(eventLinkKey(event.id));
        check.disabled = links.has(linkKey) || (legacy?.resolvedCalendarId === event.calendarId);
        check.checked = check.disabled || checked.has(linkKey);
        check.onchange = () => {
          if (check.checked) checked.set(linkKey, event);
          else checked.delete(linkKey);
          apply.textContent = checked.size ? "添加 " + checked.size + " 项" : "添加所选事件";
        };
        const fmt = value => new Date(value * 1000).toLocaleString(undefined, {
          timeZone: cal.dtz.defaultTimezone.tzid, dateStyle: "short", timeStyle: "short",
        });
        const timing = event.allDay ? "全天 · " + dateInput(event.start) : fmt(event.start) + " – " + fmt(event.end);
        const row = field(doc, "div");
        row.append(label(event.title + " · " + timing + " · " + event.calendarName +
          (event.recurrence ? " · 系列" : "") + (check.disabled ? " · 已添加" : ""), check));
        rows.push(row);
      }
      results.replaceChildren(...rows);
    } catch (failure) {
      if (request === serial) error.textContent = failure.message;
    }
  }
  for (const control of [from, to, source, search]) control.addEventListener("change", refreshEvents);
  picker.append(label("从", from), label("到", to), label("日历", source), label("标题", search), results, apply);
  add.onclick = () => {
    picker.hidden = !picker.hidden;
    if (!picker.hidden) refreshEvents();
  };
  apply.onclick = () => {
    for (const [linkKey, event] of checked) {
      const legacyKey = eventLinkKey(event.id);
      if (links.delete(legacyKey)) unlinked.add(legacyKey);
      links.set(linkKey, event);
      unlinked.delete(linkKey);
    }
    if (checked.size) linksDirty = true;
    checked.clear();
    picker.hidden = true;
    renderLinks();
    win.updateParentSaveControls?.();
  };
  for (const control of [minutes, secondsInput, add]) control.disabled = !writable;
  body.append(estimates, field(doc, "strong", "关联事件"), list, add, picker, error);
  panel.append(body);
  doc.getElementById("event-grid-tabs").insertBefore(tab, doc.getElementById("event-grid-tab-attendees"));
  doc.getElementById("event-grid-tabpanels").insertBefore(panel, doc.getElementById("event-grid-tabpanel-attendees"));
  renderLinks();
  const available = calendars();
  const lookups = new Map(links);
  for (const id of pendingEventRelations.keys()) {
    const legacyKey = eventLinkKey(id);
    if (!lookups.has(legacyKey)) lookups.set(legacyKey, { id, calendarId: "" });
  }
  for (const [linkKey, link] of lookups) {
    const sources = link.calendarId ? available.filter(calendar => calendar.id === link.calendarId) : available;
    findLinkedEvents(link.id, sources).then(({ events: matches, complete }) => {
      if (win.closed || unlinked.has(linkKey)) return;
      if (!link.calendarId && matches.length) {
        for (const relation of pendingEventRelations.get(link.id) || []) originalEventRelations.add(relation);
      }
      if (!links.has(linkKey) && !matches.length) return;
      const resolved = complete && matches.length === 1 ? matches[0] : null;
      const title = resolved ? resolved.title :
        link.id + (matches.length > 1 ? " · UID 重复，请重新选择日历" : " · 找不到关联事件");
      links.set(linkKey, { ...link, title, resolvedCalendarId: resolved?.calendar.id });
      renderLinks();
      if (!picker.hidden) refreshEvents();
    });
  }

  function enteredEstimate() {
    if (!minutes.value && !secondsInput.value && minutes.validity.valid && secondsInput.validity.valid) return null;
    const value = Number(minutes.value) * 60 + Number(secondsInput.value);
    if (!minutes.validity.valid || !secondsInput.validity.valid || !Number.isSafeInteger(value) || value <= 0) {
      throw Error("请输入有效的分钟和秒，或清空两栏");
    }
    return value;
  }
  if (!writable) return;
  const originalSave = win.saveItem;
  const commandSave = win.onCommandSave;
  const wrappedSave = function (...args) {
    const edited = originalSave.apply(this, args);
    if ([minutes.value, secondsInput.value].join(":") !== initialEstimate) {
      let value;
      try { value = enteredEstimate(); } catch { return edited; }
      setInteger(edited, ESTIMATE, value);
    }
    if (linksDirty) {
      const existing = edited.getRelations();
      const kept = existing.filter(relation =>
        !unlinked.has(relationKey(relation)) || !isEventRelation(relation));
      if (kept.length !== existing.length) {
        // Thunderbird removes by UID and RELTYPE, which can also match an unrelated record.
        edited.removeAllRelations();
        for (const relation of kept) edited.addRelation(relation);
      }
      const existingKeys = new Set(kept.filter(isEventRelation).map(relationKey));
      for (const [linkKey, event] of links) {
        if (existingKeys.has(linkKey)) continue;
        const relation = new CalRelation();
        relation.relId = event.id;
        relation.relType = "SIBLING";
        relation.setParameter(EVENT_RELATION, "TRUE");
        if (event.calendarId) relation.setParameter(EVENT_CALENDAR, event.calendarId);
        edited.addRelation(relation);
      }
    }
    return edited;
  };
  const wrappedCommand = function (...args) {
    try { enteredEstimate(); } catch (failure) {
      error.textContent = failure.message;
      tab.parentNode.selectedItem = tab;
      minutes.focus();
      return;
    }
    return commandSave.apply(this, args);
  };
  win.saveItem = wrappedSave;
  win.onCommandSave = wrappedCommand;
  for (const input of [minutes, secondsInput]) {
    input.addEventListener("input", () => win.updateParentSaveControls?.());
  }
  const cleanup = () => {
    if (win.saveItem === wrappedSave) win.saveItem = originalSave;
    if (win.onCommandSave === wrappedCommand) win.onCommandSave = commandSave;
    tab.remove();
    panel.remove();
    owner.editors.delete(cleanup);
  };
  owner.editors.add(cleanup);
  win.addEventListener("unload", cleanup, { once: true });
}

const progressChoices = [0, 25, 50, 75, 100];
const priorityChoices = [[0, "none"], [9, "low"], [5, "normal"], [1, "high"]];
const postponeChoices = [["PT1H", "1hour"], ["P1D", "1day"], ["P1W", "1week"]];
const rowPopups = new WeakMap();

function mayCut(item) {
  return cal.acl.isCalendarWritable(item.calendar) && cal.acl.userCanDeleteItemsFromCalendar(item.calendar);
}

const conversionCommands = {
  "convert-message": "calendarMailButtonDNDObserver",
  "convert-event": "calendarCalendarButtonDNDObserver",
  "convert-task": "calendarTaskButtonDNDObserver",
};

function mayEdit(item) {
  return cal.acl.isCalendarWritable(item.calendar) && cal.acl.userCanModifyItem(item) &&
    !(item.calendar.supportsScheduling && item.calendar.getSchedulingSupport().isInvitation(item));
}

async function openRowPopup(win, item, options, managed) {
  const doc = win.document;
  rowPopups.get(win)?.(null);
  const popup = doc.createXULElement("menupopup");
  popup.id = "task-planner-native-menu";
  popup.className = "no-icon-menupopup";
  const translations = [];
  let resolve;
  const finished = new Promise(done => { resolve = done; });
  const cleanup = result => {
    if (rowPopups.get(win) !== cleanup) return;
    rowPopups.delete(win);
    win.removeEventListener("unload", unload);
    popup.remove();
    resolve(result);
  };
  const unload = () => cleanup(null);
  const separator = () => popup.append(doc.createXULElement("menuseparator"));
  const add = (parent, command, label, { l10n = true, disabled = false, checked } = {}) => {
    const row = doc.createXULElement(command ? "menuitem" : "menu");
    if (l10n) {
      row.setAttribute("data-l10n-id", label);
      translations.push(row);
    } else {
      row.setAttribute("label", label);
    }
    if (disabled) row.setAttribute("disabled", "true");
    if (checked !== undefined) {
      row.setAttribute("type", "checkbox");
      row.setAttribute("autocheck", "false");
      if (checked) row.setAttribute("checked", "true");
    }
    if (command) {
      row.dataset.plannerCommand = command;
      row.addEventListener("command", () => cleanup(command), { once: true });
    }
    parent.append(row);
    return row;
  };
  const submenu = (label, settings) => {
    const menu = add(popup, null, label, settings);
    const list = doc.createXULElement("menupopup");
    list.className = "no-icon-menupopup";
    menu.append(list);
    return list;
  };

  const task = item.isTodo();
  const editable = !managed && mayEdit(item);
  add(popup, "open", task ? "calendar-context-open-task" : "calendar-context-open-event");
  if (managed && options.hasSource) add(popup, "source", "打开源任务", { l10n: false });
  if (!managed && !task) add(popup, "edit", "calendar-item-context-menu-modify-menuitem", { disabled: !editable });
  separator();
  add(popup, "cut", "calendar-context-cut", { disabled: managed || !mayCut(item) });
  add(popup, "copy", "calendar-context-copy");
  add(popup, "paste", "calendar-context-paste", { disabled: !win.canPaste() });
  if (!managed) {
    if (task) {
      separator();
      add(popup, "toggle", "calendar-task-mark-completed", { disabled: !editable, checked: item.isCompleted });
      const progress = submenu("calendar-context-progress", { disabled: !editable });
      for (const percent of progressChoices) {
        add(progress, "progress:" + percent, "calendar-progress-level-" + percent, { checked: item.percentComplete === percent });
      }
      const priority = submenu("calendar-task-change-priority", { disabled: !editable });
      for (const [value, label] of priorityChoices) {
        add(priority, "priority:" + value, "calendar-priority-" + label, { checked: item.priority === value });
      }
      const postpone = submenu("calendar-context-postpone", { disabled: !editable || !(item.entryDate || item.dueDate) });
      for (const [duration, label] of postponeChoices) {
        add(postpone, "postpone:" + duration, "calendar-context-postpone-" + label);
      }
    }
  }
  separator();
  const conversion = submenu("calendar-context-convert-menu");
  add(conversion, "convert-message", "calendar-context-convert-to-message");
  add(conversion, task ? "convert-event" : "convert-task",
    task ? "calendar-context-convert-to-event" : "calendar-context-convert-to-task");
  if (!managed) {
    separator();
    add(popup, "delete", task ? "calendar-context-delete-task" : "calendar-context-delete-event", {
      disabled: !editable || !cal.acl.userCanDeleteItemsFromCalendar(item.calendar),
    });
    if (task && options.order) {
      separator();
      const order = submenu("任务排序", { l10n: false, disabled: !editable });
      for (const [key, label, command] of [["edit", "编辑排序号", "order"], ["up", "上移", "up"], ["down", "下移", "down"]]) {
        add(order, command, label, { l10n: false, disabled: !options.order[key] });
      }
    }
  }
  rowPopups.set(win, cleanup);
  win.addEventListener("unload", unload, { once: true });
  popup.addEventListener("popuphidden", event => {
    if (event.target === popup) win.setTimeout(() => cleanup(null), 0);
  });
  doc.getElementById("calendar-popupset").append(popup);
  try {
    await doc.l10n.translateElements(translations);
    if (popup.isConnected) popup.openPopupAtScreen(options.x, options.y, true);
  } catch (error) {
    cleanup(null);
    throw error;
  }
  return finished;
}

async function executeRowCommand(win, ref, item, command, managed) {
  if (command === "open") {
    if (item.isTodo() && !managed) win.modifyEventWithDialog(item, true);
    else win.openEventDialogForViewing(item, null);
    return;
  }
  if (command === "copy" || Object.hasOwn(conversionCommands, command)) {
    // A duplicate of a planner event must not inherit its ownership or reminders.
    const source = managed ? item.clone() : item;
    if (managed) {
      source.deleteProperty(OWNER);
      const description = String(source.getProperty("DESCRIPTION") || "");
      source.setProperty("DESCRIPTION", description.split(/\r?\n/).filter(line => line !== NOTE).join("\n"));
      source.clearAlarms();
    }
    if (command === "copy") win.copyToClipboard([source]);
    else if (command === "convert-task" ? item.isEvent() : command !== "convert-event" || item.isTodo()) {
      await win[conversionCommands[command]].onDropItems([source]);
    } else throw Error("此项目不支持所选转换");
    return;
  }
  if (managed) throw Error("计划事件只能查看");
  if (command === "cut") {
    if (!mayCut(item)) throw Error("任务或事件不可剪切");
    online(item.calendar);
    win.cutToClipboard([item]);
    return;
  }
  const calendar = item.calendar;
  if (!mayEdit(item)) throw Error("任务或事件不可编辑");
  if (command === "edit") {
    win.modifyEventWithDialog(item, true);
    return;
  }
  online(calendar);
  if (command === "delete" && cal.acl.userCanDeleteItemsFromCalendar(calendar)) {
    // Let Thunderbird apply its own confirmation, recurrence and attendance rules.
    win.calendarViewController.deleteOccurrences([item], false, false);
    return;
  }
  if (!item.isTodo()) throw Error("此操作仅适用于任务");
  const original = await authoritative(calendar, ref, item);
  if (!original?.isTodo() || !mayEdit(original)) throw Error("任务已不存在或不可编辑");
  const updated = original.clone();
  const [action, value] = command.split(":");
  let properties;
  if (action === "toggle" || (action === "progress" && progressChoices.includes(Number(value)))) {
    const percent = action === "toggle" ? (original.isCompleted ? 0 : 100) : Number(value);
    updated.percentComplete = percent;
    if (percent === 0 || percent === 100) updated.isCompleted = percent === 100;
    else {
      updated.status = "IN-PROCESS";
      updated.completedDate = null;
    }
    properties = task => [task.percentComplete, task.isCompleted, task.status];
  } else if (action === "priority" && priorityChoices.some(([priority]) => priority === Number(value))) {
    updated.priority = Number(value);
    properties = task => [task.priority];
  } else if (action === "postpone" && postponeChoices.some(([duration]) => duration === value) &&
      (original.entryDate || original.dueDate)) {
    cal.item.shiftOffset(updated, cal.createDuration(value));
    properties = task => [task.entryDate?.icalString, task.dueDate?.icalString];
  } else {
    throw Error("此任务不支持该操作");
  }
  await win.doTransaction("modify", updated, calendar, original, null);
  const stored = await authoritative(calendar, ref, await findItem(calendar, ref));
  if (!stored || JSON.stringify(properties(stored)) !== JSON.stringify(properties(updated))) {
    throw Error("任务修改后的日历回读不一致");
  }
}

this.TaskPlanner = class extends ExtensionAPI {
  managed = new Set();
  subscribers = new Set();
  navigation = new Set();
  editors = new Set();
  windows = new Map();
  observed = new Set();

  isManaged(item) {
    if (!item) return false;
    if (typeof item.isEvent === "function") {
      return item.isEvent() && ((item.calendar && this.managed.has(key(identity(item)))) || Boolean(item.getProperty(OWNER)) ||
        String(item.getProperty("DESCRIPTION") || "").split(/\r?\n/).includes(NOTE));
    }
    return this.managed.has(item.key) || Boolean(item.owner) || item.note?.split(/\r?\n/).includes(NOTE);
  }

  emit(change) {
    for (const fire of this.subscribers) fire.async(change).catch(() => {});
  }

  calendarObserver = {
    QueryInterface: ChromeUtils.generateQI(["calIObserver"]),
    onStartBatch() {}, onEndBatch() {}, onError() {}, onPropertyChanged() {}, onPropertyDeleting() {},
    onLoad: calendar => {
      if (!verificationReads.has(calendar?.id)) this.emit({ kind: "load" });
    },
    onAddItem: item => this.changed(item),
    onModifyItem: (item, previous) => {
      this.changed(item);
      if (previous?.isTodo() && key(identity(previous)) !== key(identity(item))) this.changed(previous);
    },
    onDeleteItem: item => this.changed(item),
  };

  managerObserver = {
    QueryInterface: ChromeUtils.generateQI(["calICalendarManagerObserver"]),
    onCalendarRegistered: calendar => { this.observeCalendar(calendar); this.emit({ kind: "load" }); },
    onCalendarUnregistering: calendar => {
      calendar.removeObserver(this.calendarObserver);
      this.observed.delete(calendar);
      this.emit({ kind: "load" });
    },
    onCalendarDeleting() {},
  };

  changed(item) {
    const ref = identity(item);
    this.emit({ kind: item.isTodo() ? "task" : "event", key: key(ref),
      ...(item.isTodo() ? { task: ref } : {}) });
  }

  observeCalendar(calendar) {
    if (this.observed.has(calendar)) return;
    calendar.addObserver(this.calendarObserver);
    this.observed.add(calendar);
  }

  attachWindow(win) {
    if (!win || this.windows.has(win)) return;
    const entry = { frames: new Map(), restore: null };
    this.windows.set(win, entry);
    const inspect = target => {
      try {
        if (target?.location?.href.endsWith("/calendar-item-iframe.xhtml")) {
          installEditor(target, this);
        }
      } catch (error) { Cu.reportError(error); }
    };
    const scan = () => {
      for (const [frame, load] of entry.frames) {
        if (!frame.isConnected) {
          frame.removeEventListener("load", load);
          entry.frames.delete(frame);
        }
      }
      for (const frame of win.document.querySelectorAll("iframe, browser")) {
        if (!entry.frames.has(frame)) {
          const load = () => inspect(frame.contentWindow);
          frame.addEventListener("load", load);
          entry.frames.set(frame, load);
        }
        inspect(frame.contentWindow);
      }
    };
    const ready = () => {
      const url = win.location.href;
      if (!url.endsWith("/messenger.xhtml") && !url.endsWith("/calendar-event-dialog.xhtml")) return;
      entry.observer = new win.MutationObserver(records => {
        if (records.some(record => [...record.addedNodes].some(node =>
          node.nodeType === 1 && (node.matches("iframe, browser") || node.querySelector("iframe, browser"))
        ))) scan();
      });
      entry.observer.observe(win.document.documentElement, { childList: true, subtree: true });
      entry.onLoad = event => inspect(event.target.defaultView || event.target.contentWindow);
      win.addEventListener("load", entry.onLoad, true);
      scan();
      if (typeof win.modifyEventWithDialog !== "function") return;
      const original = win.modifyEventWithDialog;
      const extension = this;
      const wrapper = function (item, ...args) {
        if (extension.isManaged(item)) return win.openEventDialogForViewing(item, null);
        return original.apply(this, [item, ...args]);
      };
      win.modifyEventWithDialog = wrapper;
      entry.restore = () => {
        if (win.modifyEventWithDialog === wrapper) win.modifyEventWithDialog = original;
      };
    };
    entry.ready = ready;
    ready();
    if (win.location.href.endsWith("/calendar-event-dialog.xhtml")) {
      for (const delay of [0, 80, 300, 800]) win.setTimeout(scan, delay);
    }
    win.addEventListener("unload", () => this.detachWindow(win), { once: true });
  }

  detachWindow(win) {
    const entry = this.windows.get(win);
    if (!entry) return;
    if (entry.onLoad) win.removeEventListener("load", entry.onLoad, true);
    win.removeEventListener("load", entry.ready);
    entry.observer?.disconnect();
    for (const [frame, load] of entry.frames) frame.removeEventListener("load", load);
    entry.restore?.();
    this.windows.delete(win);
  }

  activate() {
    if (this.active) return;
    this.active = true;
    for (const calendar of cal.manager.getCalendars()) this.observeCalendar(calendar);
    cal.manager.addObserver(this.managerObserver);
    this.windowHook = this.extension.id + ":planner";
    ExtensionSupport.registerWindowListener(this.windowHook, {
      chromeURLs: ["chrome://messenger/content/messenger.xhtml", "chrome://calendar/content/calendar-event-dialog.xhtml"],
      onLoadWindow: win => this.attachWindow(win),
      onUnloadWindow: win => this.detachWindow(win),
    });
    this.documentObserver = doc => {
      if (doc.documentURI !== "chrome://calendar/content/calendar-item-iframe.xhtml") return;
      const win = doc.defaultView;
      win.addEventListener("load", () => win.setTimeout(() => {
        try { installEditor(win, this); } catch (error) { Cu.reportError(error); }
      }, 0), { once: true });
    };
    Services.obs.addObserver(this.documentObserver, "document-element-inserted");
    this.networkObserver = () => this.emit({ kind: "network" });
    Services.obs.addObserver(this.networkObserver, "network:offline-status-changed");
    this.transactionGuards = [CalTransactionManager.prototype, CalBatchTransaction.prototype].map(prototype => {
      const commit = prototype.commit;
      const extension = this;
      const wrapper = async function (transaction, ...args) {
        const locked = [transaction.item, transaction.oldItem].find(item => extension.isManaged(item));
        if (locked) {
          if (locked.calendar && Services.prompt.confirm(mainWindow(), "计划事件 · 只读",
              "此事件由任务计划插件管理。是否打开对应计划？")) {
            for (const fire of extension.navigation) fire.async(key(identity(locked))).catch(() => {});
          }
          throw Components.Exception("计划事件为只读", Cr.NS_ERROR_ABORT);
        }
        return commit.apply(this, [transaction, ...args]);
      };
      prototype.commit = wrapper;
      return () => { if (prototype.commit === wrapper) prototype.commit = commit; };
    });
  }

  onShutdown() {
    if (!this.active) return;
    for (const win of this.windows.keys()) rowPopups.get(win)?.(null);
    for (const cleanup of [...this.editors]) cleanup();
    for (const win of [...this.windows.keys()]) this.detachWindow(win);
    for (const calendar of this.observed) calendar.removeObserver(this.calendarObserver);
    cal.manager.removeObserver(this.managerObserver);
    ExtensionSupport.unregisterWindowListener(this.windowHook);
    Services.obs.removeObserver(this.networkObserver, "network:offline-status-changed");
    Services.obs.removeObserver(this.documentObserver, "document-element-inserted");
    for (const restore of this.transactionGuards) restore();
  }

  getAPI(context) {
    const event = (name, listeners) => new EventManager({
      context, name: "TaskPlanner." + name,
      register: fire => { listeners.add(fire); return () => listeners.delete(fire); },
    }).api();
    return { TaskPlanner: {
      activate: async () => this.activate(),
      calendars: async () => calendars().map(c => ({
        id: c.id, name: c.name, color: c.getProperty("color") || "", writable: cal.acl.isCalendarWritable(c) &&
          cal.acl.userCanAddItemsToCalendar(c) && c.getProperty("capabilities.events.supported") !== false,
      })),
      nativeFilter: async () => {
        const win = mainWindow();
        const tree = win.document.getElementById("calendar-task-tree");
        const group = win.document.getElementById("task-tree-filtergroup");
        if (!tree || !group) throw Error("请先打开 Thunderbird 原生任务页");
        return { mode: tree.getAttribute("filterValue") || group.value || "all",
          text: win.document.getElementById("task-text-filter-field")?.value || "",
          calendarIds: cal.view.getCompositeCalendar(win).getCalendars().filter(c => !c.getProperty("disabled")).map(c => c.id) };
      },
      clock: async (day, times) => {
        const today = dateInput(null);
        if (!day) return { day: today, values: [] };
        const values = times.map(time => {
          const midnight = time === "24:00";
          const value = localDate(day.replaceAll("-", "") + "T" + (midnight ? "0000" : time.replaceAll(":", "")) + "00");
          if (midnight) value.day++;
          return seconds(value);
        });
        return { day: today, values, timeZone: cal.dtz.defaultTimezone.tzid };
      },
      tasks, events, eventLinkCalendars, refreshEventCalendars, refreshTaskSources,
      getTask: async ref => {
        const calendar = calendarById(ref.calendarId);
        if (calendar.getProperty("disabled")) throw Error("源任务日历暂不可用");
        const item = await findItem(calendar, ref);
        if (!item) online(calendar);
        return item?.isTodo() ? taskView(item) : null;
      },
      setOrder,
      rowMenu: async (ref, options) => {
        const item = await findItem(calendarById(ref.calendarId), ref);
        if (!item) throw Error("找不到此任务或事件");
        return openRowPopup(mainWindow(), item, options, this.isManaged(item));
      },
      rowMenuCommand: async (ref, command) => {
        const win = mainWindow();
        if (command === "paste") {
          if (!win.canPaste()) throw Error("剪贴板没有可粘贴的日历项目，或当前没有可写日历");
          // Pasting a dated item uses the native calendar's selected day. The
          // planner can be opened before Thunderbird has initialized that view.
          try {
            const view = win.currentView();
            if (!view?.selectedDay) {
              win.switchToView(view ? view.id.replace(/-view$/, "") : "month");
              if (!win.currentView()?.selectedDay) win.currentView()?.goToDay(cal.dtz.now());
            }
            win.pasteFromClipboard();
          } catch (error) {
            throw Error("无法在 Thunderbird 中粘贴：" + (error.message || String(error)));
          }
          return;
        }
        const item = await findItem(calendarById(ref.calendarId), ref);
        if (!item) throw Error("找不到此任务或事件");
        await executeRowCommand(win, ref, item, command, this.isManaged(item));
      },
      openItem: async ref => {
        const item = await findItem(calendarById(ref.calendarId), ref);
        if (!item) throw Error("找不到此任务或事件");
        const win = mainWindow();
        if (this.isManaged(item)) win.openEventDialogForViewing(item, null);
        else win.modifyEventWithDialog(item, false);
      },
      getWordPressLogin: async () => {
        const login = await wordpressLogin();
        return login ? { scope: login.username, password: login.password } : null;
      },
      setWordPressLogin: saveWordPressLogin,
      addWordPressCertificateException,
      setManaged: async keys => { this.managed = new Set(keys); },
      getEvent: async (ref, verify) => {
        const calendar = calendarById(ref.calendarId);
        if (verify) online(calendar);
        const existing = await findItem(calendar, ref);
        const item = verify ? await authoritative(calendar, ref, existing) : existing;
        return item?.isEvent() ? eventView(item) : null;
      },
      writeEvent,
      clearEventAlarms,
      calendarOffline: async id => Services.io.offline && cal.manager.getCalendarById(id)?.type === "caldav",
      deleteEvent: async (ref, expected) => {
        const calendar = calendarById(ref.calendarId);
        online(calendar);
        const item = await authoritative(calendar, ref, await findItem(calendar, ref));
        if (!item || item.icalString !== expected.revision || item.getProperty(OWNER) !== expected.owner) {
          throw Error("计划事件发生并发修改");
        }
        if (seconds(item.startDate) <= Math.floor(Date.now() / 1000)) throw Error("计划事件已开始，保留原事件");
        await calendar.deleteItem(item);
        if (await calendar.getItem(ref.id)) throw Error("删除后仍能读到计划事件");
      },
      onChanged: event("onChanged", this.subscribers),
      onOpenPlan: event("onOpenPlan", this.navigation),
    } };
  }
};
