# কঠিন Bug — দুবার fail করেছে

**Model:** Claude Opus 4.6 (Thinking)

একই bug-এ তৃতীয়বার না লেখার চেষ্টা করার আগে এটা পাঠান।

---

## পাঠান

```
Read AGENTS.md first.

This has now failed twice. Stop writing code and diagnose first.

Before you edit any file:

1. State your top 3 hypotheses for the root cause, most likely first.
2. For each, tell me what specific evidence would confirm or rule it out
   (a log line, an element in the saved HTML, a timing measurement).
3. Tell me which files or artifacts you need to read to check them.
4. Propose the smallest possible change to test the most likely hypothesis.

Do not edit any file until I reply.
```

---

## এরপরও না হলে — বাইরে বের হন

```
Stop. Let's isolate this outside the project.

Write a single standalone file /tmp/probe.js that does the absolute
minimum to reproduce the failure:
- load the saved storageState
- go to the one page involved
- perform only the single failing step
- print what it finds and dump the HTML

No shared helpers, no imports from src/. Everything inline in one file
so we can see exactly what happens with nothing else in the way.
```

---

## পালানোর পথ

৩০ মিনিটের বেশি আটকে থাকলে **সেই ধাপটা হাতে করুন** আর পরের module-এ যান।

মনে রাখবেন: automation হলো সময় বাঁচানোর জন্য। একটা board-selection bug-এ
তিন ঘণ্টা গেলে সেই সময়ে হাতে ৫০টা pin দেওয়া যেত।
