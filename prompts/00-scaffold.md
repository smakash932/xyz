# Sprint 0 — Scaffold

**Model:** Gemini 3.6 Flash (High) · **সময়:** ৫ মিনিট

> ⚡ `starter/` ফোল্ডারটা কপি করলে **এই sprint পুরো বাদ**। সরাসরি Sprint 1-এ যান।

---

## পাঠান

```
Read AGENTS.md first and follow it strictly.

Create the project scaffold only. No platform logic yet.

1. package.json
   - ESM, private, node >= 20, dependency: playwright
   - scripts: auth:pinterest, auth:x, pin:create, x:post, x:digest,
     run:queue, run:queue:dry, metrics

2. .gitignore
   - node_modules, private/, .env, logs/, media/,
     data/content-queue.json, data/published.json, data/metrics.csv

3. src/shared/paths.js
   - Resolve ROOT from import.meta.url, never from process.cwd()
   - Export PRIVATE_DIR, AUTH_DIR, PROFILES_DIR, DATA_DIR, MEDIA_DIR,
     LOGS_DIR, ERROR_DIR, RUNS_DIR, QUEUE_FILE, PUBLISHED_FILE
   - Export authFileFor(platform), profileDirFor(platform), ensureDirs()
   - Export todayInDhaka() returning YYYY-MM-DD in Asia/Dhaka

4. src/shared/logger.js
   - createLogger(prefix) with info, warn, error, step(n, message)
   - ISO timestamp on every line, no emoji

5. src/shared/debug.js
   - dumpDebug(page, label): save full-page screenshot and page HTML to
     logs/errors/<label>-<iso>.png and .html
   - Must never throw. Return the base path.

6. src/shared/ui.js
   - findVisible(page, candidates, timeoutMs): first visible locator or null
   - textLocators(scope, patterns): expand regex array into
     button/menuitem/link/text locators
   - waitForEnabled(page, locator, timeoutMs)
   - waitForUploadComplete(page, timeoutMs)

7. src/shared/selectors.js
   - Skeleton with pinterest and x keys holding regex arrays
   - Header comment stating ALL selectors live in this file

8. Empty dirs with .gitkeep: src/auth, src/platforms/pinterest,
   src/platforms/x, src/runner, data, media, logs/errors, logs/runs, private

Do not write any platform automation yet.
When finished, print the exact install commands I need to run.
```

---

## যাচাই

```bash
npm install
npx playwright install chromium
node -e "import('./src/shared/paths.js').then(m => { m.ensureDirs(); console.log('ok', m.ROOT) })"
```

শেষ command `ok /path/to/project` প্রিন্ট করলে হয়েছে।

```bash
git add -A && git commit -m "sprint 0: scaffold"
```
