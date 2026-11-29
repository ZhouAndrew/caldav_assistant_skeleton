/** Canonical business source. Packaging compiles this file; never edit generated JS. */
namespace AssistantActionPlan {
  export type Action = 'start' | 'stop' | 'complete' | 'cancel';
  export interface Identity { readonly calendarId: string; readonly id: string; readonly recurrenceId?: string; }
  export interface Task extends Identity { readonly status: string; readonly percentComplete: number; readonly description?: string; }
  export interface Session { readonly version: 1; readonly identity: string; readonly token: string; readonly start: string; readonly beforeStatus: string; readonly beforePercent: number; readonly end: string | null; readonly result: Action | null; }
  export interface Changes { readonly status: string; readonly percentComplete: number; readonly description: string; }
  export interface Plan { readonly action: Action; readonly target: Identity; readonly expected: Changes; readonly nextCurrentWorkId: string | null; }
  const marker = '\n[CalDAV Assistant session v1] ';
  export interface LinkedEvent {
    readonly uid: string;
    readonly title: string;
  }
  export interface TaskPlanning {
    readonly v: 1;
    readonly estimateMinutes: number | null;
    readonly relatedEvent: LinkedEvent | null;
  }
  const planningNotice = '—— 上方正文可编辑，请保留下面一行 CalDAV Assistant 同步数据 ——';
  const planningMarker = '[CALDAV-ASSISTANT] ';

  function planningBlock(description: string): { body: string; planning: TaskPlanning | null } {
    const notices = [...description.matchAll(/^—— 上方正文可编辑，请保留下面一行 CalDAV Assistant 同步数据 ——$/gm)];
    const markers = [...description.matchAll(/^\[CALDAV-ASSISTANT\](?: |$)/gm)];
    if (notices.length === 0 && markers.length === 0) return {body: description, planning: null};
    const notice = notices[0];
    const match = markers[0];
    if (notices.length !== 1 || markers.length !== 1 ||
        typeof notice?.index !== 'number' || typeof match?.index !== 'number' ||
        description.slice(notice.index + planningNotice.length, match.index) !== '\n') {
      throw new Error('同步数据区块不完整，请在 Thunderbird 原生任务描述中检查末尾两行。');
    }
    try {
      const planning = JSON.parse(description.slice(match.index + planningMarker.length)) as Partial<TaskPlanning>;
      const {estimateMinutes, relatedEvent} = planning;
      if (planning.v !== 1 || !Object.keys(planning).every(key => ['v', 'estimateMinutes', 'relatedEvent'].includes(key)) ||
          !(estimateMinutes === null || (typeof estimateMinutes === 'number' && Number.isSafeInteger(estimateMinutes) && estimateMinutes > 0)) ||
          !(relatedEvent === null || (relatedEvent && typeof relatedEvent.uid === 'string' && relatedEvent.uid.length > 0 &&
            typeof relatedEvent.title === 'string' && Object.keys(relatedEvent).every(key => ['uid', 'title'].includes(key))))) {
        throw new Error('Invalid task planning');
      }
      const prefix = description.slice(0, notice.index);
      return {body: prefix.endsWith('\n\n') ? prefix.slice(0, -2) : prefix, planning: {v: 1, estimateMinutes, relatedEvent}};
    } catch {
      throw new Error('无法读取任务的同步数据，请检查描述末尾的 JSON。');
    }
  }

  export function readTaskPlanning(description: string): TaskPlanning {
    return planningBlock(description).planning ?? {v: 1, estimateMinutes: null, relatedEvent: null};
  }

  export function writeTaskPlanning(description: string, planning: TaskPlanning): string {
    const {body} = planningBlock(description);
    if (planning.estimateMinutes === null && planning.relatedEvent === null) return body;
    const separator = body ? '\n\n' : '';
    const updated = body + separator + planningNotice + '\n' + planningMarker + JSON.stringify(planning);
    readTaskPlanning(updated);
    return updated;
  }

  function appendSession(description: string, record: Session): string {
    // A new session belongs before the existing planning footer. Leave invalid
    // footers intact so they remain available for recovery in the native editor.
    const line = marker + JSON.stringify(record);
    const footer = description.lastIndexOf('\n\n' + planningNotice + '\n' + planningMarker);
    if (description.startsWith(planningNotice + '\n' + planningMarker)) return line + '\n\n' + description;
    if (footer === -1) return description + line;
    return description.slice(0, footer) + line + description.slice(footer);
  }

