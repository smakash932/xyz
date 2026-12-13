# সব একসাথে (তাড়া থাকলে)

**Model:** Claude Opus 4.6 (Thinking) — এখানে সবচেয়ে বড় modelই লাগবে

> ⚠️ **এটা সুপারিশ করি না।** একসাথে ৬টা module লিখলে:
> - selector অনুমান দিয়ে ভরা থাকবে, যাচাই হবে না
> - একটা ভাঙলে কোথায় ভাঙল বোঝা যাবে না
> - রোলব্যাক করার commit থাকবে না
>
> একটা একটা করে পাঠালে মোট সময় বেশি লাগে না, কিন্তু ফল অনেক ভালো।

---

## পাঠান

```
Read AGENTS.md first and follow it strictly. It overrides anything below
that conflicts with it.

I want you to build a Pinterest + X publishing system with Playwright UI
automation. Build it in SIX stages, in this exact order.

CRITICAL PROCESS RULE:
After finishing each stage, STOP. Print what you built, print the exact
dry-run command to test it, and wait for me to say "next" before starting
the following stage. Do not run ahead. Do not scaffold future stages.

---

STAGE 1 — src/auth/capture-session.js
Manual login session capturer.
- CLI: --platform=pinterest | x
- launchPersistentContext with a per-platform profile dir, headless false
- Navigate to the platform home, print instructions, wait for Enter on stdin
- Verify a session cookie exists, warn (names only, never values) if not
- Save storageState to private/auth/<platform>.storage-state.json, chmod 600
- Save on SIGINT so Ctrl+C does not waste the manual login
- Never type credentials. The human logs in.

STAGE 2 — src/platforms/pinterest/create-pin.js
createPin({ boardName, title, description, link, mediaPath, dryRun, headless })
- Reuse the saved storageState; throw SESSION_EXPIRED if logged out
- Upload via the hidden file input, then waitForUploadComplete
- Fill title, description, destination link
- Select the board by visible name; if not found, throw listing the board
  names that WERE visible
- dryRun does everything except the final publish click
- Return { ok, published, pinUrl, reason }

STAGE 3 — src/runner/queue.js + src/runner/scheduler.js
- Item schema: id, platform, status, scheduledAt (+06:00), board, title,
  description, link, text, media, sourceAsset, attempts, lastError
- Strictly sequential, one context at a time, never parallel
- Hard daily cap per platform, default 5
- Skip duplicate sourceAsset published today; skip duplicate title+link
- Retry twice with 30s then 120s backoff, then mark failed
- Stop the whole run immediately on SESSION_EXPIRED
- Randomized 90 to 240 second wait between items
- Run summary to logs/runs/<date>.json
- Flags: --dry-run --limit=N --cap=N --platform= --headless
- Timezone Asia/Dhaka. No cron library.

STAGE 4 — src/platforms/x/post.js
postToX({ text, mediaPath, dryRun, headless })
- Same session and error handling pattern as Pinterest
- Optional single media attachment via the hidden file input
- Wait for media processing before enabling the post click
- Then wire the x route into scheduler.js, reusing the existing cap,
  retry, and dedupe logic. Do not duplicate runner code.
- No threads, polls, or quote posts.

STAGE 5 — src/platforms/x/digest.js  (READ-ONLY)
- Read keywords from data/keywords.json
- Search each keyword, Top tab, bounded scrolling (max 8 scrolls)
- Collect handle, postUrl, snippet, reply/repost/like counts
- Write data/digest/<date>.csv, print the top 5
- NEVER click like, repost, follow, reply, or bookmark

STAGE 6 — src/runner/metrics.js  (READ-ONLY)
- Read Pinterest impressions, saves, outbound clicks, followers
- Read X impressions, profile visits, followers
- Append a row to data/metrics.csv, header on first write
- Parse 1.2K and 3.4M correctly; write empty and warn if not found
- Never guess a number

---

Start with STAGE 1 only. Stop when it is done.
```

---

## কিভাবে চালাবেন

প্রতিটা stage শেষে agent থামবে। আপনি:

1. dry-run করে দেখুন
2. `git commit -am "stage N"`
3. তারপর শুধু লিখুন: `next`

Agent যদি না থেমে সব লিখে ফেলে, থামিয়ে বলুন:

```
You skipped the stop-after-each-stage rule. Revert everything after
Stage 1, then wait for my confirmation before continuing.
```
