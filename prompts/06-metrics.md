# Sprint 6 — Metrics Logger

**Model:** Gemini 3.1 Pro (High) · **সময়:** ২০ মিনিট

Analytics পেজগুলোর DOM বিশাল — তাই এখানে লম্বা context-এর model ভালো।

---

## পাঠান

```
Read AGENTS.md first and follow it strictly.

Build src/runner/metrics.js — a READ-ONLY analytics scraper.

Navigation and date-range selection only. No other clicks.

Flow:

1. Pinterest (using the pinterest storageState):
   - open the analytics overview URL
   - set the date range to the last 30 days if a range control is present
   - read: impressions, saves, outbound clicks, engagement rate
   - also read the current follower count from the profile page

2. X (using the x storageState):
   - open the account analytics URL
   - read: impressions, profile visits, engagement rate
   - read the follower count from the profile page

3. Append one row to data/metrics.csv with these columns:
   date, pinterest_impressions, pinterest_saves, pinterest_outbound_clicks,
   pinterest_followers, x_impressions, x_profile_visits, x_followers
   Write the header row only when creating the file.

4. If any number cannot be found or parsed, write an empty cell and log a
   warning naming the metric. NEVER guess, estimate, or carry forward a
   previous value.

5. Parse abbreviated numbers correctly: 1.2K becomes 1200,
   3.4M becomes 3400000. Strip commas.

6. Print a comparison against the previous row so I can see the delta.

7. If a platform session is expired, log a warning, skip that platform,
   and still write the row with the other platform's data.

8. Standard try/catch/finally with dumpDebug on error.
```

---

## যাচাই

```bash
npm run metrics
cat data/metrics.csv
```

প্রতি শুক্রবার একবার চালান। এই CSV-ই পরে বলবে কোন সিদ্ধান্তের গেট পাস হল।

**সবচেয়ে গুরুত্বপূর্ণ কলাম:** `pinterest_outbound_clicks`। Impressions নয়,
saves নয় — কতজন আসলে আপনার site-এ গেল সেটাই টাকার সাথে সম্পর্কিত।

```bash
git add -A && git commit -m "sprint 6: metrics logger"
```