  export function identity(ref: Identity): string {
    if (!ref.calendarId || !ref.id) throw new Error('Validation: missing identity');
    return [ref.calendarId, ref.id, ref.recurrenceId || ''].map(encodeURIComponent).join('|');
  }
  export function parseIdentity(value: string | null): Identity | null {
    if (value === null) return null;
    const parts = value.split('|');
    if (parts.length !== 3) throw new Error('Validation: malformed currentWorkId');
    const [calendarId, id, recurrenceId] = parts.map(decodeURIComponent);
    if (!calendarId || !id) throw new Error('Validation: empty currentWorkId');
    return Object.freeze({calendarId, id, recurrenceId: recurrenceId || ''});
  }
  export function deriveStartAvailability(currentWorkId: string | null, selection: readonly Identity[]): boolean {
    return currentWorkId === null && selection.length === 1;
  }
  export function sameSelection(a: readonly Identity[], b: readonly Identity[]): boolean {
    return a.length === 1 && b.length === 1 && identity(a[0]!) === identity(b[0]!);
  }
  export function sessions(description: string): readonly Session[] {
    const records: Session[] = [];
    for (const raw of description.split(marker).slice(1)) {
      const line = raw.split('\n')[0] || '';
      let value: unknown;
      try { value = JSON.parse(line); } catch { throw new Error('Validation: malformed session'); }
      if (typeof value !== 'object' || value === null) throw new Error('Validation: invalid session');
      const s = value as Record<string, unknown>;
      if (s.version !== 1 || typeof s.identity !== 'string' || typeof s.token !== 'string' || !s.token ||
          typeof s.start !== 'string' || !Number.isFinite(Date.parse(s.start)) ||
          !['', 'NEEDS-ACTION', 'IN-PROCESS'].includes(String(s.beforeStatus)) ||
          typeof s.beforePercent !== 'number' || !Number.isInteger(s.beforePercent) || s.beforePercent < 0 || s.beforePercent > 99 ||
          !(s.end === null || (typeof s.end === 'string' && Number.isFinite(Date.parse(s.end)))) ||
          !(s.result === null || ['stop','complete','cancel'].includes(String(s.result))) ||
          (s.end === null) !== (s.result === null)) throw new Error('Validation: invalid session');
      records.push(Object.freeze(value as Session));
    }
    if (new Set(records.map(s => s.token)).size !== records.length || records.filter(s => s.end === null).length > 1) {
      throw new Error('Ambiguous: duplicate or multiple open sessions');
    }
    return Object.freeze(records);
  }
  export function planWorkAction(action: Action, currentWorkId: string | null, task: Task, at: string, token: string): Plan {
    if (!['start','stop','complete','cancel'].includes(action)) throw new Error('Validation: unsupported action');
    if (!Number.isFinite(Date.parse(at))) throw new Error('Validation: invalid time');
    const key = identity(task);
    const description = task.description || '';
    const history = sessions(description);
    const open = history.find(s => s.end === null);
    if (task.status === 'COMPLETED' || task.status === 'CANCELLED') throw new Error('Conflict: finished task');
    let expected: Changes;
    if (action === 'start') {
      if (currentWorkId !== null || open) throw new Error('Conflict: current work exists');
      if (!token || !Number.isInteger(task.percentComplete) || task.percentComplete < 0 || task.percentComplete > 99 ||
          !['','NEEDS-ACTION','IN-PROCESS'].includes(task.status)) throw new Error('Validation: invalid task');
      const record: Session = {version:1, identity:key, token, start:at, beforeStatus:task.status,
        beforePercent:task.percentComplete, end:null, result:null};
      expected = {status:'IN-PROCESS', percentComplete:task.percentComplete, description:appendSession(description, record)};
    } else {
      if (currentWorkId !== key) throw new Error('Conflict: not current task');
      if (!open || open.identity !== key || Date.parse(at) < Date.parse(open.start)) throw new Error('Validation: missing or wrong session');
      const closed = {...open, end:at, result:action};
      const originalLine = description.split(marker).slice(1).map(part => part.split('\n')[0]!).find(line => (JSON.parse(line) as Session).token === open.token)!;
      expected = {status: action === 'stop' ? open.beforeStatus : action === 'complete' ? 'COMPLETED' : 'CANCELLED',
        percentComplete:action === 'stop' ? open.beforePercent : action === 'complete' ? 100 : task.percentComplete,
        description:description.replace(marker + originalLine, marker + JSON.stringify(closed))};
    }
    return Object.freeze({action, target:Object.freeze({calendarId:task.calendarId,id:task.id,recurrenceId:task.recurrenceId || ''}),
      expected:Object.freeze(expected), nextCurrentWorkId:action === 'start' ? key : null});
  }
  /** Pure rule: only the exact current task, observed as terminal, may release its pointer. */
  export function planFinishedWorkReconciliation(currentWorkId: string | null, task: Task): { readonly target: Identity; readonly observedStatus: string; readonly nextCurrentWorkId: null } | null {
    if (currentWorkId === null || !['COMPLETED', 'CANCELLED'].includes(task.status)) return null;
    if (currentWorkId !== identity(task)) throw new Error('Conflict: current work changed');
    return Object.freeze({
      target: Object.freeze({calendarId:task.calendarId,id:task.id,recurrenceId:task.recurrenceId || ''}),
      observedStatus:task.status,
      nextCurrentWorkId:null,
    });
  }
  export function compare(plan: Plan, actual: Task): boolean {
    return identity(plan.target) === identity(actual) && actual.status === plan.expected.status &&
      actual.percentComplete === plan.expected.percentComplete && actual.description === plan.expected.description;
  }
}
