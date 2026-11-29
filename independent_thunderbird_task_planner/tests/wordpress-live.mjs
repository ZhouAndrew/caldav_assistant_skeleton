import assert from "node:assert/strict";
import { dailyLogEndpoint, uploadArchive } from "../application/wordpress.mjs";

const config = JSON.parse(process.env.PLANNER_TEST_WORDPRESS || "{}");
if (!config.site || !config.user || !config.password || config.fixture !== true) {
  throw Error("Use a disposable WordPress fixture with today's daily diary already bound.");
}
const bytes = new TextEncoder().encode(config.user + ":" + config.password);
const read = async () => {
  const response = await fetch(dailyLogEndpoint(config.site), {
    redirect: "error",
    headers: { Authorization: "Basic " + btoa(String.fromCharCode(...bytes)) },
  });
  assert.equal(response.ok, true);
  return response.json();
};

const initial = await read();
const archiveId = crypto.randomUUID();
const text = "Task planner fixture " + archiveId;
const archive = { archiveId, day: initial.date, logText: text };
const wrongPassword = { ...config, password: "invalid-" + archiveId };
await assert.rejects(uploadArchive(archive, wrongPassword, null, async () => {}),
  error => error.status === 401 || error.status === 403);
let binding;
await uploadArchive(archive, config, null, async target => { binding = target; });
await uploadArchive(archive, config, binding, () => assert.fail("Duplicate must retain its target"));
await assert.rejects(uploadArchive({ ...archive, day: "2000-01-01" }, config, null,
  () => assert.fail("Past date must not pin a target")), { code: "wrong_day" });
const verified = await read();
assert.equal(verified.post_id, initial.post_id);
assert.equal(verified.content.startsWith(initial.content), true);
assert.equal(verified.content.split(text).length - 1, 1);
console.log("Live WordPress authentication, append, duplicate retry, and cross-date rejection passed.");
