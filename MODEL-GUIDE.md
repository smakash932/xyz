# Model Guide — Antigravity IDE

Model বদলান: `Ctrl + /` অথবা chat box-এর নিচের dropdown।

---

## দ্রুত সিদ্ধান্ত

| পরিস্থিতি | Model |
|---|---|
| নতুন ফাইল লিখছি | **Claude Sonnet 4.6 (Thinking)** |
| ছোট বদল করছি | **Gemini 3.6 Flash (High)** |
| দুবার fail করেছে | **Claude Opus 4.6 (Thinking)** |

এই তিনটা মনে রাখলেই ৯০% কাজ চলে যাবে।

---

## বিস্তারিত

| কাজ | Model | কেন |
|---|---|---|
| Architecture, বড় refactor | Claude Opus 4.6 (Thinking) | সবচেয়ে গভীর reasoning, তবে ধীর — দিনে ১-২ বার |
| **সব module লেখা** | **Claude Sonnet 4.6 (Thinking)** ⭐ | Playwright-এর মতো stateful async code-এ সবচেয়ে নির্ভরযোগ্য |
| কঠিন bug | Claude Opus 4.6 (Thinking) | Sonnet দুবার হারলে এখানে যান |
| বড় HTML dump পড়ে selector বের করা | Gemini 3.1 Pro (High) | লম্বা context ভালো সামলায় |
| Selector ঠিক করা, ছোট edit | Gemini 3.6 Flash (High) | দ্রুত ও সস্তা |
| Rename, comment, format | Gemini 3.6 Flash (Low/Medium) | তুচ্ছ কাজে বড় model নষ্ট করবেন না |
| Rate-limit হলে | GPT-OSS 120B (Medium) | Fallback |

---

## Sprint অনুযায়ী

| Sprint | ফাইল | Model |
|---|---|---|
| 0 | `00-scaffold.md` | Gemini 3.6 Flash (High) — বা `starter/` কপি করে বাদ দিন |
| 1 | `01-session-capture.md` | Claude Sonnet 4.6 (Thinking) |
| 2 | `02-pinterest-pin.md` | Claude Sonnet 4.6 (Thinking) |
| 3 | `03-queue-runner.md` | Claude Sonnet 4.6 (Thinking) |
| 4 | `04-x-poster.md` | Claude Sonnet 4.6 (Thinking) |
| 5 | `05-x-digest.md` | Claude Sonnet 4.6 (Thinking) |
| 6 | `06-metrics.md` | Gemini 3.1 Pro (High) |

---

## তিনটা পরামর্শ

**১. Prompt ইংরেজিতে দিন**
Code model-গুলো ইংরেজিতে বেশি নির্ভুল। আমার সাথে বাংলায় কথা চলবে,
কিন্তু agent-কে ইংরেজিতেই বলুন। প্যাকের সব prompt ইংরেজিতে লেখা।

**২. Thinking mode চালু রাখুন**
"(Thinking)" লেখা model-গুলো লেখার আগে পরিকল্পনা করে। Playwright-এ
timing ও state-এর ব্যাপার আছে, তাই এখানে পার্থক্য স্পষ্ট।

**৩. এক sprint = এক chat**
নতুন module মানে নতুন conversation। এক chat-এ ৬টা module লিখলে
agent আগের সিদ্ধান্ত ভুলে যায়, বা উল্টোটা করে বসে।
