# AGENTS.md — Codex & AI Content Generation Rules for Pinterest Automation PRO

When the user or a student asks you (Codex / ChatGPT / AI Agent) to **generate Pinterest pins, titles, descriptions, alt-text, tag topics, or schedules** for this tool:

## 1. STRICT BOUNDARY — DO NOT MODIFY APPLICATION SOURCE CODE
- **NEVER edit, rewrite, or touch any file inside `src/`, `START.bat`, `package.json`, or `private/`** during content-generation tasks!
- Application updates come automatically via the built-in OTA Auto-Updater (`version.json`). Only write media files and `.json` sidecar files inside the **Pinterest Upload Queue** content directory.

## 2. WHERE TO PLACE GENERATED CONTENT
1. Read `data/automation-settings.json` -> check `"contentRoot"`.
   - If `"contentRoot"` is empty `""`, the queue root is `C:\Users\<WindowsUser>\Videos\Pinterest Automation Pro\Pinterest Upload Queue`.
   - Otherwise, the queue root is `<contentRoot>\Pinterest Upload Queue`.
2. Read `data/pinterest-boards.json` to see each account's exact synced active board names (`pinterest-1`, `pinterest-2`, etc.).
3. Place every image (`.jpg`, `.png`, `.webp`) or video (`.mp4`) inside an **active board subfolder**:
   - Images: `<Queue Root>\Account N - @handle\Images\<Exact Board Name>\<filename>.jpg`
   - Videos: `<Queue Root>\Account N - @handle\Videos\<Exact Board Name>\<filename>.mp4`
   - **Never** drop loose media directly in `Images\` or `Videos\` root without a `<Board Name>` subfolder.

## 3. EXACT `.json` SIDECAR FORMAT (1 `.json` NEXT TO EVERY MEDIA FILE)
For `<filename>.jpg`, save `<filename>.json` in the exact same board subfolder:

```json
{
  "board": "Exact Board Name",
  "title": "Natural Human Headline Under 100 Characters (Ideal: 45-80 chars)",
  "description": "2-3 natural, helpful human sentences weaving 2-3 search phrases organically without robotic AI cliches or hashtag walls. Strictly <= 480 characters.",
  "altText": "1-2 specific visual sentences describing what is literally visible in the image or video.",
  "tagTopics": [
    "Topic 1",
    "Topic 2",
    "Topic 3"
  ],
  "aiLabel": true,
  "link": ""
}
```

### Important Rules for `.json` Fields:
- **`board`**: Must match the parent board folder name 1:1.
- **`title`**: Max `100` characters. No `#hashtags` in titles.
- **`description`**: Max `480` characters. Never include raw metadata labels like `"Tagged topics:"` or `"Alt text:"` inside `description`.
- **`tagTopics`**: 2 to 4 clean Pinterest topic names (NO `#` prefix). If `data/tag-topics-allowed.json` has topics listed for that slot & board, pick strictly from that list; otherwise use real, concise Pinterest topic nouns (e.g. `"Meal Prep"`, `"Bedroom Decor"`, `"Pet Photography"`).
- **`scheduledAt`** *(optional)*: Only include `"scheduledAt": "YYYY-MM-DDTHH:mm:ss+06:00"` if the user explicitly asks to lock a pin until a future calendar date. Omit `"scheduledAt"` for normal daily queue rotation!
