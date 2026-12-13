# Social Automation Pack — Pinterest + X

Antigravity IDE-তে ব্যবহার করার জন্য তৈরি। Playwright UI automation, কোনো API নেই।

## সহজ ব্যবহার (Ready-to-use tool)

1. `START.bat` ডাবল-ক্লিক করুন এবং কালো server window খোলা রাখুন।
2. Dashboard থেকে Pinterest/X-এর **Login** চাপুন। আসল home feed দেখা না পর্যন্ত browser বন্ধ হবে না।
3. Dashboard-এর **Open** button দিয়ে queue folder খুলুন:
   - `C:\Users\<আপনার নাম>\Videos\Pinterest Upload Queue`
   - `C:\Users\<আপনার নাম>\Videos\X Upload Queue`
4. Media file রাখুন, তারপর Dashboard-এ **Edit** চেপে metadata পূরণ করুন।
5. প্রথমে **Test Run (safe)** চালান। এটি publish বা file move করে না।
6. Test সফল হলে **Start Posting** চাপুন। সফল file নিজে থেকে `Pinterest Posted` বা `X Posted` folder-এ যাবে।

### Premium features

- **Auto Schedule:** ১৫–১৪৪০ মিনিট interval দিন। প্রতি interval-এ সর্বোচ্চ একটি ready item post হবে; daily cap এবং one-at-a-time lock সবসময় চালু থাকে।
- **Per-item Schedule Time:** Metadata modal-এ optional date/time দিলে item-টি সেই সময়ের আগে live post হবে না।
- **Caption & Hashtags:** Metadata modal-এর `Generate Caption & Hashtags` button optional। এটি local/offline, কোনো API key, network cost বা data sharing নেই। Board ও destination link কখনো auto-fill করে না।
- **Excel/CSV report:** Activity Log-এর `Export History CSV` button successful, failed, tested, skipped এবং scheduled result download করে। File Microsoft Excel-এ খোলা যায়।
- **Readable premium UI:** বড় text, high contrast, keyboard focus এবং transparent blue/orange watercolor glass design।

সমস্যা হলে project folder-এ terminal খুলে `npm run doctor` চালান। এটি Node,
Chromium, folder এবং login session-এর অবস্থা দেখাবে।

> Dashboard-এ `Active` শুধু তখনই দেখাবে যখন সত্যিকারের authenticated cookie
> পাওয়া যায়। শুধু browser খোলা বা login page দেখা মানেই login নয়।

---

## এই প্যাকে কী আছে

```
social-automation-pack/
├── README.md              ← এই ফাইল
├── MODEL-GUIDE.md         ← কোন কাজে কোন model
├── PLAN-30-DAYS.md        ← ৩০ দিনের কৌশল
├── prompts/               ← agent-কে যা পাঠাবেন
│   ├── 00-scaffold.md
│   ├── 01-session-capture.md
│   ├── 02-pinterest-pin.md
│   ├── 03-queue-runner.md
│   ├── 04-x-poster.md
│   ├── 05-x-digest.md
│   ├── 06-metrics.md
│   ├── 90-fix-selector.md
│   ├── 91-hard-bug.md
│   └── 99-all-in-one.md   ← সব একসাথে পাঠাতে চাইলে
└── starter/               ← রেডি scaffold (Sprint 0 বাদ দেওয়ার জন্য)
    ├── AGENTS.md          ← ⭐ সবচেয়ে গুরুত্বপূর্ণ ফাইল
    ├── package.json
    ├── .gitignore
    ├── src/shared/*.js
    └── data/*.example.json
```

---

## শুরু করার ৫ ধাপ

### ধাপ ১ — Project ফোল্ডার বানান

```bash
mkdir social-automation
cd social-automation
git init
```

### ধাপ ২ — starter/ এর সব কিছু কপি করুন

`starter/` ফোল্ডারের **ভিতরের সব ফাইল** আপনার project root-এ কপি করুন।
এতে Sprint 0 পুরো বাদ যাবে।

কপি করার পর ফোল্ডার দেখতে হবে এমন:

```
social-automation/
├── AGENTS.md
├── package.json
├── .gitignore
├── src/shared/
└── data/
```

### ধাপ ৩ — Dependency ইনস্টল

```bash
npm install
npx playwright install chromium
```

