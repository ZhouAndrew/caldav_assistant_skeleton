import { test } from "node:test";
import assert from "node:assert/strict";
import { dailyLogEndpoint, uploadArchive, processOutbox, testWordPress } from "../application/wordpress.mjs";

const config = { enabled: true, site: "https://wordpress.test/blog/", user: "client", password: "test password" };
const archive = { day: "2026-11-29", archiveId: "event-55", logText: "复习 Anki" };
const asJSON = (body, status = 200) => new Response(JSON.stringify(body), { status });

test("sends the ZIP endpoint, Basic auth and a stable Idempotency-Key", async () => {
  const requests = [];
  let pin;
  const result = await uploadArchive(archive, config, null, async target => { pin = target; },
    async (url, options) => {
      requests.push([url, options]);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Basic " + btoa("client:test password"));
      if (options.method === "GET") return asJSON({ date: archive.day, post_id: 17 });
      assert.equal(pin.postId, 17);
      assert.equal(options.headers["Idempotency-Key"], "task-plan-event-55");
      assert.deepEqual(JSON.parse(options.body), { date: archive.day, post_id: 17, text: archive.logText });
      return asJSON({ date: archive.day, post_id: 17, duplicate: false });
    });
  assert.equal(requests[0][0], "https://wordpress.test/blog/wp-json/launcheronos/v1/daily-log/today");
  assert.equal(result.status, "sent");
  assert.throws(() => dailyLogEndpoint("http://wordpress.test"), /HTTPS/);
});

test("probes credentials with GET and distinguishes authentication from a missing diary", async () => {
  const probe = (body, status) => testWordPress(config, async (url, options) => {
    assert.equal(url, dailyLogEndpoint(config.site));
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    return asJSON(body, status);
  });
  assert.match(await probe({ date: archive.day, post_id: 17 }), /验证通过/);
  assert.match(await probe({ code: "launcheronos_diary_unbound" }, 404), /尚未绑定/);
  await assert.rejects(probe({ code: "incorrect_password" }, 401), /拒绝了用户名或应用密码/);
  await assert.rejects(probe({ code: "rest_no_route" }, 404), /找不到 WordPress 日记接口/);
});

test("does not POST to another date or a rebound post", async () => {
  async function onlyRead(_, options) {
    assert.equal(options.method, "GET");
    return asJSON({ date: archive.day, post_id: 18 });
  }
  await assert.rejects(uploadArchive({ ...archive, day: "2026-11-28" }, config, null,
    () => assert.fail("pin"), onlyRead), { code: "wrong_day" });
  await assert.rejects(uploadArchive(archive, config, { postId: 17 },
    () => assert.fail("pin"), onlyRead), { code: "target_changed" });
});

test("retries ambiguous POST with the same pinned target and idempotency key", async () => {
  const id = archive.archiveId;
  const state = { history: { [id]: archive }, outbox: { [id]: { status: "pending", attempts: 0, nextAttempt: 0 } } };
  const keys = [];
  const fetcher = async (_, options) => {
    if (options.method === "GET") return asJSON({ date: archive.day, post_id: 17 });
    keys.push(options.headers["Idempotency-Key"]);
    if (keys.length === 1) throw Error("simulated disconnect after commit");
    return asJSON({ date: archive.day, post_id: 17, duplicate: true });
  };
  const options = { state, config, persist: async () => {}, fetcher };
  await processOutbox({ ...options, now: 0 });
  assert.equal(state.outbox[id].status, "pending");
  assert.equal(state.outbox[id].target.postId, 17);
  await processOutbox({ ...options, now: 60 });
  assert.deepEqual(keys, ["task-plan-event-55", "task-plan-event-55"]);
  assert.equal(state.outbox[id].status, "sent");
});
