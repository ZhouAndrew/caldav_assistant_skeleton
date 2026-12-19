"use strict";

const { ExtensionAPI, EventManager } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
).ExtensionCommon;
const { cal } = ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
const { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
const { CalEvent } = ChromeUtils.importESModule("resource:///modules/CalEvent.sys.mjs");
const { CalRelation } = ChromeUtils.importESModule("resource:///modules/CalRelation.sys.mjs");
const { CalAlarm } = ChromeUtils.importESModule("resource:///modules/CalAlarm.sys.mjs");
const { CalTransactionManager, CalBatchTransaction, CalModifyTransaction, CalDeleteTransaction } = ChromeUtils.importESModule(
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
// Internal provider writes do not enter the UI transaction manager. Keep the
// permission local to the exact operation, not the calendar's managed set.
const plannerWrites = new Map();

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

function sameRevision(left, right) {
  if (left === right) return true;
  const a = eventRevisionParts(left), b = eventRevisionParts(right);
  return Boolean(a && b && a.body === b.body);
}

function pendingPlannerWrite(item) {
  return item?.isEvent?.() && item.calendar && plannerWrites.has(key(identity(item)));
}

function requireNoPlannerWrite(...items) {
  if (items.some(pendingPlannerWrite)) {
    throw Components.Exception("计划事件正在同步，请稍后重试", Cr.NS_ERROR_ABORT);
  }
}

// Only the private, validated write endpoints below can call this gateway.
// Never temporarily remove a managed key or use an event UID as a bypass for
// native UI transactions. The scope also holds observer echoes until verified.
async function plannerWrite(calendar, before, after, verify) {
  const ref = after || before;
  const eventKey = key(identity(ref));
  if (plannerWrites.has(eventKey)) throw Error("此计划事件正在同步，请稍后重试");
  const action = !before ? "add" : !after ? "delete" : "modify";
  const scope = { action, before: before?.icalString, requested: after?.icalString, notifications: [] };
  plannerWrites.set(eventKey, scope);
  let result, verified = false;
  try {
    if (action === "add") await calendar.addItem(after);
    else if (action === "modify") await calendar.modifyItem(after, before);
    else await calendar.deleteItem(before);
    result = await verify();
    verified = true;
    return result;
  } finally {
    plannerWrites.delete(eventKey);
    for (const notification of scope.notifications) {
      const echo = verified && notification.action === action &&
        (action === "delete" ? notification.revision === scope.before :
          (notification.revision === scope.requested || notification.revision === result?.revision)) &&
        (action !== "modify" || notification.previous === scope.before);
      // Unknown revisions, unexpected operations and all failed writes must
      // still be processed as possible external modifications.
      if (!echo) notification.deliver();
    }
  }
}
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
  return { calendarId: item.calendar.id, id: item.id, recurrence: item.recurrenceId?.icalString ?? "",
    recurrenceTimezone: item.recurrenceId?.timezone.tzid ?? "" };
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
  const matches = await Promise.allSettled(sources.map(calendar => readItem(calendar, id)));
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
  return { ...ref, key: key(ref), recurrenceAt: seconds(item.recurrenceId),
    recurrenceFloating: item.recurrenceId?.timezone.isFloating ?? false,
    title: item.title || "(无标题)", status: item.status || "",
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
  const allDay = item.startDate?.isDate ?? false;
  const eventTime = date => allDay && date ? seconds(localDate(date.icalString + "T000000")) : seconds(date);
  const alarms = item.getAlarms()
    .filter(alarm => alarm.action === "DISPLAY" && alarm.related === Ci.calIAlarm.ALARM_RELATED_START && alarm.offset)
    .map(alarm => -alarm.offset.inSeconds).sort((a, b) => a - b);
  return { ...ref, key: key(ref), title: item.title || "(无标题)", start: eventTime(item.startDate),
    end: eventTime(item.endDate), allDay, busy: item.getProperty("TRANSP") !== "TRANSPARENT",
    status: item.status || "", owner: item.getProperty(OWNER) || "", note: String(item.getProperty("DESCRIPTION") || ""),
    alarms, alarmCount: item.getAlarms().length, revision: item.icalString,
    calendarName: item.calendar.name, color: item.calendar.getProperty("color") || "" };
}

async function findItem(calendar, ref) {
  const parent = await readItem(calendar, ref.id);
  if (!ref.recurrence) return parent;
  const info = parent?.recurrenceInfo;
  if (!info) return null;
  const matches = date => date?.icalString === ref.recurrence &&
    (!ref.recurrenceTimezone || date.timezone.tzid === ref.recurrenceTimezone);
  const exceptions = info.getExceptionIds().filter(matches);
  if (exceptions.length > 1) return null;
  if (exceptions.length === 1) {
    const exception = info.getExceptionFor(exceptions[0]);
    return matches(exception?.recurrenceId) ? exception : null;
  }

  const date = cal.createDateTime(ref.recurrence);
  // Generated occurrences use the recurrence start's timezone, including its local clock time.
  const timezone = (parent.recurrenceStartDate ?? parent.entryDate ?? parent.startDate)?.timezone;
  const wanted = ref.recurrenceTimezone || timezone?.tzid;
  if (wanted && date.timezone.tzid !== wanted) {
    if (timezone?.tzid !== wanted) return null;
    date.timezone = timezone;
  }
  const occurrence = info.getOccurrenceFor(date);
  return matches(occurrence?.recurrenceId) ? occurrence : null;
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
              const cached = await readItem(provider.mOfflineStorage, detail.id);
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

// Native providers can leave an item stream or a getItem promise pending
// indefinitely. A failed read must reject, never masquerade as an empty calendar.
function calendarRead(calendar, operation, read) {
  let timer;
  return Promise.race([
    Promise.resolve().then(read),
    new Promise((_, reject) => {
      timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
      timer.initWithCallback(() => reject(Error(
        (calendar.name || calendar.id) + "：" + operation + "超时，请检查日历连接后重试"
      )), 15000, Ci.nsITimer.TYPE_ONE_SHOT);
    }),
  ]).finally(() => timer?.cancel());
}

function readItem(calendar, id) {
  return calendarRead(calendar, "读取项目", () => calendar.getItem(id));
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
    .map(c => calendarRead(c, "读取任务", () => cal.iterate.streamToArray(filter.getItems(c)))));
  return results.flat().filter(item => item.isTodo()).map(taskView);
}

async function events(query) {
  if (!query.to) {
    const results = await Promise.all(chooseCalendars(query.calendarIds ?? null)
      .filter(c => c.getProperty("capabilities.events.supported") !== false)
      .map(c => calendarRead(c, "读取事件", () => c.getItemsAsArray(TYPE.ITEM_FILTER_TYPE_EVENT, 0, null, null))));
    return results.flat().flatMap(item => {
      const recurrence = item.recurrenceInfo;
      if (!recurrence) return [item];
      if (recurrence.isFinite) return recurrence.getOccurrences(null, null, 0);
      const next = recurrence.getNextOccurrence(cal.dtz.now());
      return next ? [item, next] : [item];
    }).map(eventView);
  }
  const start = localDate(query.from.replaceAll("-", "") + "T000000");
  const end = localDate(query.to.replaceAll("-", "") + "T000000");
  end.day++;
  const results = await Promise.all(chooseCalendars(query.calendarIds ?? null)
    .filter(c => c.getProperty("capabilities.events.supported") !== false)
    .map(c => calendarRead(c, "读取事件", () => c.getItemsAsArray(TYPE.ITEM_FILTER_TYPE_EVENT | TYPE.ITEM_FILTER_CLASS_OCCURRENCES, 0, start, end))));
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
      try { calendar.removeObserver(observer); } catch (cleanupError) { Cu.reportError(cleanupError); }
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
    try { calendar.addObserver(observer); } catch (error) { finish(error); return; }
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

  const items = await Promise.all(ids.map(id => readItem(calendar, id)));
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
    const recurrenceId = original.recurrenceId;
    if (recurrenceId.timezone.isFloating && !original.isCompleted &&
        parent.recurrenceInfo.getExceptionIds().some(date =>
          !date.timezone.isFloating && seconds(date) === seconds(recurrenceId) &&
          parent.recurrenceInfo.getExceptionFor(date)?.isCompleted)) {
      throw Error("该重复任务已有已完成记录，请刷新后调整排序");
    }
    const updated = parent.clone();
    const occurrence = original.clone();
    occurrence.parentItem = updated;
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

async function writeEvent(data, expected, recoverShift = false) {
  const calendar = calendarById(data.calendarId);
  online(calendar);
  if (!cal.acl.isCalendarWritable(calendar)) throw Error("计划日历不可写");
  const existing = await authoritative(calendar, data, await findItem(calendar, data));
  if (!sameRevision(existing?.icalString ?? null, expected) ||
      (existing && existing.getProperty(OWNER) && existing.getProperty(OWNER) !== data.owner)) {
    throw Error("计划事件发生并发修改");
  }
  if (recoverShift && (data.owner !== data.id || data.status !== "CONFIRMED" ||
      (existing && existing.getProperty(OWNER) !== data.id))) {
    throw Error("只能恢复已确认的顺延计划事件");
  }
  if (!recoverShift && existing && seconds(existing.startDate) <= Math.floor(Date.now() / 1000)) {
    throw Error("计划事件已开始，保留原事件");
  }
  if (!recoverShift && !existing && data.start <= Math.floor(Date.now() / 1000)) {
    throw Error("确认的时段已开始，请重新预览");
  }
  const item = existing ? existing.clone() : new CalEvent();
  item.calendar = calendar;
  item.id = data.id;
  item.title = data.title;
  item.startDate = utcDate(data.start);
  item.endDate = utcDate(data.end);
  item.status = data.status || "CONFIRMED";
  item.setProperty(OWNER, data.owner);
  const reasonLine = item.status === "CANCELLED" && data.cancellationReason
    ? "取消原因：" + data.cancellationReason : "";
  const description = [NOTE, reasonLine].filter(Boolean).join("\n");
  item.setProperty("DESCRIPTION", description);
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
  return plannerWrite(calendar, existing, item, async () => {
    const saved = await authoritative(calendar, data, await findItem(calendar, data));
    if (!saved) throw Error("找不到写入后的计划事件");
    const result = eventView(saved);
    if (["id", "calendarId", "owner", "title", "start", "end", "status"]
      .some(property => result[property] !== data[property]) ||
        JSON.stringify(result.alarms) !== JSON.stringify(data.alarms) ||
        saved.getAlarms().length !== data.alarms.length || !result.note.includes(NOTE) ||
        (reasonLine && !result.note.split(/\r?\n/).includes(reasonLine))) {
      throw Error("计划事件回读不一致");
    }
    return result;
  });
}

async function clearEventAlarms(ref, expected) {
  const calendar = calendarById(ref.calendarId);
  online(calendar);
  const existing = await authoritative(calendar, ref, await findItem(calendar, ref));
  if (!existing) return null;
  const view = eventView(existing);
  if (view.owner !== ref.id || !sameRevision(view.revision, expected)) throw Error("计划事件发生并发修改");
  if (view.start <= Math.floor(Date.now() / 1000) || !view.alarmCount) return view;
  if (!cal.acl.isCalendarWritable(calendar)) throw Error("计划日历不可写");
  const item = existing.clone();
  item.clearAlarms();
  return plannerWrite(calendar, existing, item, async () => {
    const saved = await authoritative(calendar, ref, await findItem(calendar, ref));
    const after = saved?.isEvent() ? eventView(saved) : null;
    if (!after || after.alarmCount ||
        ["key", "owner", "title", "start", "end", "status", "busy", "note"].some(field => after[field] !== view[field])) {
      throw Error("撤销提醒后回读不一致");
    }
    return after;
  });
}

async function closePlanSlot(ref, expected, cutoff, scheduledSplit = false) {
  const calendar = calendarById(ref.calendarId);
  online(calendar);
  const original = await authoritative(calendar, ref, await findItem(calendar, ref));
  if (!original) return null;
  if (!original.isEvent() || original.getProperty(OWNER) !== ref.id || !sameRevision(original.icalString, expected.revision)) {
    throw Error("计划事件发生并发修改");
  }
  const before = eventView(original);
  if (scheduledSplit && (before.status !== "CONFIRMED" || cutoff <= before.start || cutoff >= before.end)) {
    throw Error("切换时间必须在已确认时段内");
  }
  if (cutoff <= before.start) {
    return plannerWrite(calendar, original, null, async () => {
      if (await findItem(calendar, ref)) throw Error("删除后仍能读到取消的计划事件");
      return null;
    });
  }
  if (cutoff >= before.end) return before;
  if (!scheduledSplit && cutoff > Math.floor(Date.now() / 1000)) throw Error("取消时间不能晚于当前时间");
  const updated = original.clone();
  updated.endDate = utcDate(cutoff);
  if (!scheduledSplit) updated.clearAlarms();
  return plannerWrite(calendar, original, updated, async () => {
    const item = await authoritative(calendar, ref, await findItem(calendar, ref));
    const after = item?.isEvent() ? eventView(item) : null;
    if (!after || after.end !== cutoff || after.alarmCount !== (scheduledSplit ? before.alarmCount : 0) ||
        (scheduledSplit && JSON.stringify(after.alarms) !== JSON.stringify(before.alarms)) ||
        ["key", "owner", "title", "start", "status", "busy", "note"].some(field => after[field] !== before[field])) {
      throw Error("缩短取消事件后的日历回读不一致");
    }
    return after;
  });
}

function withoutPlannerProtection(item) {
  const updated = item.clone();
  updated.deleteProperty(OWNER);
  const description = String(item.getProperty("DESCRIPTION") || "").split(/\r?\n/)
    .filter(line => line !== NOTE).join("\n");
  if (description) updated.setProperty("DESCRIPTION", description);
  else updated.deleteProperty("DESCRIPTION");
  return updated;
}

async function releaseEvent(ref) {
  const calendar = calendarById(ref.calendarId);
  online(calendar);
  const original = await authoritative(calendar, ref, await findItem(calendar, ref));
  if (!original || original.getProperty(OWNER) !== ref.id) return;
  const updated = withoutPlannerProtection(original);
  const description = String(updated.getProperty("DESCRIPTION") || "");
  await plannerWrite(calendar, original, updated, async () => {
    const saved = await authoritative(calendar, ref, await findItem(calendar, ref));
    const before = eventView(original);
    const after = saved?.isEvent() ? eventView(saved) : null;
    if (!after || after.owner || after.note !== description ||
        ["title", "start", "end", "status", "alarmCount"].some(field => before[field] !== after[field]) ||
        JSON.stringify(before.alarms) !== JSON.stringify(after.alarms)) {
      throw Error("解除保护后的日历回读不一致");
    }
    return after;
  });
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

function mayDelete(item) {
  return cal.acl.isCalendarWritable(item.calendar) && cal.acl.userCanDeleteItemsFromCalendar(item.calendar);
}

function askToRelease(win, items, action, alternative) {
  const prompt = Services.prompt;
  const flags = prompt.BUTTON_TITLE_IS_STRING * prompt.BUTTON_POS_0 +
    prompt.BUTTON_TITLE_CANCEL * prompt.BUTTON_POS_1 +
    (alternative ? prompt.BUTTON_TITLE_IS_STRING * prompt.BUTTON_POS_2 : 0) + prompt.BUTTON_POS_1_DEFAULT;
  const names = items.map(item => "「" + (item.title || "无标题") + "」").join("、");
  return prompt.confirmEx(win, "计划事件受保护",
    `解除 ${names} 的保护后，任务计划将停止管理这些事件。`,
    flags, "解除保护并" + action, null, alternative || null, null, {});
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
  if (managed) {
    add(popup, "force-edit", "解除保护并编辑", { l10n: false, disabled: !mayEdit(item) });
    add(popup, "force-delete", "解除保护并删除", { l10n: false, disabled: !mayDelete(item) });
  }
  if (!managed && !task) add(popup, "edit", "calendar-item-context-menu-modify-menuitem", { disabled: !editable });
  separator();
  add(popup, "cut", "calendar-context-cut", { disabled: managed || !mayCut(item) });
  add(popup, "copy", "calendar-context-copy");
  add(popup, "paste", "calendar-context-paste", { disabled: !win.canPaste() });
  if (!managed) {
    if (task) {
      separator();
      add(popup, "toggle", "calendar-task-mark-completed", { disabled: !editable, checked: item.isCompleted });
      add(popup, "cancel-task", "取消任务", { l10n: false, disabled: !editable || item.isCompleted || item.status === "CANCELLED" });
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
  if (action === "complete-slot" && original.status === "CANCELLED") throw Error("任务已取消");
  if (action === "complete-slot" && original.isCompleted) return;
  if (action === "complete-slot" || action === "toggle" || (action === "progress" && progressChoices.includes(Number(value)))) {
    const percent = action === "complete-slot" ? 100 : action === "toggle" ? (original.isCompleted ? 0 : 100) : Number(value);
    updated.percentComplete = percent;
    if (percent === 0 || percent === 100) updated.isCompleted = percent === 100;
    else {
      updated.status = "IN-PROCESS";
      updated.completedDate = null;
    }
    properties = task => [task.percentComplete, task.isCompleted, task.status];
  } else if (action === "cancel-task") {
    if (original.isCompleted) throw Error("已完成任务不能取消");
    updated.status = "CANCELLED";
    properties = task => [task.status];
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
  releaseRequests = new Set();
  editors = new Set();
  windows = new Map();
  observed = new Set();

  isManaged(item) {
    if (!item) return false;
    if (typeof item.isEvent === "function") {
      return item.isEvent() && Boolean(item.calendar) && this.managed.has(key(identity(item)));
    }
    return this.managed.has(item.key);
  }

  async releaseProtection(item, cleanNote) {
    requireNoPlannerWrite(item);
    if (!this.isManaged(item)) return;
    const ref = identity(item);
    for (const fire of this.releaseRequests) await fire.async(key(ref), cleanNote);
    if (this.isManaged(item)) throw Error("无法保存解除保护，请重试");
  }

  async editProtectedEvent(win, item, open, args) {
    if (pendingPlannerWrite(item)) return win.openEventDialogForViewing(item, null);
    if (!mayEdit(item)) return win.openEventDialogForViewing(item, null);
    const decision = askToRelease(win, [item], "编辑", "仅查看");
    if (decision === 2) return win.openEventDialogForViewing(item, null);
    if (decision !== 0) return;
    try {
      await this.releaseProtection(item, true);
      const current = await findItem(item.calendar, identity(item));
      if (!current) throw Error("事件已不存在");
      return open(current, ...args);
    } catch (error) {
      Services.prompt.alert(win, "无法编辑计划事件", error.message);
    }
  }

  async commitWithProtection(receiver, commit, transaction, args) {
    // Even a transaction for the SAME event must not inherit internal permission.
    // Reject it during synchronization rather than waiting on the background queue.
    requireNoPlannerWrite(transaction.oldItem, transaction.item);
    const locked = [...new Map([transaction.oldItem, transaction.item].filter(item => this.isManaged(item))
      .map(item => [key(identity(item)), item])).values()];
    if (!locked.length) return commit.apply(receiver, [transaction, ...args]);
    const deleting = transaction instanceof CalDeleteTransaction;
    const moving = transaction instanceof CalModifyTransaction;
    if (locked.some(item => deleting ? !mayDelete(item) : !mayEdit(item))) {
      throw Error("此日历没有执行该操作的权限");
    }
    // Thunderbird records acknowledgement/snooze as an event modification.
    // Never transfer this exception to an edit, delete or calendar move.
    if (moving && this.isManaged(transaction.oldItem) && this.isManaged(transaction.item) &&
        key(identity(transaction.oldItem)) === key(identity(transaction.item)) &&
        transaction.item.getProperty(OWNER) === transaction.item.id &&
        transaction.oldItem.getProperty(OWNER) === transaction.item.id) {
      const before = eventRevisionParts(transaction.oldItem.icalString);
      const after = eventRevisionParts(transaction.item.icalString);
      if (before && after && before.body === after.body && before.reminders !== after.reminders) {
        return commit.apply(receiver, [transaction, ...args]);
      }
    }
    const decision = askToRelease(mainWindow(), locked, deleting ? "删除" : "应用修改", "打开计划");
    if (decision === 2) {
      for (const fire of this.navigation) fire.async(key(identity(locked[0]))).catch(() => {});
    }
    if (decision !== 0) throw Components.Exception("计划事件仍受保护", Cr.NS_ERROR_ABORT);
    await Promise.all(locked.map(item => this.releaseProtection(item, false)));
    const cleanNew = moving && locked.some(item => item.id === transaction.item?.id);
    const cleanOld = moving && locked.some(item => item.id === transaction.oldItem?.id);
    if (cleanNew) transaction.item = withoutPlannerProtection(transaction.item);
    const result = await commit.apply(receiver, [transaction, ...args]);
    // Undo restores the previous event fields without restoring the planner marker.
    if (cleanOld) transaction.oldItem = withoutPlannerProtection(transaction.oldItem);
    if (deleting) transaction.item = withoutPlannerProtection(transaction.item);
    return result;
  }

  emit(change) {
    for (const fire of this.subscribers) fire.async(change).catch(() => {});
  }

  calendarObserver = {
    QueryInterface: ChromeUtils.generateQI(["calIObserver"]),
    onStartBatch() {}, onEndBatch() {}, onError() {},
    onPropertyChanged: (calendar, name) => {
      if (["disabled", "capabilities.events.supported"].includes(name)) this.emit({ kind: "load" });
    },
    onPropertyDeleting: (calendar, name) => {
      if (["disabled", "capabilities.events.supported"].includes(name)) this.emit({ kind: "load" });
    },
    onLoad: calendar => {
      if (!verificationReads.has(calendar?.id)) this.emit({ kind: "load" });
    },
    onAddItem: item => this.changed(item, "add"),
    onModifyItem: (item, previous) => {
      this.changed(item, "modify", previous);
      if (previous?.isTodo() && key(identity(previous)) !== key(identity(item))) this.changed(previous);
    },
    onDeleteItem: item => this.changed(item, "delete"),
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

  changed(item, action, previous) {
    const ref = identity(item);
    const lifecycle = value => ({ status: value.status || "", completed: value.isCompleted,
      completedAt: seconds(value.completedDate), percent: value.percentComplete });
    const change = { kind: item.isTodo() ? "task" : "event", key: key(ref),
      ...(item.isTodo() ? { task: ref } : {}),
      ...(item.isTodo() && action === "modify" && previous?.isTodo() && key(identity(previous)) === key(ref)
        ? { taskLifecycle: { previous: lifecycle(previous), current: lifecycle(item) } } : {}) };
    const scope = item.isEvent() && plannerWrites.get(change.key);
    if (scope) {
      scope.notifications.push({ action, revision: item.icalString, previous: previous?.icalString,
        deliver: () => this.emit(change) });
    } else {
      this.emit(change);
    }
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
        if (extension.isManaged(item) || pendingPlannerWrite(item)) return extension.editProtectedEvent(win, item, original.bind(this), args);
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
      const wrapper = function (transaction, ...args) {
        return extension.commitWithProtection(this, commit, transaction, args);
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
        supportsEvents: c.getProperty("capabilities.events.supported") !== false,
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
      getTask: async (ref, verify) => {
        const calendar = calendarById(ref.calendarId);
        if (calendar.getProperty("disabled")) throw Error("源任务日历暂不可用");
        let item = await findItem(calendar, ref);
        if (verify) item = await authoritative(calendar, ref, item);
        if (!item) online(calendar);
        return item?.isTodo() ? taskView(item) : null;
      },
      setOrder,
      rowMenu: async (ref, options) => {
        const item = await findItem(calendarById(ref.calendarId), ref);
        if (!item) throw Error("找不到此任务或事件");
        return openRowPopup(mainWindow(), item, options, this.isManaged(item) || pendingPlannerWrite(item));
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
        if (command !== "open" && command !== "copy") requireNoPlannerWrite(item);
        if (command === "force-edit" || command === "force-delete") {
          const deleting = command === "force-delete";
          if (this.isManaged(item)) {
            if (deleting ? !mayDelete(item) : !mayEdit(item)) throw Error("此日历没有执行该操作的权限");
            if (askToRelease(win, [item], deleting ? "删除" : "编辑") !== 0) return;
            await this.releaseProtection(item, true);
          }
          const current = await findItem(item.calendar, ref);
          if (!current) throw Error("事件已不存在");
          if (deleting) {
            if (!mayDelete(current)) throw Error("此日历没有删除权限");
            online(current.calendar);
            win.calendarViewController.deleteOccurrences([current], false, false);
            return;
          }
          return executeRowCommand(win, ref, current, "edit", false);
        }
        await executeRowCommand(win, ref, item, command, this.isManaged(item) || pendingPlannerWrite(item));
      },
      openItem: async ref => {
        const item = await findItem(calendarById(ref.calendarId), ref);
        if (!item) throw Error("找不到此任务或事件");
        const win = mainWindow();
        if (this.isManaged(item) || pendingPlannerWrite(item)) win.openEventDialogForViewing(item, null);
        else win.modifyEventWithDialog(item, false);
      },
      getWordPressLogin: async () => {
        const login = await wordpressLogin();
        return login ? { scope: login.username, password: login.password } : null;
      },
      setWordPressLogin: saveWordPressLogin,
      addWordPressCertificateException,
      setManaged: async keys => { this.managed = new Set(keys); },
      releaseEvent,
      getEvent: async (ref, verify) => {
        const calendar = calendarById(ref.calendarId);
        if (verify) online(calendar);
        const existing = await findItem(calendar, ref);
        const item = verify ? await authoritative(calendar, ref, existing) : existing;
        return item?.isEvent() ? eventView(item) : null;
      },
      writeEvent,
      closePlanSlot,
      clearEventAlarms,
      calendarOffline: async id => Services.io.offline && cal.manager.getCalendarById(id)?.type === "caldav",
      deleteEvent: async (ref, expected) => {
        const calendar = calendarById(ref.calendarId);
        online(calendar);
        const item = await authoritative(calendar, ref, await findItem(calendar, ref));
        if (!item || !sameRevision(item.icalString, expected.revision) || item.getProperty(OWNER) !== expected.owner) {
          throw Error("计划事件发生并发修改");
        }
        if (seconds(item.startDate) <= Math.floor(Date.now() / 1000)) throw Error("计划事件已开始，保留原事件");
        await plannerWrite(calendar, item, null, async () => {
          if (await readItem(calendar, ref.id)) throw Error("删除后仍能读到计划事件");
          return null;
        });
      },
      onChanged: event("onChanged", this.subscribers),
      onReleaseProtection: event("onReleaseProtection", this.releaseRequests),
      onOpenPlan: event("onOpenPlan", this.navigation),
    } };
  }
};
