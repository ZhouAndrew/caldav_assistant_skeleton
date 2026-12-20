无法打开任务结束询问，稍后重试： temporary failure
✔ explicit two-number swap offers a verified event review; no write before confirmation (209.466226ms)
✔ unbooked priority change is detected and remains pending across restart (71.07899ms)
✔ split segment prompts at its end despite next week reservation, no repeat, and later prompt again (50.852427ms)
✔ failed tab open retries; pending inquiry persists across restart and date filter (50.909731ms)
✔ an early completed task does not get a false end inquiry (36.579354ms)
✔ wall-clock end timer actively opens/focuses an inquiry without model or manual refresh (623.595635ms)
✔ reordering future tasks leaves current event start and end unchanged (27.749932ms)
✔ partial VEVENT write retains dirty order across restart and can finish on re-confirm (54.435149ms)
✔ wall-clock start is reminder only; actual start, stop and resume require explicit clicks (686.865521ms)
✔ unstarted elapsed slot never produces an actual time record or diary (36.059184ms)
✔ shelve persists, retires booked future slot, excludes task and reports estimate; unshelve does not auto-create (88.252754ms)
✔ external lifecycle transitions clear shelving even outside UI filter, never start actual clock (51.029516ms)
✔ native rapid lifecycle transition clears shelf even if later transition returns to initial status (42.897734ms)
✔ shelving an already-started actual task is rejected; another start cannot replace current pointer (39.463721ms)
✔ direct extension is rejected without preview/confirmation (30.818124ms)
✔ confirmed cancellation of current task stops counting and clears pointer (31.935605ms)
✔ native menu cancellation of shelved task clears local shelving without scheduling (33.20445ms)
✔ storage rejection rolls back actual start, stop, and shelving (16.531013ms)
✔ failed native completion and cancellation cannot stop the clock (19.357292ms)
✔ source read failure does not silently clear shelf or end actual work (18.872244ms)
✔ concurrent start clicks create exactly one session (13.802274ms)
✔ legacy confirmed diary is preserved without execution metadata (14.688215ms)
✔ elapsed-slot completion does not commit a decision before authoritative task verification (16.103477ms)
✔ failed storage of elapsed-slot requeue rolls back its decision and timer together (15.698554ms)
﹣ real Radicale: no preview write; shelving, explicit start and completion round trip (0.085ms) # SKIP
✔ all internal writes succeed through active native protection; no prompt or echo (41.330897ms)
✔ early finish and cancellation at start delete or shorten without releasing other protections (13.223171ms)
✔ concurrent UI transactions cannot borrow internal write authorization, even on the same item (27.447653ms)
✔ separate calendar and UID writes can proceed simultaneously; external notifications are still delivered (11.940261ms)
✔ provider rejection and post-write verification failure both clear scope and preserve notifications (16.876992ms)
✔ readback normalization succeeds, and actual transitions differing from the verified revision are not discarded (16.732408ms)
✔ guard still blocks manual delete/drag; explicit force release persists and cleans transaction, ordinary transactions unaffected (16.926629ms)
✔ existing concurrency revision and started-time safeguards must not be bypassed (8.635605ms)
✔ newly created event cannot be manually deleted before its managed binding is published (9.532561ms)
✔ external modification during alarm clearing cannot be accepted as the new confirmed plan (39.240574ms)
✔ runtime timeout releases UI read, absorbs late rejection, and retry succeeds (29.68075ms)
✔ refresh notification storm coalesces to one active and one trailing snapshot (0.571577ms)
✔ read error clears coalescing gate and next request can recover (3.676333ms)
✔ page-close cancels trailing refresh (3.099621ms)
✔ actual native read deadline reports calendar name, does not convert failure to empty data, retries (21.794394ms)
✔ actual background scheduler coalesces pending maintenance while serialized job is blocked (6.340936ms)
✔ manual event refresh shares serialization queue and two callers share the job (1.134708ms)
✔ self-deleted future event archived, removed from managed set; no remaining phantom lock (7.053392ms)
✔ failed deletion keeps protection and journal; retry removes only after success (1.128789ms)
✔ lost response after own deletion recovers without another delete; archived event is not guarded (2.307133ms)
✔ cancelled event which really remains in calendar keeps protection (0.447898ms)
✔ source completion at slot start removes ghost lock; shortening an ongoing event preserves its lock (1.047721ms)
✔ managed checks never drop concurrent outside notifications while waiting on another read (903.723393ms)
✔ pending deletion cannot silently delete a separately modified event (1.139883ms)
✔ real saveOrder UI function refreshes and opens order-specific review only after save (15.307134ms)
✔ real completion-card markup offers original booked segment acknowledgement, without duplicate requeue (4.612202ms)
✔ WordPress outbox: lost POST acknowledgement retries same identity without duplicate slot (79.852408ms)
✔ WordPress outbox: changed target after lost receipt blocks writing to another diary (7.994769ms)
✔ WordPress outbox: no new uploads for unconfirmed execution or mismatched date (5.836719ms)
ℹ tests 54
ℹ suites 0
ℹ pass 53
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 2830.730106
PASS: explicit shift, conflict rejection, discard, active start preservation, and interrupted write recovery
PASS: fixed booking, refresh, exact restoration, genuine external conflict, stale preview

Real Radicale 3.9.3 integration (native API adapter):
✔ real Radicale: no preview write; shelving, explicit start and completion round trip (18242.600002ms)
ℹ tests 25
ℹ suites 0
ℹ pass 25
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 20160.027152
