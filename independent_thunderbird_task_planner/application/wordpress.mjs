const RETRYABLE = new Set([409, 423, 429]);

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
    throw new DailyLogError("WordPress 请求失败（" + response.status + "）", response.status, code);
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

export async function uploadArchive(archive, config, pinned, pin, fetcher = fetch) {
  const endpoint = dailyLogEndpoint(config.site);
  const authorization = auth(config.user, config.password);
  const diary = await readDiary(fetcher, endpoint, authorization);
  if (archive.day !== diary.date) {
    throw new DailyLogError("归档日期与 WordPress 站点当天不同，保留待处理记录", 409, "wrong_day");
  }
  const target = { endpoint, user: config.user, date: diary.date, postId: diary.post_id };
  if (pinned && Object.keys(target).some(key => pinned[key] !== target[key])) {
    throw new DailyLogError("原日记绑定或账号已变化，保留待处理记录", 409, "target_changed");
  }
  if (!pinned) await pin(target);
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(archive.archiveId)) {
    throw new DailyLogError("归档标识无效", 400);
  }
  const text = archive.logText;
  const receipt = await request(fetcher, endpoint, authorization, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "task-plan-" + archive.archiveId },
    body: JSON.stringify({ date: target.date, post_id: target.postId, text }),
  });
  if (receipt?.date !== target.date || receipt.post_id !== target.postId ||
      typeof receipt.duplicate !== "boolean") {
    throw new DailyLogError("WordPress 返回的写入回执与目标不一致", 502);
  }
  return { status: "sent", date: receipt.date, postId: receipt.post_id };
}

export async function processOutbox({ state, config, persist, now, fetcher = fetch }) {
  if (!config.enabled) return;
  for (const [archiveId, entry] of Object.entries(state.outbox)) {
    if (entry.status === "sent" || entry.nextAttempt > now) continue;
    const archive = state.history[archiveId];
    try {
      const receipt = await uploadArchive(archive, config, entry.target, async target => {
        entry.target = target;
        await persist();
      }, fetcher);
      Object.assign(entry, receipt, { error: "", nextAttempt: 0 });
    } catch (error) {
      entry.status = error.code === "wrong_day" || error.code === "target_changed" ? "blocked" : "pending";
      entry.error = error instanceof DailyLogError ? error.message : "WordPress 归档尚未写入";
      entry.attempts += 1;
      entry.nextAttempt = now + (entry.status === "blocked" || error.retryable === false
        ? 3600 : Math.min(900, 30 * 2 ** Math.min(entry.attempts - 1, 5)));
    }
    await persist();
  }
}
