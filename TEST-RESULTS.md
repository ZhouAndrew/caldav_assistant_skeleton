无法打开任务结束询问，稍后重试： temporary failure
✔ explicit two-number swap offers a verified event review; no write before confirmation (122.80585ms)
✔ unbooked priority change is detected and remains pending across restart (48.642565ms)
✔ split segment prompts at its end despite next week reservation, no repeat, and later prompt again (34.794898ms)
✔ failed tab open retries; pending inquiry persists across restart and date filter (48.395448ms)
✔ an early completed task does not get a false end inquiry (24.138082ms)
✔ wall-clock end timer actively opens/focuses an inquiry without model or manual refresh (623.246739ms)
✔ reordering future tasks leaves current event start and end unchanged (33.732133ms)
✔ partial VEVENT write retains dirty order across restart and can finish on re-confirm (41.241035ms)
✔ wall-clock start is reminder only; actual start, stop and resume require explicit clicks (654.477641ms)
✔ unstarted elapsed slot never produces an actual time record or diary (25.317967ms)
✔ shelve persists, retires booked future slot, excludes task and reports estimate; unshelve does not auto-create (43.71879ms)
✔ external lifecycle transitions clear shelving even outside UI filter, never start actual clock (26.470604ms)
✔ native rapid lifecycle transition clears shelf even if later transition returns to initial status (24.43047ms)
✔ shelving an already-started actual task is rejected; another start cannot replace current pointer (22.922017ms)
✔ direct extension is rejected without preview/confirmation (13.014566ms)
✔ confirmed cancellation of current task stops counting and clears pointer (16.598946ms)
✔ native menu cancellation of shelved task clears local shelving without scheduling (21.082923ms)
✔ storage rejection rolls back actual start, stop, and shelving (22.055573ms)
✔ failed native completion and cancellation cannot stop the clock (17.941072ms)
✔ source read failure does not silently clear shelf or end actual work (23.889401ms)
✔ concurrent start clicks create exactly one session (16.399548ms)
✔ legacy confirmed diary is preserved without execution metadata (20.017682ms)
✔ all internal writes succeed through active native protection; no prompt or echo (10.441873ms)
✔ early finish and cancellation at start delete or shorten without releasing other protections (1.657012ms)
✔ concurrent UI transactions cannot borrow internal write authorization, even on the same item (4.361445ms)
✔ separate calendar and UID writes can proceed simultaneously; external notifications are still delivered (2.009316ms)
✔ provider rejection and post-write verification failure both clear scope and preserve notifications (2.441966ms)
✔ readback normalization succeeds, and actual transitions differing from the verified revision are not discarded (4.870688ms)
✔ guard still blocks manual delete/drag; explicit force release persists and cleans transaction, ordinary transactions unaffected (3.013778ms)
✔ existing concurrency revision and started-time safeguards must not be bypassed (2.803013ms)
✔ newly created event cannot be manually deleted before its managed binding is published (1.658698ms)
✔ external modification during alarm clearing cannot be accepted as the new confirmed plan (4.738988ms)
✔ runtime timeout releases UI read, absorbs late rejection, and retry succeeds (7.723752ms)
✔ refresh notification storm coalesces to one active and one trailing snapshot (0.984371ms)
✔ read error clears coalescing gate and next request can recover (1.090715ms)
✔ page-close cancels trailing refresh (0.915013ms)
✔ actual native read deadline reports calendar name, does not convert failure to empty data, retries (12.374233ms)
✔ actual background scheduler coalesces pending maintenance while serialized job is blocked (1.384543ms)
✔ manual event refresh shares serialization queue and two callers share the job (3.334872ms)
✔ self-deleted future event archived, removed from managed set; no remaining phantom lock (7.681981ms)
✔ failed deletion keeps protection and journal; retry removes only after success (4.05755ms)
✔ lost response after own deletion recovers without another delete; archived event is not guarded (0.642864ms)
✔ cancelled event which really remains in calendar keeps protection (0.40024ms)
✔ source completion at slot start removes ghost lock; shortening an ongoing event preserves its lock (0.495284ms)
✔ managed checks never drop concurrent outside notifications while waiting on another read (913.257653ms)
✔ pending deletion cannot silently delete a separately modified event (0.86767ms)
✔ real saveOrder UI function refreshes and opens order-specific review only after save (3.853457ms)
✔ real completion-card markup offers original booked segment acknowledgement, without duplicate requeue (1.990009ms)
ℹ tests 48
ℹ suites 0
ℹ pass 48
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 2372.206946
PASS: explicit shift, conflict rejection, discard, active start preservation, and interrupted write recovery
PASS: fixed booking, refresh, exact restoration, genuine external conflict, stale preview
