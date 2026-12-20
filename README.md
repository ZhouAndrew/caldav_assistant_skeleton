# Thunderbird Task Planner 0.1.50
Candidate upgrade of the independent Task Planner (not the CalDAV Assistant clean-room rebuild).
Baseline: the complete 0.1.47 repair delivered 2026-12-19; XPI SHA-256
1ede9ae4afee05588119758a3d4e6ad57630b656e95066603e74f99a228bc4e7.
The old repository versions (0.1.2 and 0.1.13) are not the implementation baseline.
This development branch snapshots the previously delivered source layout under src/.
Earlier repository files/tests remain accessible in the parent commit.

## Build and test
Requires Python 3 and Node 24 (no npm dependencies).
- node --test tests/*.mjs
- node shift-test.mjs
- node shift-drift-test.mjs
- python3 build.py

The build writes a unique version/build-ID XPI in dist/ and embeds the same
ID in build-info.json. Keep the original add-on ID; do not uninstall before
upgrading. Target Thunderbird 153.1.0–153.1.* as in 0.1.47. Local build,
not AMO-signed. Real Radicale provider integration has passed with a test-only native API adapter; real Thunderbird 153.1.0/WordPress acceptance remains pending. Not a production release.

## 0.1.50 follow-up
- End-of-slot decisions, timer changes, shelving removal, and diary changes commit together in local storage, with rollback. Completion requires authoritative native readback before committing a decision.
- Real Radicale integration: install Radicale 3.9.3 into a disposable virtual environment, then run `python tests/integration/radicale_fixture.py` from that environment. It starts an authenticated loopback server, creates isolated VTODO/VEVENT collections and runs the real background with a test-only HTTP adapter. It validates preview, confirmed writes, shelving, external lifecycle changes, actual timing and stale ETag protection. This is real CalDAV storage, **not** native Thunderbird UI/Experiment execution.
- WordPress protocol regression tests cover lost responses, idempotent retry, target changes, wrong dates and no unconfirmed uploads. They simulate the server; actual WordPress acceptance remains pending.

## 0.1.49 follow-up
- Preserve legacy confirmed diaries without rewriting their actual-time fields.
- Show stopped-session accumulated time in the resume card and mark new unstarted archives as zero actual time.
- On verified completion use the native completion timestamp when valid; on cancellation use the request time, not calendar read-back delay.

## Behavior
- Calendar creation/replanning/continuation always requires the revision-checked preview token.
- A wall-clock start opens a reminder only; confirm start/resume to start the
  local timer. One currentWorkId; the confirmed slot is derived from its unique
  open session. All session times are UTC seconds. Planned and actual time are separate.
- Stop retains the task and records time, with explicit resume within the confirmed
  slot. Slot end asks for a decision; actual timing continues until stop/completion/
  cancellation or an end-of-slot decision. After a restart, an open session remains
  open and includes elapsed wall time while Thunderbird was closed.
- Shelved is independent, local and persistent; no VTODO status/priority/sequence
  change. Explicit shelving releases existing unexecuted bookings via the existing
  protected cancellation path. If release fails, the shelf remains; retry calendar
  updates. Unshelving restores eligibility but does not create calendar events.
- Actual lifecycle change clears shelving on observation (native modify notification,
  source re-read/refresh), including tasks outside the displayed filter. Normal
  content edits and ordering do not. A temporary read failure is not a deletion.
- Diary creation for new decisions requires actual start and stop; existing outbox
  and already confirmed history are retained. Multiple confirmed sessions in
  one planned slot have independent actual seconds and do not count stop gaps.
- Existing schedule estimate accounting remains planned-budget based. Actual
  session history is not used to silently replan. Remaining time is explicitly selected.
- Local shelving and execution metadata do not sync across Thunderbird profiles.
  Native VTODO and VEVENT data remain authoritative; a provider write and a local
  storage commit cannot be one cross-system transaction. Reconciliation observes
  native lifecycle changes and retries/alerts on provider failure.
