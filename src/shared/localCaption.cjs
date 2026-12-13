const fs = require('fs');
const path = require('path');

/**
 * Unified 100% Free ($0 Cost) Local Text-File Caption & Post Details Resolver
 * Shared across Fb Pro Tools (:4522) & Facebook Playwright UI Automation (:4521).
 *
 * Handles ALL human, batch-list, upload-kit, Bangla/Spanish/English, and AI/Sheet formats seamlessly:
 *   1. Sidecar file: <media_folder>/<video_or_image_name>.txt (or parent folder)
 *   2. Explicit [FILE] name.mp4 / FILE NAME: name.mp4 / FILE: name.mp4 blocks (even with --- underlines or === UPLOAD KIT === banners!)
 *   3. [Bracket] / === Header === / ## Header multi-paragraph blocks
 *   4. Numbered list blocks: "1) 01_My_Video.mp4", "11. 11_My_Video.mp4", "001 - Recipe Title"
 *   5. --- separated blocks (with smart header+body merge when --- underlines a header)
 *   6. Plain AI / Sheet blocks (Filename or Title: / Description: / Hashtags:)
 *   7. Single-line Pipe / Double-Colon: "Video Name | Caption #hashtags"
 *   8. [DEFAULT] or template.txt fallback
 *
 * Built-in fast mtime+size cache so folders with 1,000+ images resolve in <1ms.
 */
class LocalCaptionResolver {
  static _parseCache = new Map();
  static _dirCache = new Map();
  static _siblingCache = new Map();
  static _DIR_CACHE_TTL_MS = 3000;

  static _readdirCached(dir) {
    if (!dir) return null;
    const now = Date.now();
    const hit = this._dirCache.get(dir);
    if (hit && (now - hit.ts) < this._DIR_CACHE_TTL_MS) {
      return hit.files;
    }
    try {
      if (!fs.existsSync(dir)) {
        this._dirCache.set(dir, { ts: now, files: null });
        return null;
      }
      const files = fs.readdirSync(dir);
      this._dirCache.set(dir, { ts: now, files });
      return files;
    } catch {
      this._dirCache.set(dir, { ts: now, files: null });
      return null;
    }
  }

  static MASTER_FILENAMES = [
    'posts.txt',
    'captions.txt',
    'details.txt',
    'post_details.txt',
    'seo_titles_descriptions_hashtags.txt',
    'description.txt',
    'descriptions.txt',
    'upload_titles_and_hashtags.txt',
    'upload_details_and_hashtags.txt',
    'titles.txt'
  ];

  static MEDIA_EXT_RE = /\.(mp4|mov|mkv|avi|webm|jpg|jpeg|png|webp|gif|avif|txt|md)$/i;
  static VIDEO_OR_IMG_EXT_RE = /\.(mp4|mov|mkv|avi|webm|jpg|jpeg|png|webp|gif|avif)$/i;
  static IGNORE_TXT_FILE_RE = /^(?:readme|leeme|titulos(?:\s*\(\d+\))?|titulos[-_]|preparaciones[-_]primer[-_]comentario|recetas[-_]y[-_]preparaciones[-_]primer[-_]comentario)/i;

  // Render/version/retry suffixes on media files that shouldn't break matching or leak into titles
  static VERSION_SUFFIX_RE = /(?:[-_\s]+(?:rebuild(?:[-_]?v\d+)?|edited|failed|reupload|copy|pro[-_ ]?(?:max|v\d+)|v\d+))+$/i;

  // Technical/metadata lines inside Upload Kits that must NEVER be pasted into social captions
  static TECHNICAL_JUNK_LINE_RE = /^(?:specs|style|audio\s*\/?\s*voice|voice|transition|format|formato|uso|estado|total\s+videos?|মোট\s+ভিডিও|পেইজ\s*[০-৯\d]+\s*[:—–-]|page\s*\d+\s*[—–:-])\s*[:|—–-]/iu;
  static UPLOAD_KIT_BANNER_RE = /^={2,}\s*.*?(?:upload\s+kit|upload\s+details|all\s+\d+\s+videos|seo\s+টাইটেল).*?={2,}$/iu;
  static SECTION_STOP_HEADER_RE = /^(?:alt(?:ernative)?\s+titles?(?:\s+options?)?|pinned\s+comment|first\s+comment|thumbnail(?:\s+text)?|cover(?:\s+text)?|visual\s+notes?|production\s+notes?)\s*[:—–-]*\s*$/iu;

