const RETRYABLE = new Set([409, 423, 429]);
const BINDING_ERRORS = new Map([
  ["launcheronos_diary_unbound", "WordPress 今天没有绑定日记。绑定后点「重试待上传记录」"],
  ["launcheronos_diary_invalid_binding", "WordPress 今天的日记绑定无效。修正后点「重试待上传记录」"],
  ["launcheronos_diary_ambiguous_title", "有多篇日记标题同样匹配，请在 WordPress 指定其中一篇"],
  ["slot_protocol", "请先升级 WordPress 日记插件，再重试任务日志"],
  ["launcheronos_diary_slot_modified", "任务日志在 WordPress 中已被编辑，请核对正文后重试"],
]);

export class DailyLogError extends Error {
  constructor(message, status = 0, code = "") {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = !status || status >= 500 || RETRYABLE.has(status);
  }
}

export function dailyLogEndpoint(site) {
  let url;
  try { url = new URL(site); } catch { throw new DailyLogError("WordPress 站点地址无效", 400); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new DailyLogError("请填写 HTTPS WordPress 站点地址，凭据另填", 400);
  }
  url.pathname = url.pathname.replace(/\/*$/, "") + "/wp-json/launcheronos/v1/daily-log/today";
  return url.href;
}

function auth(user, password) {
  if (!user || user.includes(":") || !password) throw new DailyLogError("WordPress 应用凭据未配置", 401);
  const bytes = new TextEncoder().encode(user + ":" + password);
  return "Basic " + btoa(String.fromCharCode(...bytes));
}

async function request(fetcher, endpoint, authorization, options) {
  let response;
  try {
    response = await fetcher(endpoint, { ...options, cache: "no-store", credentials: "omit",
      redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { Accept: "application/json", Authorization: authorization, ...options.headers } });
  } catch {
    throw new DailyLogError("无法通过 HTTPS 连接 WordPress");
  }
  let value;
  try { value = await response.json(); } catch {
    throw new DailyLogError("WordPress 返回了无效响应", response.ok ? 502 : response.status);
  }
  if (!response.ok) {
    const code = typeof value?.code === "string" && /^launcheronos_diary_[a-z_]{1,60}$/.test(value.code)
      ? value.code : "";
    const authError = response.status === 401 ? "WordPress 未接受应用密码认证" :
      code === "launcheronos_diary_forbidden" ? "WordPress 日记接口拒绝访问，请检查账号的读取和追加权限" : "";
    throw new DailyLogError(BINDING_ERRORS.get(code) || authError ||
      "WordPress 请求失败（" + response.status + "）", response.status, code);
  }
  return value;
}

async function readDiary(fetcher, endpoint, authorization) {
  const diary = await request(fetcher, endpoint, authorization, { method: "GET" });
  if (!Number.isSafeInteger(diary?.post_id) || diary.post_id <= 0 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(diary.date)) {
    throw new DailyLogError("WordPress 未返回有效的日记绑定", 502);
  }
  return diary;
}

export async function testWordPress(config, fetcher = fetch) {
  const endpoint = dailyLogEndpoint(config.site);
  const authorization = auth(config.user, config.password);
  try {
    await readDiary(fetcher, endpoint, authorization);
    return "WordPress 凭据验证通过";
  } catch (error) {
    if (error.status === 401) throw new DailyLogError("WordPress 拒绝了用户名或应用密码", 401);
    if (error.status === 403) throw new DailyLogError("WordPress 拒绝访问日记接口，请检查账号权限", 403);
    if (error.code === "launcheronos_diary_unbound") return "凭据验证通过，今天尚未绑定日记";
    if (error.code === "launcheronos_diary_invalid_binding") return "凭据验证通过，今天的日记绑定无效";
    if (error.status === 404) throw new DailyLogError("找不到 WordPress 日记接口，请检查站点地址和插件", 404);
    throw error;
  }
}

function revision(archive) {
  const completed = Number.isSafeInteger(archive.completedAt) && archive.completedAt > 0;
  const started = archive.status === "CONFIRMED" && (archive.releasedAt ?? archive.archivedAt) > archive.start;
  const rank = completed ? (archive.completionOrigin === "task" ? 3 : 2) : started ? 1 : 0;
  const at = Math.max(archive.diaryRevision ?? archive.archivedAt, completed ? archive.completedAt : 0);
  return rank + "-" + String(at).padStart(12, "0") + "-" + archive.archiveId;
}

function logText(archive) {
  if (archive.diaryText) return archive.diaryText;
  if (!archive.completedAt || archive.logText.includes(" | 实际完成 ") ||
      archive.logText.includes(" | 检测到完成 ")) return archive.logText;
  const label = archive.completionOrigin === "task" ? "实际完成 " : "检测到完成 ";
  return archive.logText + " | " + label + new Date(archive.completedAt * 1000).toISOString();
}

async function uploadSlot(slot, config, pinned, pin, fetcher) {
  const endpoint = dailyLogEndpoint(config.site);
  const authorization = auth(config.user, config.password);
  const diary = await readDiary(fetcher, endpoint, authorization);
  if (slot.day !== diary.date) {
    throw new DailyLogError(("归档日期 " + slot.day + " 与 WordPress 当前日记日期 " + diary.date + " 不同，归档已保留"), 409, "wrong_day");
  }
  if (diary.task_plan_upsert !== 1 || diary.task_plan_blocks !== 1) throw new DailyLogError("请先升级 WordPress 日记插件，再重试任务日志", 409, "slot_protocol");
  const target = { endpoint, user: config.user, date: diary.date, postId: diary.post_id };
  if (pinned.some(saved => Object.keys(target).some(key => saved[key] !== target[key]))) {
    throw new DailyLogError("原日记绑定或账号已变化，保留待处理记录", 409, "target_changed");
  }
  await pin(target);
  const receipt = await request(fetcher, endpoint, authorization, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": slot.key },
    body: JSON.stringify({ date: target.date, post_id: target.postId, text: slot.text,
      slot_revision: slot.revision, slot_blocks: true, legacy_archive_ids: slot.ids }),
  });
  if (receipt?.date !== target.date || receipt.post_id !== target.postId ||
      receipt.task_plan_upsert !== 1 || typeof receipt.duplicate !== "boolean") {
    throw new DailyLogError("WordPress 返回的写入回执与目标不一致", 502);
  }
  return { status: "sent", date: receipt.date, postId: receipt.post_id };
}

export async function processOutbox({ state, config, persist, now, fetcher = fetch }) {
  if (!config.enabled) return;
  const groups = new Map();
  for (const [id, entry] of Object.entries(state.outbox)) {
    const archive = state.history[id];
    if (!archive?.diaryDecision || archive.archiveId !== id || !/^[a-zA-Z0-9._-]{1,100}$/.test(id) ||
        !archive.taskKey || !Number.isSafeInteger(archive.start) || !Number.isSafeInteger(archive.end) ||
        !Number.isSafeInteger(archive.archivedAt) || archive.start >= archive.end) continue;
    const identity = JSON.stringify([archive.day, archive.taskKey, archive.start, archive.end]);
    if (!groups.has(identity)) groups.set(identity, []);
    groups.get(identity).push({ archive, entry, revision: revision(archive) });
  }
  for (const [identity, rows] of groups) {
    const latest = rows.reduce((a, b) => a.revision > b.revision ? a : b);
    const ids = rows.map(({ archive }) => archive.archiveId).sort();
    const text = logText(latest.archive);
    const signature = JSON.stringify([latest.revision, text, ids]);
    const entries = rows.map(row => row.entry);
    if (entries.every(entry => entry.signature === signature && (entry.status === "sent" || entry.nextAttempt > now))) continue;
    const pinned = entries.flatMap(entry => entry.target ? [entry.target] : []);
    const alreadySent = entries.every(entry => entry.status === "sent");
    const update = fields => entries.forEach(entry => Object.assign(entry, fields));
    const attempts = entries.reduce((count, entry) => entry.signature === signature ? Math.max(count, entry.attempts) : count, 0) + 1;
    try {
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
      const key = "task-slot-" + [...new Uint8Array(hash)].map(value => value.toString(16).padStart(2, "0")).join("");
      const slot = { key, day: latest.archive.day, ids, revision: latest.revision, text };
      const receipt = await uploadSlot(slot, config, pinned, async target => {
        update({ target });
        await persist();
      }, fetcher);
      update({ ...receipt, signature, error: "", nextAttempt: 0, attempts: 0 });
    } catch (error) {
      const status = BINDING_ERRORS.has(error.code) || error.code === "wrong_day" || error.code === "target_changed"
        ? "blocked" : "pending";
      if (alreadySent && error.code === "wrong_day") {
        update({ signature, error: "", nextAttempt: 0 });
      } else {
        update({ signature, status, attempts,
          error: error instanceof DailyLogError ? error.message : "WordPress 归档尚未写入",
          nextAttempt: now + (status === "blocked" || error.retryable === false
            ? 3600 : Math.min(900, 30 * 2 ** Math.min(attempts - 1, 5))) });
      }
    }
    await persist();
  }
}
