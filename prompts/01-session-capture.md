# Sprint 1 — Session Capture

**Model:** Claude Sonnet 4.6 (Thinking) · **সময়:** ২০ মিনিট

এটাই পুরো system-এর ভিত্তি। এটা ঠিকমতো না হলে বাকি কিছুই চলবে না।

---

## পাঠান

```
Read AGENTS.md first and follow it strictly.

Build src/auth/capture-session.js — a manual login session capturer.

CLI:
  node src/auth/capture-session.js --platform=pinterest
  node src/auth/capture-session.js --platform=x

Requirements:

1. Validate --platform against the PLATFORMS list in src/shared/paths.js.
   Exit with a clear message if invalid or missing.

2. Call ensureDirs() before anything else.

3. Launch chromium with chromium.launchPersistentContext using the
   per-platform profile dir from profileDirFor(platform).
   Options: headless false, viewport null, acceptDownloads false.
   Do not set a custom user agent. Do not add any stealth options.

4. Navigate to the platform home URL from src/shared/selectors.js.

5. Print clear multi-line instructions telling me to:
   - log in manually in the opened window
   - complete any 2FA or captcha myself
   - wait until the normal home feed is visible
   - then press Enter in this terminal

6. Wait for Enter using readline on stdin.

7. On Enter, verify the session:
   - read context.cookies()
   - Pinterest: look for a session cookie on a pinterest.com domain
   - X: look for the auth_token cookie on an x.com domain
   - If not found, print a warning listing only the cookie NAMES found
     (never the values) and ask whether to save anyway

8. Save with context.storageState({ path: authFileFor(platform) }).
   Then chmod 600 the file where the OS supports it, wrapped in try/catch.

9. Print the saved path and a reminder that private/ is gitignored.

10. Handle SIGINT: save state before exiting so a Ctrl+C does not
    waste the manual login.

11. Always close the context in a finally block.

Hard constraints:
- Never type or store a username or password.
- Never print cookie values, tokens, or storage state contents.
- Do not add a login-detection retry loop that clicks anything.

When done, print both npm commands to run.
```

---

## যাচাই

```bash
npm run auth:pinterest
# ব্রাউজার খুলবে → হাতে লগইন করুন → feed দেখা পর্যন্ত অপেক্ষা → Enter

npm run auth:x

ls -la private/auth/
```

দুটি `.storage-state.json` ফাইল থাকলে হয়েছে।

**সতর্কতা:** এই ফাইল দুটি password-এর সমান। কখনো commit, upload বা share করবেন না।

```bash
git add -A && git commit -m "sprint 1: session capture"
```