  // Standalone label-only lines
  static STANDALONE_LABEL_RE = /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\s*_\-•📌📝🎬🏷️#]+)?(?:filename\s*\/\s*title|video\s*title|post\s*title(?:\s*\/\s*hook)?|reel\s*title|pin\s*title|file\s*name|filename|file|title|post\s*details|details|description|suggested\s*caption|post\s*caption(?:\s*\([^)]*\))?|caption(?:\s*\([^)]*\))?|body|hashtags?|tags?|(?:video|reel|post|clip|pin|item)\s*#?\d+)\s*[:;\-—–]*\s*[*_]*$/iu;

  // Inline label prefixes at start of a line
  static INLINE_LABEL_RE = /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\s*_\-•📌📝🎬🏷️]+)?(?:filename\s*\/\s*title|video\s*title|post\s*title(?:\s*\/\s*hook)?|reel\s*title|pin\s*title|file\s*name|filename|title|post\s*details|details|description|suggested\s*caption|post\s*caption(?:\s*\([^)]*\))?|caption(?:\s*\([^)]*\))?|body|hashtags?|tags?)\s*(?:[:;]|[-—–]\s+)\s*[*_]*\s*/iu;

  // Inline file reference inside a block body (e.g. "FILE: 01_Alberta...mp4" or "VIDEO: Why People...mp4")
  static BODY_FILE_REF_RE = /^(?:\[file\]\s*|file\s*name\s*[:;=]\s*|filename\s*[:;=]\s*|file\s*[:;=]\s*|video\s*[:;=]\s*).+\.(?:mp4|mov|mkv|avi|webm|jpg|jpeg|png|webp|gif)$/iu;

  static stripQuotes(str) {
    return String(str || '').trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '').trim();
  }

  static stripVersionSuffix(str) {
    if (!str) return '';
    const withoutExt = String(str).replace(this.MEDIA_EXT_RE, '').trim();
    return withoutExt.replace(this.VERSION_SUFFIX_RE, '').trim();
  }

  static normalizeKey(str) {
    if (!str) return '';
    return String(str)
      .normalize('NFKC')
      .replace(this.MEDIA_EXT_RE, '')
      .replace(/[\u2018\u2019'`]/g, '')
      .replace(/[\u201C\u201D"]/g, '')
      .replace(/[\p{P}\p{S}_—–\-]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  static stripLeadingNumber(norm) {
    return String(norm || '').replace(/^\d+\s+/, '').trim();
  }

  static originalFileTitle(fileName) {
    if (!fileName) return '';
    let base = String(path.basename(String(fileName), path.extname(String(fileName))))
      .replace(/^[a-z0-9_]+__/i, '') // strip Merged Folder prefix if present
      .replace(this.VERSION_SUFFIX_RE, '') // strip _failed, _edited, -rebuild-v2, _v4, _PRO_MAX
      .trim();
    return base;
  }

  static cleanDisplayTitle(fileName) {
    return this.originalFileTitle(fileName);
  }

  static stripLabelLine(line) {
    if (!line) return '';
    let s = String(line).trim();
    if (!s) return '';
    if (this.STANDALONE_LABEL_RE.test(s)) return '';
    if (this.TECHNICAL_JUNK_LINE_RE.test(s)) return '';
    if (this.UPLOAD_KIT_BANNER_RE.test(s)) return '';
    if (this.BODY_FILE_REF_RE.test(s)) return '';
    for (let i = 0; i < 2; i++) {
      const next = s.replace(this.INLINE_LABEL_RE, '').trim();
      if (next === s) break;
      s = next;
    }
    s = s.replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1').trim();
    if (this.STANDALONE_LABEL_RE.test(s)) return '';
    if (this.TECHNICAL_JUNK_LINE_RE.test(s)) return '';
    return s;
  }

  static cleanCaptionText(text) {
    if (!text) return '';
    const rawLines = String(text).replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let prevBlank = false;
    let skippingExtraSection = false;

    for (const raw of rawLines) {
      const trimmed = raw.trim();
      if (!trimmed) {
        if (out.length > 0 && !prevBlank && !skippingExtraSection) {
          out.push('');
          prevBlank = true;
        }
        continue;
      }
      if (/^[-=_*]{3,}$/.test(trimmed)) continue;
      if (this.UPLOAD_KIT_BANNER_RE.test(trimmed)) continue;
      if (this.TECHNICAL_JUNK_LINE_RE.test(trimmed)) continue;
      if (this.BODY_FILE_REF_RE.test(trimmed)) continue;

      if (this.SECTION_STOP_HEADER_RE.test(trimmed)) {
        skippingExtraSection = true;
        continue;
      }
      // Resume if hashtags section appears after an ignored section (e.g. ALT TITLES -> HASHTAGS)
      if (skippingExtraSection && /^(?:hashtags?|tags?)\s*[:;]?\s*$/iu.test(trimmed)) {
        skippingExtraSection = false;
        continue;
      }
      if (skippingExtraSection && /^#[\p{L}\p{N}_]+/u.test(trimmed)) {
        skippingExtraSection = false;
      }
      if (skippingExtraSection) continue;

      // Strip trailing status tags like "[HECHA - verificada, PNG]" from Spanish story lists
      const withoutStatusBracket = trimmed.replace(/\s*\[(?:hecha|pendiente|verificad[oa])[^\]]*\]\s*$/iu, '').trim();
      const cleaned = this.stripLabelLine(withoutStatusBracket);
      if (!cleaned) continue;
      out.push(cleaned);
      prevBlank = false;
    }
    return out.join('\n').trim();
  }

  static stripCommentLines(rawContent) {
    if (!rawContent) return '';
    return String(rawContent)
      .replace(/\r\n?/g, '\n')
      .replace(/^\uFEFF/, '')
      .split('\n')
      .filter(line => {
        const t = line.trim();
        if (/^#(?:[=\s].*|$)/.test(t) || /^\/\//.test(t)) return false;
        return true;
      })
      .join('\n')
      .trim();
  }

  static _extractCleanTitleFromKey(keyStr) {
    let s = this.stripQuotes(keyStr);
    s = s.replace(/^\[file\]\s*/iu, '').trim();
    for (let i = 0; i < 3; i++) {
      const next = s.replace(/^(?:(?:video|reel|post|clip|pin|item)\s*#?\d+\s*[:;=—–\-]+\s*|#?\d+\s*[).:]\s+|[-*•]\s+|(?:filename\s*\/\s*title|file\s*name|filename|file|video\s*name|video\s*title|video|post\s*title|reel\s*title|pin\s*title|title)\s*(?:[:;=]|[-—–]\s+)\s*)/iu, '').trim();
      if (next === s) break;
      s = next;
    }
    s = this.stripQuotes(s);
    s = s.replace(this.MEDIA_EXT_RE, '').trim();
    s = this.stripQuotes(s);
    s = s.replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1').trim();
    return s;
  }

  static _extractFirstLineTitle(cleanedBody, fallbackTitle = '') {
    const firstLine = (String(cleanedBody || '').split('\n').map(l => l.trim()).find(Boolean) || '');
    const withoutTags = firstLine.replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').trim();
    return (withoutTags || fallbackTitle).slice(0, 250).trim();
  }

  static scoreKeyMatch(entryNormKey, mediaNormKey) {
    if (!entryNormKey || !mediaNormKey) return 0;
    if (entryNormKey === mediaNormKey) return 100;

    const eNoVer = this.normalizeKey(this.stripVersionSuffix(entryNormKey));
    const mNoVer = this.normalizeKey(this.stripVersionSuffix(mediaNormKey));
    if (eNoVer && mNoVer && eNoVer === mNoVer && eNoVer.length >= 4) {
      return 96;
    }

    const eNoNum = this.stripLeadingNumber(eNoVer || entryNormKey);
    const mNoNum = this.stripLeadingNumber(mNoVer || mediaNormKey);
    if (eNoNum && mNoNum && eNoNum === mNoNum && eNoNum.length >= 6 && eNoNum.split(' ').length >= 2) {
      return 92;
    }

    const shorter = entryNormKey.length <= mediaNormKey.length ? entryNormKey : mediaNormKey;
    const longer = entryNormKey.length <= mediaNormKey.length ? mediaNormKey : entryNormKey;
    if (shorter.length >= 12 && longer.startsWith(shorter) && (shorter.length / longer.length) >= 0.72) {
      return 84;
    }

    if (eNoNum && mNoNum) {
      const s2 = eNoNum.length <= mNoNum.length ? eNoNum : mNoNum;
      const l2 = eNoNum.length <= mNoNum.length ? mNoNum : eNoNum;
      if (s2.length >= 12 && l2.startsWith(s2) && (s2.length / l2.length) >= 0.72) {
        return 78;
      }
    }

    return 0;
  }

  /**
   * Extract explicit Title from raw block body (handles both inline "TITLE: Foo" and multiline "TITLE:\nFoo")
   */
  static _extractExplicitTitleFromRawBody(bodyStr) {
    const norm = String(bodyStr || '').replace(/\r\n/g, '\n');
    // 1. Multiline: "TITLE:\nThe Real-Life Fairytale Lake..."
    const multi = /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\s*_\-•📌🎬]+)?(?:video\s*title|post\s*title(?:\s*\/\s*hook)?|reel\s*title|pin\s*title|title)\s*[:;]\s*\n+\s*([^\n]+)/imu.exec(norm);
    if (multi && multi[1]) {
      return multi[1].replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1').trim();
    }
    // 2. Inline: "Title: The Real-Life Fairytale Lake..."
    const rawLines = norm.split('\n');
    for (const ln of rawLines) {
      const tm = /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\s*_\-•📌🎬]+)?(?:video\s*title|post\s*title(?:\s*\/\s*hook)?|reel\s*title|pin\s*title|title)\s*(?:[:;]|[-—–]\s+)\s*(.+)$/iu.exec(ln.trim());
      if (tm && tm[1]) {
        return tm[1].replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1').trim();
      }
    }
    return '';
  }

  /**
   * Parse a master .txt file into { entries: Map<normKey, { rawKey, title, description, bodyOnly, altText, link, tagTopics }>, defaultTemplate: string|null }
   */
  static parseMasterText(rawContent, knownKeys = []) {
    const entries = new Map();
    let defaultTemplate = null;
    if (!rawContent || !rawContent.trim()) return { entries, defaultTemplate };

    const text = this.stripCommentLines(rawContent);
    if (!text) return { entries, defaultTemplate };

    const addEntry = (keyStr, bodyStr, explicitTitle = '', isNumberedOrFileHeader = false) => {
      const cleanedKey = this._extractCleanTitleFromKey(keyStr);
      const k = this.normalizeKey(cleanedKey || keyStr);
      if (!k) return;

      // Optional Pinterest/extra fields before cleaning
      const rawBodyNorm = String(bodyStr || '').replace(/\r\n/g, '\n');
      const altMatch = /^(?:alt(?:[\s_-]*text)?)\s*:\s*(.+)$/im.exec(rawBodyNorm);
      const linkMatch = /^(?:link|url)\s*:\s*(https?:\/\/\S+)/im.exec(rawBodyNorm);
      const topicsMatch = /^(?:tag[\s_-]*topics?|topics?)\s*:\s*(.+)$/im.exec(rawBodyNorm);

      // Remove Alt Text / Link / Topics lines from social body so they don't paste into captions
      const bodyWithoutPinFields = rawBodyNorm
        .replace(/^(?:alt(?:[\s_-]*text)?|link|url|board|tag[\s_-]*topics?|topics?)\s*:\s*.+$/gim, '')
        .trim();

      const cleanedBody = this.cleanCaptionText(bodyWithoutPinFields);
      if (!cleanedBody) return;
      if (k === 'default' || k === 'template' || k === 'all' || k === '*') {
        defaultTemplate = cleanedBody;
        return;
      }

      const explicitTitleFromBody = this._extractExplicitTitleFromRawBody(bodyWithoutPinFields);

      let parsedTitle;
      if (explicitTitleFromBody) {
        parsedTitle = this.stripLabelLine(explicitTitleFromBody);
      } else if (isNumberedOrFileHeader || /^(?:0\d+\b|\d+_|\d+\s*[-–—])/.test(cleanedKey)) {
        parsedTitle = this._extractFirstLineTitle(cleanedBody, cleanedKey);
      } else {
        parsedTitle = this.stripLabelLine(explicitTitle || this._extractFirstLineTitle(cleanedBody, cleanedKey)) || cleanedKey;
      }

      let parsedDetails = cleanedBody;
      const normTitle = this.normalizeKey(parsedTitle);
      const firstLineNorm = this.normalizeKey(cleanedBody.split('\n')[0] || '');
      const bodyNorm = this.normalizeKey(cleanedBody);
      if (normTitle && !isNumberedOrFileHeader && !firstLineNorm.includes(normTitle) && !bodyNorm.includes(normTitle)) {
        parsedDetails = `${parsedTitle}\n\n${cleanedBody}`;
      }

      const entryObj = {
        rawKey: String(keyStr).trim(),
        title: parsedTitle,
        description: parsedDetails,
        bodyOnly: cleanedBody,
        altText: altMatch ? altMatch[1].trim() : '',
        link: linkMatch ? linkMatch[1].trim() : '',
        tagTopics: topicsMatch ? topicsMatch[1].split(/[,;]+/).map(s => s.trim()).filter(Boolean) : []
      };

      entries.set(k, entryObj);

      // Also index stripped version-suffix key if different
      const noVerKey = this.normalizeKey(this.stripVersionSuffix(cleanedKey || keyStr));
      if (noVerKey && noVerKey !== k && !entries.has(noVerKey)) {
        entries.set(noVerKey, entryObj);
      }
    };

    const lines = text.split('\n');

    // PASS A: Explicit [FILE] name.mp4 / FILE NAME: name.mp4 / FILENAME: name.mp4 anchors!
    // Handles Canada/USA/UK/Australia Upload Kits AND Bangla [FILE] + --- + === files cleanly.
    const explicitFileAnchors = [];
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      const mBracketFile = /^\[file\]\s*(.+)$/iu.exec(trimmed);
      const mFileName = /^(?:file\s*name|filename)\s*[:;=]\s*(.+)$/iu.exec(trimmed);
      if (mBracketFile && mBracketFile[1]) {
        explicitFileAnchors.push({ lineIdx: i, key: mBracketFile[1].trim() });
      } else if (mFileName && mFileName[1]) {
        explicitFileAnchors.push({ lineIdx: i, key: mFileName[1].trim() });
      }
    }

    if (explicitFileAnchors.length > 0) {
      for (let a = 0; a < explicitFileAnchors.length; a++) {
        const cur = explicitFileAnchors[a];
        let endLineIdx = a + 1 < explicitFileAnchors.length ? explicitFileAnchors[a + 1].lineIdx : lines.length;
        // Trim trailing "VIDEO #02" / "---" header belonging to the next anchor
        while (endLineIdx > cur.lineIdx + 1) {
          const prev = lines[endLineIdx - 1].trim();
          if (!prev || /^[-=_*]{3,}$/.test(prev) || /^(?:video|reel|post|clip|pin|item)\s*#?\d+\s*$/iu.test(prev)) {
            endLineIdx--;
          } else {
            break;
          }
        }
        const bodySlice = lines.slice(cur.lineIdx + 1, endLineIdx).join('\n').trim();
        addEntry(cur.key, bodySlice, '', true);
      }
      if (entries.size > 0) {
        return { entries, defaultTemplate };
      }
    }

    // PASS B: [Bracket Header] or === Header === or ## Header blocks (ignoring Upload Kit / Page Banner headers)
    const headerRegex = /^(?:\[([^\][\n]+)\]|={3,}\s*([^=\n]+?)\s*={3,}|#{2,}\s*([^\n]+))\s*$/gm;
    const headers = [];
    let match;
    while ((match = headerRegex.exec(text)) !== null) {
      const rawLine = match[0].trim();
      const keyCandidate = (match[1] || match[2] || match[3] || '').trim();
      if (!keyCandidate) continue;
      if (/^file$/i.test(keyCandidate)) continue;
      if (this.UPLOAD_KIT_BANNER_RE.test(rawLine)) continue;
      if (/^(?:hecha|pendiente|verificad)/i.test(keyCandidate)) continue;
      headers.push({
        key: keyCandidate,
        start: match.index,
        bodyStart: match.index + match[0].length
      });
    }

    if (headers.length > 0) {
      for (let i = 0; i < headers.length; i++) {
        const cur = headers[i];
        const nextStart = i + 1 < headers.length ? headers[i + 1].start : text.length;
        const blockBody = text.slice(cur.bodyStart, nextStart).replace(/^\s*---+\s*$/gm, '').trim();
        addEntry(cur.key, blockBody);
      }
    }

    // PASS C: Blocks separated by --- (merging header-only blocks underlined by --- with their following body!)
    if (entries.size === 0 && /^\s*---+\s*$/m.test(text)) {
      const rawBlocks = text.split(/^\s*---+\s*$/m).map(b => b.trim()).filter(Boolean);
      const mergedBlocks = [];
      for (let i = 0; i < rawBlocks.length; i++) {
        const blk = rawBlocks[i];
        const nonEmptyLines = blk.split('\n').map(l => l.trim()).filter(Boolean);
        // If a block is just 1-2 header lines (e.g. "VIDEO #01\nFILE: foo.mp4" or "[Title]") and next block has the body, merge them!
        if (
          nonEmptyLines.length <= 2 &&
          i + 1 < rawBlocks.length &&
          (nonEmptyLines.length === 1 || /^(?:file|video|reel|pin|title)/i.test(nonEmptyLines[0]))
        ) {
          mergedBlocks.push(blk + '\n' + rawBlocks[i + 1]);
          i++;
        } else {
          mergedBlocks.push(blk);
        }
      }

      for (const block of mergedBlocks) {
        const multilineTitleField = /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\s*_\-•📌🎬]+)?(?:filename\s*\/\s*title|file\s*name|filename|file|video\s*name|video\s*title|pin\s*title|title)\s*:\s*\n\s*([^\n]+)/imu.exec(block);
        const inlineTitleField = /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\s*_\-•📌🎬]+)?(?:filename\s*\/\s*title|file\s*name|filename|file|video\s*name|video\s*title|pin\s*title|video|title)\s*(?:[:;]|[-—–]\s+)\s*([^\n]+)$/imu.exec(block);
        if (multilineTitleField && multilineTitleField[1]) {
          const keyVal = multilineTitleField[1].replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1').trim();
          const rest = block.replace(multilineTitleField[0], '').trim();
          addEntry(keyVal, rest || keyVal, keyVal, this.VIDEO_OR_IMG_EXT_RE.test(keyVal));
        } else if (inlineTitleField && inlineTitleField[1] && !/^#?\d+$/.test(inlineTitleField[1].trim())) {
          const keyVal = inlineTitleField[1].replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1').trim();
          const rest = block.replace(inlineTitleField[0], '').trim();
          addEntry(keyVal, rest || keyVal, keyVal, this.VIDEO_OR_IMG_EXT_RE.test(keyVal));
        } else {
          const cleanedBlock = this.cleanCaptionText(block);
          const cLines = cleanedBlock.split('\n').map(l => l.trim()).filter(Boolean);
          if (cLines.length >= 2) {
            const firstLine = cLines[0];
            const rest = cLines.slice(1).join('\n').trim();
            addEntry(firstLine, rest, '', this.VIDEO_OR_IMG_EXT_RE.test(firstLine) || /^\d+\s*[).\-]/.test(firstLine));
          }
        }
      }
    }

    // PASS D: Single-line "Video Title | Post Details..." or "Video Title :: Post Details..."
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('//')) continue;
      if (this.TECHNICAL_JUNK_LINE_RE.test(line)) continue;
      const sepMatch = /^([^|:=\n]+?)\s*(?:\||::|=>)\s*(.+)$/.exec(line);
      if (sepMatch) {
        const key = sepMatch[1].trim();
        const val = sepMatch[2].replace(/\\n/g, '\n').trim();
        const nk = this.normalizeKey(this._extractCleanTitleFromKey(key));
        if (nk && !entries.has(nk)) {
          addEntry(key, val);
        }
      }
    }

    // PASS E: Smart Numbered / Filename / Recipe Index ("001 - Title") / Story List ("014. Title") Block Detection
    if (entries.size === 0) {
      const knownNormSet = new Set(
        (knownKeys || []).map(k => this.normalizeKey(k)).filter(k => k.length >= 3)
      );

      const blockStarts = [];
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i].trim();
        if (!raw) continue;
        if (this.TECHNICAL_JUNK_LINE_RE.test(raw)) continue;

        const unquoted = this.stripQuotes(raw.replace(/^(?:#?\d+\s*[).:]\s+|[-*•]\s+)/, '').trim());
        const hasMediaExt = this.VIDEO_OR_IMG_EXT_RE.test(unquoted);
        const isNumberedHeader = /^(?:\d+\s*[).]\s+\S+|\d{2,4}\s*[-–—]\s+\S+)/.test(raw) && !/#\S+/.test(raw);

        const candidateTitle = this._extractCleanTitleFromKey(raw);
        const normLine = this.normalizeKey(candidateTitle);
        const matchedKnown = normLine.length >= 3 && knownNormSet.has(normLine);

        const explicitStart = /^(?:\d+\s*[.)]\s*)?(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\s*_\-•📌🎬]+)?(?:file\s*name|filename|file|video\s*name|video\s*title|pin\s*title|video|title)\s*(?:[:;]|[-—–]\s+)\s*(.+)$/iu.exec(raw);

        if (hasMediaExt || isNumberedHeader || matchedKnown) {
          blockStarts.push({
            lineIdx: i,
            key: (/^\d{2,4}\s*[-–—]\s+/.test(raw) ? raw : (candidateTitle || raw)),
            rawHeaderLine: raw,
            includeFirstLine: false,
            isFileHeader: true
          });
        } else if (explicitStart && explicitStart[1] && !this.STANDALONE_LABEL_RE.test(raw)) {
          const prevNonEmpty = i > 0 ? lines[i - 1].trim() : '';
          const lastStart = blockStarts.length ? blockStarts[blockStarts.length - 1] : null;
          if (!lastStart || !prevNonEmpty || (i - lastStart.lineIdx > 2 && knownNormSet.size === 0)) {
            blockStarts.push({
              lineIdx: i,
              key: explicitStart[1].trim(),
              rawHeaderLine: raw,
              includeFirstLine: true,
              isFileHeader: this.VIDEO_OR_IMG_EXT_RE.test(explicitStart[1])
            });
          }
        }
      }

      if (blockStarts.length > 0) {
        for (let b = 0; b < blockStarts.length; b++) {
          const cur = blockStarts[b];
          const endIdx = b + 1 < blockStarts.length ? blockStarts[b + 1].lineIdx : lines.length;
          const bodySlice = lines.slice(cur.includeFirstLine ? cur.lineIdx : cur.lineIdx + 1, endIdx).join('\n').trim();
          if (!cur.includeFirstLine && !bodySlice) {
            // Single-line numbered story lists like "014. La casa que la familia se peleó [HECHA - verificada]"
            const numStoryMatch = /^0*(\d{1,4})\.\s+(.+)$/.exec(cur.rawHeaderLine);
            if (numStoryMatch) {
              const storyNum = numStoryMatch[1].padStart(3, '0');
              const cleanStoryTitle = numStoryMatch[2].replace(/\s*\[[^\]]*\]\s*$/g, '').trim();
              if (cleanStoryTitle) {
                addEntry(`Historia_${storyNum}`, cleanStoryTitle, cleanStoryTitle, false);
              }
            }
            continue;
          }
          addEntry(cur.key, bodySlice, cur.key, cur.isFileHeader);
        }
      }
    }

    return { entries, defaultTemplate };
  }

  static _parseFileCached(txtPath, siblingMediaKeys = []) {
    const stat = fs.statSync(txtPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 4 * 1024 * 1024) {
      return { entries: new Map(), defaultTemplate: null };
    }
    const cached = this._parseCache.get(txtPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.parsed;
    }
    const content = fs.readFileSync(txtPath, 'utf-8');
    const parsed = this.parseMasterText(content, siblingMediaKeys);
    this._parseCache.set(txtPath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
    return parsed;
  }

  static _collectSiblingMediaKeys(mediaDir) {
    if (!mediaDir) return [];
    const now = Date.now();
    const cached = this._siblingCache.get(mediaDir);
    if (cached && (now - cached.ts) < this._DIR_CACHE_TTL_MS) {
      return cached.keys;
    }
    const keys = [];
    const files = this._readdirCached(mediaDir);
    if (!files) return keys;
    try {
      const limit = Math.min(files.length, 300);
      for (let i = 0; i < limit; i++) {
        const f = files[i];
        if (this.VIDEO_OR_IMG_EXT_RE.test(f)) {
          const stem = path.basename(f, path.extname(f));
          const stripped = stem.replace(/^[a-z0-9_]+__/i, '');
          keys.push(stem);
          if (stripped !== stem) keys.push(stripped);
        }
      }
    } catch {}
    this._siblingCache.set(mediaDir, { ts: now, keys });
    return keys;
  }

  /**
   * Resolve caption & post details for a given media file path.
   * Checks <mediaDir> FIRST (e.g. Reels/ or Images/), then <parentDir>, then extraDirs.
   */
  static resolve(mediaPath, extraDirs = []) {
    if (!mediaPath) return { found: false };
    const mediaDir = path.dirname(mediaPath);
    const parentDir = path.dirname(mediaDir);
    const fileName = path.basename(mediaPath);
    const stem = path.basename(fileName, path.extname(fileName));
    const strippedStem = stem.replace(/^[a-z0-9_]+__/i, '');
    const versionStrippedStem = this.stripVersionSuffix(strippedStem);
    const cleanTitle = this.cleanDisplayTitle(fileName);

    const candidateKeys = Array.from(new Set([
      this.normalizeKey(fileName),
      this.normalizeKey(stem),
      this.normalizeKey(strippedStem),
      this.normalizeKey(versionStrippedStem),
      this.normalizeKey(cleanTitle)
    ].filter(Boolean)));

    const siblingMediaKeys = [
      ...this._collectSiblingMediaKeys(mediaDir),
      stem,
      strippedStem,
      versionStrippedStem
    ];

    const searchDirs = [mediaDir, parentDir, ...(extraDirs || []).filter(Boolean)];
    const uniqueDirs = [...new Set(searchDirs.map(d => path.resolve(d)))];

    // 1. Check exact sidecar <video_or_image_name>.txt first
    for (const dir of uniqueDirs) {
      const dirFiles = this._readdirCached(dir);
      if (!dirFiles) continue;
      try {
        const sidecarName = dirFiles.find(f =>
          /\.txt$/i.test(f) &&
          !this.IGNORE_TXT_FILE_RE.test(f) &&
          !this.MASTER_FILENAMES.includes(f.toLowerCase()) &&
          candidateKeys.includes(this.normalizeKey(f.replace(/\.txt$/i, '')))
        );
        if (sidecarName) {
          const sidecarPath = path.join(dir, sidecarName);
          const raw = fs.readFileSync(sidecarPath, 'utf-8').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '').trim();
          const explicitTitle = this._extractExplicitTitleFromRawBody(raw);
          const cleanedFull = this.cleanCaptionText(raw);
          if (cleanedFull) {
            const title = explicitTitle ? this.stripLabelLine(explicitTitle) : this._extractFirstLineTitle(cleanedFull, cleanTitle);
            return {
              found: true,
              source: sidecarPath,
              title,
              description: cleanedFull
            };
          }
        }
      } catch {}
    }

    // 2. Check Master & Batch .txt files in mediaDir first, then parentDir, then extraDirs
    let fallbackTemplate = null;
    let fallbackTemplateSource = '';

    for (const dir of uniqueDirs) {
      const dirFiles = this._readdirCached(dir);
      if (!dirFiles) continue;
      let txtFiles = [];
      try {
        const allTxt = dirFiles.filter(f => /\.txt$/i.test(f) && !this.IGNORE_TXT_FILE_RE.test(f));
        if (allTxt.length === 0) continue;
        const priority = LocalCaptionResolver.MASTER_FILENAMES;
        txtFiles = [
          ...allTxt.filter(f => priority.includes(f.toLowerCase())),
          ...allTxt.filter(f => !priority.includes(f.toLowerCase())).sort((a, b) => a.localeCompare(b))
        ];
      } catch { continue; }

      let bestHit = null;
      for (const txtName of txtFiles) {
        const txtPath = path.join(dir, txtName);
        try {
          const { entries, defaultTemplate } = this._parseFileCached(txtPath, siblingMediaKeys);

          // Fast direct lookup first (O(1))
          for (const ck of candidateKeys) {
            if (entries.has(ck)) {
              const hit = entries.get(ck);
              bestHit = {
                score: 100,
                found: true,
                source: txtPath,
                title: hit.title || cleanTitle,
                description: hit.description,
                altText: hit.altText || '',
                link: hit.link || '',
                tagTopics: hit.tagTopics || []
              };
              break;
            }
          }

          // Fuzzy prefix/number-stripped lookup if exact key didn't hit
          if (!bestHit || bestHit.score < 100) {
            for (const [entryKey, hit] of entries.entries()) {
              for (const ck of candidateKeys) {
                const score = this.scoreKeyMatch(entryKey, ck);
                if (score > 0 && (!bestHit || score > bestHit.score)) {
                  bestHit = {
                    score,
                    found: true,
                    source: txtPath,
                    title: hit.title || cleanTitle,
                    description: hit.description,
                    altText: hit.altText || '',
                    link: hit.link || '',
                    tagTopics: hit.tagTopics || []
                  };
                  if (score === 100) break;
                }
              }
              if (bestHit && bestHit.score === 100) break;
            }
          }

          if (defaultTemplate && !fallbackTemplate) {
            fallbackTemplate = defaultTemplate;
            fallbackTemplateSource = txtPath;
          }
          if (txtName.toLowerCase() === 'template.txt' && !fallbackTemplate) {
            const rawTpl = fs.readFileSync(txtPath, 'utf-8');
            if (rawTpl.trim()) {
              fallbackTemplate = this.cleanCaptionText(rawTpl);
              fallbackTemplateSource = txtPath;
            }
          }

          if (bestHit && bestHit.score >= 96) break;
        } catch {}
      }

      if (bestHit) {
        return {
          found: true,
          source: bestHit.source,
          title: bestHit.title,
          description: bestHit.description,
          altText: bestHit.altText || '',
          link: bestHit.link || '',
          tagTopics: bestHit.tagTopics || []
        };
      }
    }

    // 3. [DEFAULT] or template.txt fallback
    if (fallbackTemplate) {
      const title = cleanTitle;
      let description = this.cleanCaptionText(fallbackTemplate);
      if (/\{title\}|\[title\]/i.test(description)) {
        description = description.replace(/\{title\}|\[title\]/gi, title);
      } else if (title) {
        description = `${title}\n\n${description}`;
      }
      return {
        found: true,
        source: fallbackTemplateSource,
        title,
        description,
        altText: '',
        link: '',
        tagTopics: []
      };
    }

    return { found: false };
  }

  static ensureSamplePostsTxt(targetDir, groupOrPageName = 'Group/Page') {
    try {
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
      const samplePath = path.join(targetDir, 'posts.txt');
      if (fs.existsSync(samplePath)) return samplePath;

      const sampleContent = [
        `# ====================================================================`,
        `# 📝 PRO POST DETAILS & CAPTION FILE (${groupOrPageName})`,
        `# ====================================================================`,
        `# 💡 এই ফাইলটি খালি থাকলে বট অটোমেটিক ভিডিও/ছবির আসল নাম ব্যবহার করে পোস্ট করবে!`,
        `# 💡 "Title:", "Title;", "Description:", "Hashtags:" লেখাগুলো কখনোই পোস্টে পেস্ট হবে না।`,
        `# ====================================================================`,
        ``
      ].join('\r\n');

      fs.writeFileSync(samplePath, sampleContent, 'utf-8');
      return samplePath;
    } catch {
      return null;
    }
  }
}

module.exports = LocalCaptionResolver;