### ধাপ ৪ — Antigravity-তে ফোল্ডার খুলুন

`File → Open Folder` → `social-automation`

Agent panel খুলুন: `Ctrl + L`

### ধাপ ৫ — Model বেছে নিন

`MODEL-GUIDE.md` দেখুন। ডিফল্ট: **Claude Sonnet 4.6 (Thinking)**

---

## এখন prompt পাঠাবেন কীভাবে

### ✅ পদ্ধতি ১ — একটা একটা করে (এটাই করুন)

এই ক্রমে পাঠান, প্রতিটার পর টেস্ট করে তবেই পরেরটায় যান:

| ক্রম | ফাইল | Model | সময় |
|---|---|---|---|
| ১ | `01-session-capture.md` | Sonnet 4.6 Thinking | ২০ মিনিট |
| ২ | `02-pinterest-pin.md` | Sonnet 4.6 Thinking | ৪৫ মিনিট |
| ৩ | `03-queue-runner.md` | Sonnet 4.6 Thinking | ৩০ মিনিট |
| ৪ | `04-x-poster.md` | Sonnet 4.6 Thinking | ৩০ মিনিট |
| ৫ | `05-x-digest.md` | Sonnet 4.6 Thinking | ২০ মিনিট |
| ৬ | `06-metrics.md` | Gemini 3.1 Pro (High) | ২০ মিনিট |

**প্রতিটা sprint-এর পর তিনটা কাজ:**

1. Agent যা লিখল একবার পড়ুন
2. `--dry-run` দিয়ে টেস্ট করুন
3. কাজ করলে commit: `git commit -am "sprint N: <নাম>"`

**প্রতিটা নতুন sprint = নতুন chat।** পুরনো context কম থাকলে ভুলও কম হয়।

### ⚠️ পদ্ধতি ২ — সব একসাথে

`99-all-in-one.md` পাঠান। কিন্তু জেনে রাখুন:

- Agent একসাথে ৬টা module লিখলে মানের অবনতি হয়
- একটা ভাঙলে কোথায় ভাঙল বোঝা কঠিন
- Selector ভুল হলে সব module একসাথে ভাঙবে

তাড়া থাকলেই কেবল এটা ব্যবহার করুন।

---

## গুরুত্বপূর্ণ সতর্কতা

### `private/` ফোল্ডার কখনো share করবেন না

এর ভিতরে আপনার login session থাকে — password-এর সমান। GitHub-এ push,
Drive-এ upload বা কাউকে পাঠানো যাবে না। `.gitignore`-এ ইতিমধ্যে বাদ দেওয়া আছে।

### AGENTS.md কখনো মুছবেন না

Agent প্রতিবার এটা পড়ে। এখানে লেখা আছে কী করা যাবে না —
stealth plugin নেই, auto-like নেই, API নেই। Agent যদি এসব যোগ করতে চায়,
বাতিল করে AGENTS.md মনে করিয়ে দিন।

### প্রথম ২ সপ্তাহ সব কিছু চোখের সামনে চালান

`headless: false` ডিফল্ট রাখা আছে। ব্রাউজার খুলে প্রতিটা ধাপ দেখুন।
সব স্থির হলে তবেই headless ভাববেন।

### গতির সীমা

| Platform | সপ্তাহ ১-২ | সপ্তাহ ৩-৪ | সর্বোচ্চ |
|---|---|---|---|
| Pinterest pin | ২/দিন | ৩/দিন | ৫/দিন |
| X post | ২/দিন | ৩/দিন | ৫/দিন |

Warning পেলে সাথে সাথে থামুন — Pinterest ৭ দিন, X ১৪ দিন। জেদ করবেন না।

---

## কিছু ভাঙলে

| সমস্যা | কী করবেন |
|---|---|
| Selector কাজ করছে না | `prompts/90-fix-selector.md` পাঠান |
| দুবার একই bug | `prompts/91-hard-bug.md` + Opus 4.6 Thinking |
| Session invalid | `npm run auth:pinterest` আবার চালান |
| কিছুই বুঝছেন না | `logs/errors/` এর screenshot দেখুন |

নতুন selector খোঁজার সহজ উপায়:

```bash
npx playwright codegen --load-storage=private/auth/pinterest.storage-state.json pinterest.com
```
