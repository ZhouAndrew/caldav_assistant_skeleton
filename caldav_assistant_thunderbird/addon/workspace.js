"use strict";
const $ = id => document.getElementById(id);
let actionRunning = false;
let refreshSequence = 0;
function showNotice(message, error = false) {
  $("notice").textContent=message; $("notice").className=error?"notice error":"notice";$("notice").hidden=false;
}
async function refreshAll() {
  const sequence=++refreshSequence;
  try {
    const pointer=await AssistantStorage.getCurrentWorkId();
    const selected=await browser.TaskFix.getSelectedTasks();
    const ref=AssistantActionPlan.parseIdentity(pointer);
    const task=ref ? await browser.ThunderbirdCalDAV.getTask(ref.calendarId,ref.id,ref.recurrenceId || "") : null;
    if(sequence!==refreshSequence || actionRunning) return;
    $("open-task-planning").disabled = planningBusy || !planningForm.hidden || (!ref && selected.length !== 1);
    $("no-current").hidden=pointer!==null;
    $("current-work").hidden=pointer===null;

    $("selection-status").textContent=selected.length===1 ? `已选择：${selected[0].title || selected[0].id}` : selected.length>1 ? "请只选择一个 Task。" : "请先在 Thunderbird 原生 Tasks 中选择一个 Task。";
    if(task) {
      $("current-title").textContent=task.title || "(无标题)";
      $("current-state").textContent=task.status;
      $("current-due").textContent=task.due?.icalString || "没有截止日期";
      const timing=await AssistantStorage.deriveWorkTiming(task);
      const seconds=Math.max(0,Math.floor((Date.now()-(timing.segmentStartedAtMs || Date.now()))/1000));
      $("current-elapsed").textContent=[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,"0")).join(":");
    }
  } catch(error) {showNotice(String(error?.message || error),true);}
}
async function runWorkflow(action) {
  if(actionRunning) return;
  actionRunning=true; ++refreshSequence;

  $("actions").querySelectorAll("button").forEach(b=>b.disabled=true);
  try {
    const receipt=await browser.runtime.sendMessage({type:"assistant-work-action",action});
    showNotice(receipt.success?"操作已完成并回读验证。":receipt.error || "操作失败。",!receipt.success);
  } catch(error) {showNotice(String(error?.message || error),true);}
  finally {actionRunning=false;$("actions").querySelectorAll("button").forEach(b=>b.disabled=false);await refreshAll();}
}
for(const [action,label] of [["stop","停止"],["complete","完成"],["cancel","取消"]]) {
 const button=document.createElement("button");button.textContent=label;button.dataset.action=action;
 button.addEventListener("click",()=>action==="cancel" ? $("cancel-confirm").hidden=false : runWorkflow(action));$("actions").appendChild(button);
}
$("cancel-confirm-no").addEventListener("click",()=>$("cancel-confirm").hidden=true);
$("cancel-confirm-yes").addEventListener("click",()=>{$("cancel-confirm").hidden=true;runWorkflow("cancel");});
browser.ThunderbirdCalDAV.onItemsChanged.addListener(()=>{if(!actionRunning)refreshAll();});
browser.storage.onChanged.addListener(()=>{if(!actionRunning)refreshAll();});
// Read native selection directly each tick; no Task object is cached or persisted.
setInterval(()=>{if(!actionRunning)refreshAll();},500);
// Re-entering Work also checks for a terminal Task missed while Thunderbird was closed.
void browser.runtime.sendMessage({type:"assistant-reconcile-current-work"})
  .catch(error => showNotice(String(error?.message || error),true));
refreshAll();

let planningDraft = null;
let planningBusy = false;
let planningEvents = [];
const planningForm = $("task-planning");

function localDateValue(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0"))
    .join("-");
}

