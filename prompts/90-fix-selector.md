# Selector ভাঙলে

**Model:** Gemini 3.6 Flash (High) · **সময়:** ৫ মিনিট

UI বদলালে এটাই হবে আপনার সবচেয়ে বেশি ব্যবহার করা prompt।

---

## পাঠান

```
Read AGENTS.md first.

The <PLATFORM> <STEP> step failed. Debug artifacts are in logs/errors/.

Read the most recent saved HTML file there, find the correct element for
this step, and update ONLY src/shared/selectors.js.

Rules:
- Add the new pattern as an ADDITIONAL fallback in the existing array.
  Do not delete or reorder the existing patterns.
- Prefer a stable accessible name over a CSS class.
- Never use a generated class name.
- Do not touch any other file.

Tell me which pattern you added and what evidence in the HTML supports it.
```

`<PLATFORM>` আর `<STEP>` বদলান, যেমন: `pinterest` / `board selection`

---

## নিজে selector খোঁজা

Agent না পারলে codegen সবচেয়ে দ্রুত পথ:

```bash
npm run codegen:pinterest
# অথবা
npm run codegen:x
```

উইন্ডোতে হাতে কাজটা করুন — Playwright প্রতিটা ক্লিকের selector লিখে দেবে।
সেটা কপি করে agent-কে দিন:

```
Here is the selector Playwright codegen produced for the <STEP> step:

<এখানে পেস্ট>

Add it as a fallback pattern in src/shared/selectors.js. Do not remove
the existing patterns. Do not touch any other file.
```
