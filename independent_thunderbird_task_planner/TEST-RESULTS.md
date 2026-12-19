无法打开任务结束询问，稍后重试： temporary failure
✔ explicit two-number swap offers a verified event review; no write before confirmation (45.272895ms)
✔ unbooked priority change is detected and remains pending across restart (20.76923ms)
✔ split segment prompts at its end despite next week reservation, no repeat, and later prompt again (14.264544ms)
✔ failed tab open retries; pending inquiry persists across restart and date filter (25.179343ms)
✔ an early completed task does not get a false end inquiry (9.598356ms)
✔ wall-clock end timer actively opens/focuses an inquiry without model or manual refresh (608.737026ms)
✔ reordering future tasks leaves current event start and end unchanged (13.130535ms)
✔ partial VEVENT write retains dirty order across restart and can finish on re-confirm (20.324761ms)
✔ wall-clock start is reminder only; actual start, stop and resume require explicit clicks (627.22587ms)
✔ unstarted elapsed slot never produces an actual time record or diary (10.93529ms)
✔ shelve persists, retires booked future slot, excludes task and reports estimate; unshelve does not auto-create (19.370194ms)
✔ external lifecycle transitions clear shelving even outside UI filter, never start actual clock (11.760061ms)
✔ native rapid lifecycle transition clears shelf even if later transition returns to initial status (11.7028ms)
✔ shelving an already-started actual task is rejected; another start cannot replace current pointer (10.015124ms)
✔ direct extension is rejected without preview/confirmation (7.11158ms)
✔ confirmed cancellation of current task stops counting and clears pointer (7.468198ms)
✔ native menu cancellation of shelved task clears local shelving without scheduling (7.948641ms)
✔ all internal writes succeed through active native protection; no prompt or echo (12.900059ms)
✔ early finish and cancellation at start delete or shorten without releasing other protections (2.473966ms)
✔ concurrent UI transactions cannot borrow internal write authorization, even on the same item (4.069269ms)
✔ separate calendar and UID writes can proceed simultaneously; external notifications are still delivered (2.664894ms)
✔ provider rejection and post-write verification failure both clear scope and preserve notifications (2.944024ms)
✔ readback normalization succeeds, and actual transitions differing from the verified revision are not discarded (2.041505ms)
✔ guard still blocks manual delete/drag; explicit force release persists and cleans transaction, ordinary transactions unaffected (2.667307ms)
✔ existing concurrency revision and started-time safeguards must not be bypassed (2.121585ms)
✔ newly created event cannot be manually deleted before its managed binding is published (2.114104ms)
✔ external modification during alarm clearing cannot be accepted as the new confirmed plan (3.283486ms)
✔ runtime timeout releases UI read, absorbs late rejection, and retry succeeds (6.434431ms)
✔ refresh notification storm coalesces to one active and one trailing snapshot (0.457759ms)
✔ read error clears coalescing gate and next request can recover (0.284408ms)
✔ page-close cancels trailing refresh (0.188443ms)
✔ actual native read deadline reports calendar name, does not convert failure to empty data, retries (7.25744ms)
✔ actual background scheduler coalesces pending maintenance while serialized job is blocked (2.00538ms)
✔ manual event refresh shares serialization queue and two callers share the job (1.251425ms)
✔ self-deleted future event archived, removed from managed set; no remaining phantom lock (3.848456ms)
✔ failed deletion keeps protection and journal; retry removes only after success (0.596178ms)
✔ lost response after own deletion recovers without another delete; archived event is not guarded (0.681967ms)
✔ cancelled event which really remains in calendar keeps protection (0.612683ms)
✔ source completion at slot start removes ghost lock; shortening an ongoing event preserves its lock (0.627936ms)
✔ managed checks never drop concurrent outside notifications while waiting on another read (902.533105ms)
✔ pending deletion cannot silently delete a separately modified event (0.698983ms)
✔ real saveOrder UI function refreshes and opens order-specific review only after save (1.959371ms)
✔ real completion-card markup offers original booked segment acknowledgement, without duplicate requeue (0.790981ms)
ℹ tests 43
ℹ suites 0
ℹ pass 43
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1589.905732
PASS: explicit shift, conflict rejection, discard, active start preservation, and interrupted write recovery
PASS: fixed booking, refresh, exact restoration, genuine external conflict, stale preview
