# Sprint 2 — Pinterest Pin Creator

**Model:** Claude Sonnet 4.6 (Thinking) · **সময়:** ৪৫ মিনিট

সবচেয়ে গুরুত্বপূর্ণ module — এটাই traffic আনবে। সময় নিন।

---

## পাঠান

```
Read AGENTS.md first and follow it strictly.

Build src/platforms/pinterest/create-pin.js.

Export an async function:
  createPin({ boardName, title, description, link, mediaPath,
              dryRun = false, headless = false })

Flow:

1. Resolve mediaPath to an absolute path and confirm the file exists.
   Throw a clear error naming the missing file if not.

2. Load storageState from authFileFor('pinterest').
   If the file is missing, throw with the exact command to fix it.
   Create the context with browser.newContext({ storageState, locale: 'en-US',
   viewport: { width: 1366, height: 850 } }).

3. Go to the pin builder URL from selectors.js.
   Immediately check looksLoggedOut(). If logged out, dump debug and throw
   a SESSION_EXPIRED error telling me to re-run the auth script.

4. Find the hidden file input and setInputFiles(absoluteMediaPath).
   Do not click a visible upload button first unless the input is absent.

5. Call waitForUploadComplete(page).

6. Fill title, description, and destination link using findVisible with
   the selector fallback arrays. If a field cannot be found, dump debug
   and throw naming which field failed.

7. Select the board by visible name:
   - open the board picker
   - type boardName into the board search field
   - click the exact matching option
   - if no exact match, dump debug and throw with the list of board names
     that WERE visible, so I can fix the queue entry

8. Wait for the publish button to be enabled via waitForEnabled.

9. If dryRun is true: log the full payload, call dumpDebug(page,
   'pinterest-dryrun'), and return { ok: true, published: false,
   reason: 'dry-run' } WITHOUT clicking publish.

10. Otherwise click publish and wait for a success indicator.
    Capture the resulting pin URL if visible.

11. Return { ok, published, pinUrl, reason, artifacts }.

12. Wrap everything in try/catch/finally. On error call dumpDebug then
    rethrow. Always close context and browser in finally.

All text patterns go in src/shared/selectors.js under the pinterest key.
Do not hardcode any selector inside this module.

Add a CLI block supporting:
  --board --title --description --link --media --dry-run --headless

When done, print the exact dry-run command.
```

---

## যাচাই

```bash
# প্রথমে media/ ফোল্ডারে একটা ছবি রাখুন

node src/platforms/pinterest/create-pin.js \
  --board="Small Space Ideas" \
  --title="Test pin title" \
  --description="Test description for dry run" \
  --link="https://example.com" \
  --media="./media/test.png" \
  --dry-run
```

ব্রাউজার খুলবে, সব ফিল্ড ভরবে, publish চাপবে না। চোখে দেখে নিন।

সব ঠিক হলে `--dry-run` বাদ দিয়ে **একটা** আসল pin দিন।

---

## Selector না পেলে

```bash
npm run codegen:pinterest
```

Codegen উইন্ডোতে হাতে একটা pin বানান — প্রতিটা ক্লিকের selector নিজেই লিখে দেবে।
সেগুলো `selectors.js`-এ fallback হিসেবে যোগ করুন।

```bash
git add -A && git commit -m "sprint 2: pinterest pin creator"
```