function showPlanningOptions() {
  const eventList = $("planning-event");
  const linked = planningDraft.previous.relatedEvent;
  eventList.replaceChildren(new Option(linked ? linked.title || linked.uid : "未关联事件", ""));
  if (linked) eventList.add(new Option("移除当前关联", "remove"));
  planningEvents.forEach((event, index) => {
    const label = [event.start?.icalString, event.title || "(无标题)", event.calendarName]
      .filter(Boolean).join(" · ");
    eventList.add(new Option(label, String(index)));
  });
}

function setPlanningBusy(busy) {
  planningBusy = busy;
  $("open-task-planning").disabled = busy || !planningForm.hidden;
  for (const control of planningForm.elements) control.disabled = busy;
}

$("open-task-planning").addEventListener("click", async () => {
  if (planningBusy || !planningForm.hidden) return;
  setPlanningBusy(true);
  try {
    const current = AssistantActionPlan.parseIdentity(await AssistantStorage.getCurrentWorkId());
    const selected = current ? [] : await browser.TaskFix.getSelectedTasks();
    const target = current || (selected.length === 1 ? selected[0] : null);
    if (!target) throw new Error("请先在 Thunderbird 原生 Tasks 中选择一个任务。");
    const {calendarId, id, recurrenceId = ""} = target;
    const reference = {calendarId, id, recurrenceId};
    const task = await browser.ThunderbirdCalDAV.getTask(calendarId, id, recurrenceId);
    const previous = AssistantActionPlan.readTaskPlanning(task.description || "");
    planningDraft = {reference, previous};
    planningEvents = [];
    $("planning-title").textContent = task.title || "(无标题)";
    $("planning-estimate").value = previous.estimateMinutes ?? "";
    $("planning-date").value = localDateValue(new Date());
    showPlanningOptions();
    planningForm.hidden = false;
    $("notice").hidden = true;
  } catch (error) {
    showNotice(String(error?.message || error), true);
  } finally {
    setPlanningBusy(false);
    if (!planningForm.hidden) $("planning-estimate").focus();
    else void refreshAll();
  }
});

$("planning-search").addEventListener("click", async () => {
  if (planningBusy || !planningDraft) return;
  const start = $("planning-date").value;
  if (!start) {
    showNotice("请选择查找事件的起始日期。", true);
    return;
  }
  setPlanningBusy(true);
  try {
    const end = new Date(start + "T00:00");
    end.setDate(end.getDate() + 7);
    const events = await browser.ThunderbirdCalDAV.listEvents(
      "", start + "T00:00", localDateValue(end) + "T00:00"
    );
    planningEvents = events.filter(event => event.id && event.calendarId)
      .sort((a, b) => (a.start?.icalString || "").localeCompare(b.start?.icalString || ""));
    showPlanningOptions();
    showNotice(planningEvents.length ? `找到 ${planningEvents.length} 个事件。` : "这一周没有找到事件。");
  } catch (error) {
    showNotice(String(error?.message || error), true);
  } finally {
    setPlanningBusy(false);
  }
});

$("close-task-planning").addEventListener("click", () => {
  planningDraft = null;
  planningEvents = [];
  planningForm.hidden = true;
  void refreshAll();
});

planningForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (planningBusy || !planningDraft || !planningForm.reportValidity()) return;
  const {reference, previous} = planningDraft;
  const minutes = $("planning-estimate");
  const estimateMinutes = minutes.value === "" ? null : minutes.valueAsNumber;
  const selection = $("planning-event").value;
  const candidate = selection !== "" && selection !== "remove" ? planningEvents[Number(selection)] : null;
  const eventSelection = candidate ? {calendarId: candidate.calendarId, id: candidate.id} :
    selection === "remove" ? null : undefined;
  setPlanningBusy(true);
  try {
    await browser.runtime.sendMessage({
      type: "assistant-save-task-planning", reference, previous, estimateMinutes,
      ...(eventSelection === undefined ? {} : {eventSelection}),
    });
    planningDraft = null;
    planningEvents = [];
    planningForm.hidden = true;
    showNotice("任务规划已保存并回读验证。");
  } catch (error) {
    showNotice(String(error?.message || error), true);
  } finally {
    setPlanningBusy(false);
    void refreshAll();
  }
});
