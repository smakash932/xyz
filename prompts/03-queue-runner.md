# Sprint 3 — Queue Runner

**Model:** Claude Sonnet 4.6 (Thinking) · **সময়:** ৩০ মিনিট

এখানেই সব সুরক্ষার নিয়ম বসবে — daily cap, duplicate প্রতিরোধ, sequential run।

---

## পাঠান

```
Read AGENTS.md first and follow it strictly.

Build the content queue runner. Two files:

A) src/runner/queue.js — pure data layer, no browser code

  - loadQueue(): read data/content-queue.json, return []
    with a warning if the file does not exist
  - validateItem(item): return an array of problems. Required fields:
    id, platform, status, scheduledAt, media.
    Pinterest also requires board, title, description, link.
    X also requires text.
  - dueItems(items, now): status === 'queued' AND scheduledAt <= now
  - markStatus(id, status, patch): update the item and write the file back
    atomically (write to a temp file, then rename)
  - appendPublished(record): append to data/published.json
  - publishedToday(platform): count today's entries using todayInDhaka()

B) src/runner/scheduler.js — the main loop

  Behavior:
  - Strictly sequential. One browser context at a time. Never parallel.
  - Hard daily cap per platform, default 5, override with --cap=N
  - Before each item, re-check the cap and stop cleanly when reached
  - Skip if the same sourceAsset already published today
  - Skip if an identical title+link pair exists in published.json
  - Route pinterest items to createPin(); leave a clear TODO comment
    for the x route that Sprint 4 will fill in
  - On success: markStatus done, appendPublished
  - On failure: increment attempts, store lastError, retry up to 2 times
    with 30s then 120s backoff, then markStatus failed
  - If the error is SESSION_EXPIRED, stop the entire run immediately
    and print the auth command. Do not burn through the rest of the queue.
  - Between items, wait a randomized 90 to 240 seconds. Log the wait.
  - Write a run summary JSON to logs/runs/<date>.json
  - Print a final table: attempted, published, skipped, failed

  Flags: --dry-run, --limit=N, --cap=N, --platform=pinterest|x, --headless

Item schema:
  id, platform, status (queued|publishing|done|failed|skipped),
  scheduledAt (ISO with +06:00), board, title, description, link,
  text, media, sourceAsset, attempts, lastError

Timezone is Asia/Dhaka for all date logic.
Do not install or use any cron library.

Also copy data/content-queue.example.json to data/content-queue.json
if the real file does not exist yet.
```

---

## যাচাই

```bash
cp data/content-queue.example.json data/content-queue.json
# scheduledAt তারিখগুলো আজকের করে নিন

npm run run:queue:dry
```

দেখুন: ক্রম ঠিক আছে? Cap কাজ করছে? দুই item-এর মাঝে অপেক্ষা হচ্ছে?

```bash
git add -A && git commit -m "sprint 3: queue runner"
```
