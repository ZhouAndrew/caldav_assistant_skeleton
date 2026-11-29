"use strict";

// Thin effect boundary. All workflow decisions and comparisons are compiled from src/core.ts.
(() => {
  let queue = Promise.resolve();

  async function clearFinishedPointer(pointer, task, steps) {
    const plan = AssistantActionPlan.planFinishedWorkReconciliation(pointer, task);
    if (!plan) return null;
    // Workflow and reconciliation writes share this serialized effect boundary.
    if (await AssistantStorage.getCurrentWorkId() !== pointer) {
      throw new Error("Conflict: current work changed during reconciliation");
    }
    await AssistantStorage.setCurrentWorkId(plan.nextCurrentWorkId);
    const actual = await AssistantStorage.getCurrentWorkId();
    if (actual !== null) throw new Error("Validation: reconciled pointer read-back mismatch");
    steps.push({operation:"write/read-back currentWorkId",success:true,expected:null,actual});
    return plan;
  }

  async function reconcileFinishedWorkNow() {
    const pointer = await AssistantStorage.getCurrentWorkId();
    if (pointer === null) return {reconciled:false};
    const ref = AssistantActionPlan.parseIdentity(pointer);
    // Only the authoritative provider read can establish a terminal Task state.
    const task = await browser.ThunderbirdCalDAV.getTask(ref.calendarId,ref.id,ref.recurrenceId || "",true);
    const plan = AssistantActionPlan.planFinishedWorkReconciliation(pointer,task);
    if (!plan) return {reconciled:false};
    const receipt = {
      id:crypto.randomUUID(),action:"reconcile-finished-work",target:plan.target,
      expected:{currentWorkId:null},actual:null,verified:false,success:false,
      startedAt:new Date().toISOString(),steps:[
        {operation:"authoritative read finished task",success:true,status:plan.observedStatus,target:plan.target}
      ]
    };
    try {
      await clearFinishedPointer(pointer,task,receipt.steps);
      receipt.actual = {currentWorkId:await AssistantStorage.getCurrentWorkId(),taskStatus:plan.observedStatus};
      receipt.verified = receipt.actual.currentWorkId === null;
      receipt.success = receipt.verified;
      receipt.reconciled = receipt.verified;
      if (!receipt.verified) throw new Error("Validation: reconciled pointer read-back mismatch");
    } catch (error) {
      receipt.error = String(error?.message || error);
    }
    receipt.completedAt = new Date().toISOString();
    return AssistantStorage.persistResult(receipt,"system");
  }

  async function execute(action, reference, selectionAtClick = null) {
    const receipt = {id:crypto.randomUUID(), action, target:reference, expected:null, actual:null,
      verified:false, success:false, startedAt:new Date().toISOString(), steps:[]};
    try {
      const selected = action === "start" ? await browser.TaskFix.getSelectedTasks() : null;
      if (action === "start" && !AssistantActionPlan.sameSelection(selectionAtClick || [], selected)) {
        throw new Error("Conflict: native selection changed");
      }
      const ref = action === "start" ? selected[0] : AssistantActionPlan.parseIdentity(await AssistantStorage.getCurrentWorkId());
      if (!ref) throw new Error("Conflict: no current work");
      receipt.target = {calendarId:ref.calendarId,id:ref.id,recurrenceId:ref.recurrenceId || ""};
      const task = await browser.ThunderbirdCalDAV.getTask(ref.calendarId,ref.id,ref.recurrenceId || "",true);
      const currentWorkId = await AssistantStorage.getCurrentWorkId();
      const at = new Date().toISOString();
      // Native Thunderbird may have finished this Task outside our four Actions.
      // Keep the requested action failed; only release its stale pointer.
      const finished = action === "start" ? null : AssistantActionPlan.planFinishedWorkReconciliation(currentWorkId,task);
      if (finished) {
        receipt.actual = task;
        receipt.steps.push({operation:"authoritative read finished task",success:true,status:finished.observedStatus,target:finished.target});
        await clearFinishedPointer(currentWorkId,task,receipt.steps);
        receipt.reconciled = true;
        throw new Error("Conflict: task already " + finished.observedStatus + "; currentWorkId cleared");
      }
      const plan = AssistantActionPlan.planWorkAction(action,currentWorkId,task,at,receipt.id);
      receipt.expected = plan.expected;
      if (action === "start" && !AssistantActionPlan.sameSelection(selected,await browser.TaskFix.getSelectedTasks())) {
        throw new Error("Conflict: native selection changed during task read");
      }
      await browser.ThunderbirdCalDAV.updateTask(ref.calendarId,ref.id,plan.expected,ref.recurrenceId || "");
      receipt.steps.push({operation:"write task",success:true,target:receipt.target,expected:plan.expected});
      const actual = await browser.ThunderbirdCalDAV.getTask(ref.calendarId,ref.id,ref.recurrenceId || "",true);
      receipt.actual = actual;
      receipt.verified = AssistantActionPlan.compare(plan,actual);
      receipt.steps.push({operation:"read-back task",success:receipt.verified,actual,expected:plan.expected});
      if (!receipt.verified) throw new Error("Validation: Task read-back mismatch");
      await AssistantStorage.setCurrentWorkId(plan.nextCurrentWorkId);
      receipt.steps.push({operation:"write/read-back currentWorkId",success:true,expected:plan.nextCurrentWorkId,actual:await AssistantStorage.getCurrentWorkId()});
      receipt.success = true;
    } catch (error) {
      receipt.error = String(error?.message || error);
    }
    receipt.completedAt = new Date().toISOString();
    const committed = await AssistantStorage.persistResult(receipt,"workflow");
    if (receipt.success && action !== "start" && globalThis.AssistantDailyLog?.queueVerifiedTaskSession) {
      try {
        const output = await AssistantDailyLog.queueVerifiedTaskSession(receipt.actual, receipt);
        if (output.queued) void AssistantDailyLog.flushOutbox().catch(() => {});
      } catch (error) {
        // The authoritative Task and currentWorkId have already committed. Output is independent.
        committed.wordpressOutput = {success:false,error:String(error?.message || error)};
        await AssistantStorage.persistResult({action:"wordpress.queue-session",success:false,summary:committed.wordpressOutput.error},"wordpress");
      }
    }
    return committed;
  }
  async function saveTaskPlanning(reference, previous, estimateMinutes, eventSelection) {
    const {calendarId, id, recurrenceId = ""} = reference;
    const api = browser.ThunderbirdCalDAV;
    let relatedEvent = previous.relatedEvent;
    if (eventSelection === null) {
      relatedEvent = null;
    } else if (eventSelection) {
      const event = await api.getEvent(eventSelection.calendarId, eventSelection.id);
      relatedEvent = {uid: event.id, title: event.title};
    }
    const task = await api.getTask(calendarId, id, recurrenceId, true);
    const description = task.description || "";
    const current = AssistantActionPlan.readTaskPlanning(description);
    if (JSON.stringify(current) !== JSON.stringify(previous)) {
      throw new Error("任务规划已在别处更新，请重新打开后再编辑。");
    }
    const updated = AssistantActionPlan.writeTaskPlanning(description, {
      v: 1, estimateMinutes, relatedEvent,
    });
    if (updated === description) return current;
    await api.updateTask(calendarId, id, {
      description: updated,
      expectedDescription: description,
    }, recurrenceId);
    const actual = await api.getTask(calendarId, id, recurrenceId, true);
    if (AssistantActionPlan.identity(actual) !== AssistantActionPlan.identity(reference) ||
        actual.description !== updated) {
      throw new Error("CalDAV 回读结果与保存内容不一致，请重新打开任务核对。");
    }
    return AssistantActionPlan.readTaskPlanning(actual.description);
  }

  function enqueue(operation) {
    const result = queue.then(operation);
    queue = result.catch(()=>{});
    return result;
  }

  function run(action,reference,selectionAtClick) {
    return enqueue(() => execute(action, reference, selectionAtClick));
  }
  globalThis.AssistantExecutor = Object.freeze({
    start:(reference,selection)=>run("start",reference,selection),
    stop:()=>run("stop",null,null),
    complete:()=>run("complete",null,null),
    cancel:()=>run("cancel",null,null),
    reconcileFinishedCurrentWork: () => enqueue(reconcileFinishedWorkNow),
    saveTaskPlanning: (reference, previous, estimateMinutes, eventSelection) =>
      enqueue(() => saveTaskPlanning(reference, previous, estimateMinutes, eventSelection)),
  });
})();
