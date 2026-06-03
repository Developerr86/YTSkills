# YouTube Skill Builder — Coding Agent Build Plan

> A Chrome Extension that turns any YouTube video into a ready-to-use LLM Skill (SKILL.md).
> Stack: Vanilla JS (MV3 Extension) · OpenAI-compatible SDK · youtube-transcript fetch approach · JSZip

---

## 0. Project Overview

```
yt-skill-builder/
├── manifest.json
├── background.js              # Service worker — LLM call lives here
├── content.js                 # Injected into YouTube — transcript extraction
├── popup/
│   ├── popup.html
│   ├── popup.js
│   └── popup.css
├── settings/
│   ├── settings.html
│   ├── settings.js
│   └── settings.css
├── lib/
│   └── jszip.min.js           # Bundled — no CDN in extensions
├── prompts/
│   └── skill_builder.txt      # The core system prompt (version-controlled separately)
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

---

## 1. manifest.json

**Spec: MV3**

```json
{
  "manifest_version": 3,
  "name": "YT Skill Builder",
  "version": "1.0.0",
  "description": "Turn any YouTube video into an LLM Skill (SKILL.md)",
  "permissions": [
    "storage",
    "activeTab",
    "scripting"
  ],
  "host_permissions": [
    "https://www.youtube.com/*",
    "https://www.youtube.com/api/timedtext*"
  ],
  "action": {
    "default_popup": "popup/popup.html",
    "default_icon": { "48": "icons/icon48.png" }
  },
  "background": {
    "service_worker": "background.js",
    "type": "module"
  },
  "content_scripts": [
    {
      "matches": ["https://www.youtube.com/watch*"],
      "js": ["content.js"],
      "run_at": "document_idle"
    }
  ],
  "options_page": "settings/settings.html"
}
```

**Key notes for agent:**
- `host_permissions` must include the timedtext API URL or transcript fetch will be CORS-blocked
- `"type": "module"` on background enables ES module imports in the service worker

---

## 2. content.js — Transcript Extraction

This file runs on `youtube.com/watch` pages. Its job: extract the transcript XML URL from the page's embedded JSON, fetch it, parse it, and return clean text.

### How YouTube transcript URLs work

YouTube embeds player config in a `<script>` tag as `ytInitialPlayerResponse`. Inside it:

```
ytInitialPlayerResponse
  .captions
  .playerCaptionsTracklistRenderer
  .captionTracks[]          ← array of available languages
    .baseUrl                ← the timedtext XML URL
    .languageCode           ← "en", "hi", etc.
```

### Step-by-step implementation

**Step 1 — Extract `ytInitialPlayerResponse` from the DOM:**
```js
// Pattern: find the script tag containing the variable, extract via regex
const scripts = document.querySelectorAll('script');
let playerResponse = null;
for (const s of scripts) {
  if (s.textContent.includes('ytInitialPlayerResponse')) {
    const match = s.textContent.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});/s);
    if (match) {
      playerResponse = JSON.parse(match[1]);
      break;
    }
  }
}
```

**Step 2 — Navigate to caption tracks:**
```js
const tracks = playerResponse
  ?.captions
  ?.playerCaptionsTracklistRenderer
  ?.captionTracks;

if (!tracks || tracks.length === 0) {
  // No captions available — signal this back to popup
  return { error: 'NO_CAPTIONS' };
}
```

**Step 3 — Prefer English, fallback to first available:**
```js
const preferred = tracks.find(t => t.languageCode === 'en') || tracks[0];
const transcriptUrl = preferred.baseUrl + '&fmt=json3';
// Adding &fmt=json3 returns JSON instead of XML — easier to parse
```

**Step 4 — Fetch and parse:**
```js
const res = await fetch(transcriptUrl);
const data = await res.json();

// json3 format: { events: [ { segs: [ { utf8: "text" } ] } ] }
const fullText = data.events
  .filter(e => e.segs)
  .flatMap(e => e.segs)
  .map(s => s.utf8.replace(/\n/g, ' '))
  .join(' ')
  .replace(/\s+/g, ' ')
  .trim();
```

**Step 5 — Also extract video metadata:**
```js
const videoTitle = document.querySelector('h1.ytd-video-primary-info-renderer')?.innerText
  || document.title.replace(' - YouTube', '');

const videoId = new URLSearchParams(window.location.search).get('v');
```

**Step 6 — Send to popup via `chrome.runtime.sendMessage`:**
```js
chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (req.type === 'GET_TRANSCRIPT') {
    extractTranscript().then(sendResponse);
    return true; // keeps message channel open for async
  }
});
```

### Edge Cases to Handle
| Case | Handling |
|------|----------|
| No captions at all | Return `{ error: 'NO_CAPTIONS' }`, popup shows friendly message |
| Auto-generated captions only (asr) | Still use them — auto-captions are usually good enough |
| Non-English video | Use first available track, note the language in popup |
| Very long transcript (>1hr) | Truncate to first 25,000 words before sending to LLM |
| `ytInitialPlayerResponse` not found | Retry after 1s — page may still be loading |

---

## 3. background.js — LLM Call (OpenAI-compatible)

The service worker receives the transcript + config, calls the LLM, and streams back the SKILL.md.

### Message contract (popup → background)

```js
// popup sends:
{
  type: 'GENERATE_SKILL',
  payload: {
    transcript: "...",       // cleaned text
    videoTitle: "...",
    videoId: "...",
    apiKey: "...",           // from chrome.storage.local
    apiBaseUrl: "...",       // e.g. "https://api.openai.com/v1"
    model: "..."             // e.g. "gpt-4o"
  }
}
```

### OpenAI-compatible streaming call

```js
// background.js
chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (req.type === 'GENERATE_SKILL') {
    generateSkill(req.payload, sender.tab?.id);
    return true;
  }
});

async function generateSkill({ transcript, videoTitle, apiKey, apiBaseUrl, model }, tabId) {
  const systemPrompt = await loadSystemPrompt(); // reads prompts/skill_builder.txt

  const response = await fetch(`${apiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: buildUserPrompt(videoTitle, transcript) }
      ]
    })
  });

  // Stream chunks back to popup via chrome.runtime.sendMessage
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      chrome.runtime.sendMessage({ type: 'SKILL_DONE' });
      break;
    }

    const chunk = decoder.decode(value);
    const lines = chunk.split('\n').filter(l => l.startsWith('data: '));

    for (const line of lines) {
      const data = line.slice(6);
      if (data === '[DONE]') continue;
      try {
        const parsed = JSON.parse(data);
        const token = parsed.choices?.[0]?.delta?.content || '';
        if (token) {
          chrome.runtime.sendMessage({ type: 'SKILL_CHUNK', token });
        }
      } catch {}
    }
  }
}
```

**Note for agent:** Service workers in MV3 cannot use `chrome.tabs.sendMessage` reliably for streaming. Use `chrome.runtime.sendMessage` from background → popup instead. Popup must have an `onMessage` listener active.

---

## 4. prompts/skill_builder.txt — The Core Prompt

This is the most important file. Version-control it separately.

```
You are an expert LLM Skill architect. Your job is to transform a YouTube video transcript
into a production-grade SKILL.md file that a coding agent or LLM can use as a reusable
skill.

A SKILL.md has this exact structure:
---
name: <kebab-case-skill-name>
description: >
  <2-3 sentences: what the skill enables the LLM to do, AND specific trigger phrases/contexts.
   Be slightly "pushy" — list every context where this skill should be consulted.>
---

# <Skill Title>

## Overview
<2-3 sentence summary of what this skill teaches>

## When to Use This Skill
- <specific scenario 1>
- <specific scenario 2>
- ...

## Core Concepts
<Extracted key concepts, vocabulary, and mental models from the video. Numbered list.>

## Step-by-Step Workflow
<The main how-to from the video. Numbered steps. Be concrete and actionable.>

## Best Practices
<Bullet list of do's and don'ts extracted from the video>

## Common Mistakes to Avoid
<Anti-patterns or pitfalls the video author warns against>

## Reference: Key Facts & Specifics
<Any specific tools, libraries, commands, configs, or code patterns mentioned>

---
RULES:
- Extract ACTIONABLE patterns, not summaries. This is a how-to guide, not a synopsis.
- Use the video author's specific terminology and vocabulary.
- If the video covers a tool/library/framework, include its name in the skill's frontmatter description so it triggers reliably.
- Output ONLY the SKILL.md content. No preamble, no explanation, no markdown fences.
- The skill name (kebab-case) should reflect the video's core topic, not its title.
```

---

## 5. popup/popup.html + popup.js — UI

### UI States (implement as a simple state machine)

```
IDLE → EXTRACTING → GENERATING → DONE → (ERROR state accessible from any)
```

### popup.html skeleton

```html
<!DOCTYPE html>
<html>
<head>
  <link rel="stylesheet" href="popup.css">
</head>
<body>
  <!-- State: IDLE -->
  <div id="state-idle">
    <div class="video-info">
      <span id="video-title">Loading video info...</span>
    </div>
    <button id="btn-generate">⚡ Generate Skill</button>
    <a href="#" id="open-settings">Settings</a>
  </div>

  <!-- State: EXTRACTING / GENERATING -->
  <div id="state-generating" hidden>
    <div class="status-label" id="status-text">Extracting transcript...</div>
    <div class="progress-bar"><div id="progress-fill"></div></div>
    <pre id="skill-preview"></pre>  <!-- streams here -->
  </div>

  <!-- State: DONE -->
  <div id="state-done" hidden>
    <div class="success-label">✓ Skill Ready</div>
    <pre id="skill-output"></pre>
    <div class="action-row">
      <button id="btn-copy">Copy</button>
      <button id="btn-download">Download .zip</button>
      <button id="btn-reset">← New Skill</button>
    </div>
  </div>

  <!-- State: ERROR -->
  <div id="state-error" hidden>
    <div class="error-label" id="error-message"></div>
    <button id="btn-retry">Retry</button>
  </div>

  <script src="../lib/jszip.min.js"></script>
  <script src="popup.js"></script>
</body>
</html>
```

### popup.js — Key Logic

```js
// On popup open: query the active tab's content script for video info
document.addEventListener('DOMContentLoaded', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  
  if (!tab.url.includes('youtube.com/watch')) {
    showError('Open a YouTube video first.');
    return;
  }

  // Ask content script for current video title (fast, no transcript yet)
  const info = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIDEO_INFO' });
  document.getElementById('video-title').textContent = info.title;
});

// Generate button click
document.getElementById('btn-generate').addEventListener('click', async () => {
  const settings = await chrome.storage.local.get(['apiKey', 'apiBaseUrl', 'model']);
  if (!settings.apiKey) { showError('Add your API key in Settings.'); return; }

  showState('generating');
  document.getElementById('status-text').textContent = 'Extracting transcript...';

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const transcriptData = await chrome.tabs.sendMessage(tab.id, { type: 'GET_TRANSCRIPT' });

  if (transcriptData.error) { showError(transcriptErrors[transcriptData.error]); return; }

  document.getElementById('status-text').textContent = 'Generating skill...';

  // Listen for streaming chunks
  let accumulated = '';
  chrome.runtime.onMessage.addListener(function streamListener(msg) {
    if (msg.type === 'SKILL_CHUNK') {
      accumulated += msg.token;
      document.getElementById('skill-preview').textContent = accumulated;
    }
    if (msg.type === 'SKILL_DONE') {
      chrome.runtime.onMessage.removeListener(streamListener);
      finalSkillContent = accumulated;
      showState('done');
      document.getElementById('skill-output').textContent = accumulated;
    }
    if (msg.type === 'SKILL_ERROR') {
      chrome.runtime.onMessage.removeListener(streamListener);
      showError(msg.message);
    }
  });

  // Kick off generation in background
  chrome.runtime.sendMessage({
    type: 'GENERATE_SKILL',
    payload: {
      ...transcriptData,
      ...settings
    }
  });
});

// Download as zip
document.getElementById('btn-download').addEventListener('click', async () => {
  const skillName = extractSkillName(finalSkillContent); // parse from YAML frontmatter
  const zip = new JSZip();
  const folder = zip.folder(skillName);
  folder.file('SKILL.md', finalSkillContent);

  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${skillName}.zip`;
  a.click();
});
```

---

## 6. settings/settings.html + settings.js

Three fields, saved to `chrome.storage.local`:

| Field | Key | Placeholder |
|-------|-----|-------------|
| API Key | `apiKey` | `sk-...` |
| API Base URL | `apiBaseUrl` | `https://api.openai.com/v1` |
| Model | `model` | `gpt-4o` |

```js
// settings.js — save on input change (no submit button needed)
const fields = ['apiKey', 'apiBaseUrl', 'model'];

// Load existing values
chrome.storage.local.get(fields, (data) => {
  fields.forEach(f => {
    if (data[f]) document.getElementById(f).value = data[f];
  });
});

// Save on blur
fields.forEach(f => {
  document.getElementById(f).addEventListener('blur', () => {
    chrome.storage.local.set({ [f]: document.getElementById(f).value });
  });
});
```

---

## 7. Popup UI Design Direction

**Aesthetic: Dark · Minimal · Technical**

```css
/* popup.css — base spec */
:root {
  --bg: #0d0d0d;
  --surface: #1a1a1a;
  --border: #2a2a2a;
  --accent: #e8ff47;       /* sharp yellow-green — the one loud color */
  --text: #e0e0e0;
  --text-muted: #666;
  --font-mono: 'JetBrains Mono', 'Fira Code', monospace;
  --font-ui: 'DM Mono', monospace;
}

body {
  width: 380px;
  min-height: 200px;
  max-height: 560px;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-ui);
  padding: 16px;
  overflow: hidden;
}

/* Skill preview area — monospace, scrollable */
#skill-preview, #skill-output {
  font-family: var(--font-mono);
  font-size: 11px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 10px;
  max-height: 280px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

/* Primary action button */
#btn-generate {
  background: var(--accent);
  color: #000;
  font-weight: 700;
  border: none;
  padding: 10px 20px;
  cursor: pointer;
  font-family: var(--font-ui);
  width: 100%;
  margin-top: 12px;
}
```

---

## 8. Build Order for Coding Agent

Execute **strictly in this sequence** — each step depends on the last:

### Phase 1 — Scaffolding
1. Create all directories and empty files per the project tree above
2. Download `jszip.min.js` from `https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js` and place in `lib/`
3. Write `manifest.json` exactly as specced in Section 1
4. Create placeholder `icons/` (16x16, 48x48, 128x128 PNGs — solid color is fine for dev)

### Phase 2 — Transcript Pipeline
5. Write `content.js` with `GET_VIDEO_INFO` and `GET_TRANSCRIPT` message handlers (Section 2)
6. Test manually: load extension, open YouTube video, open DevTools console on the page, send `chrome.runtime.sendMessage({type:'GET_TRANSCRIPT'})` and verify clean text comes back

### Phase 3 — LLM Integration
7. Write `prompts/skill_builder.txt` (Section 4) — do not inline this in code
8. Write `background.js` with streaming LLM call (Section 3)
9. Test: hardcode a transcript string, call `GENERATE_SKILL`, verify chunks stream back to console

### Phase 4 — Settings UI
10. Write `settings/settings.html` and `settings.js` (Section 6)
11. Verify values persist across popup open/close via `chrome.storage.local`

### Phase 5 — Popup UI
12. Write `popup/popup.html` with all four state divs (Section 5)
13. Write `popup/popup.js` — state machine, message listeners, download logic
14. Write `popup/popup.css` per design spec (Section 7)

### Phase 6 — Integration & Polish
15. Wire full flow: popup open → video detected → button click → transcript → LLM → stream → download
16. Implement all edge case handlers from Section 2 edge case table
17. Add `extractSkillName()` helper that parses `name:` from SKILL.md YAML frontmatter for zip filename
18. Add copy-to-clipboard for the skill output

---

## 9. Helper Functions (Agent Should Implement)

```js
// Extract skill name from generated SKILL.md frontmatter
function extractSkillName(skillMd) {
  const match = skillMd.match(/^name:\s*(.+)$/m);
  return match ? match[1].trim() : 'my-skill';
}

// Build the user prompt (called in background.js)
function buildUserPrompt(title, transcript) {
  return `Video Title: "${title}"\n\nTranscript:\n${transcript}`;
}

// Truncate transcript to ~25k words
function truncateTranscript(text, maxWords = 25000) {
  const words = text.split(' ');
  if (words.length <= maxWords) return text;
  return words.slice(0, maxWords).join(' ') + '\n\n[Transcript truncated for length]';
}
```

---

## 10. Error Message Map

```js
const transcriptErrors = {
  NO_CAPTIONS: 'This video has no captions. Try a video with CC enabled.',
  PARSE_FAILED: 'Could not read video data. Try refreshing the YouTube page.',
  FETCH_FAILED: 'Could not fetch transcript. Check your connection.',
  NOT_YOUTUBE: 'Open a YouTube video tab first.',
};
```

---

## 11. Loading the Extension for Testing

```
1. Go to chrome://extensions
2. Enable "Developer mode" (top right toggle)
3. Click "Load unpacked"
4. Select the yt-skill-builder/ directory
5. Pin the extension to toolbar
6. Navigate to any YouTube video with captions
7. Click the extension icon
```

---

## What the Agent Should NOT Do

- Do not use any external build tools (webpack, vite, etc.) — plain JS only, MV3 extensions don't need bundlers for this scope
- Do not store the API key anywhere except `chrome.storage.local` — never in code, never in `manifest.json`
- Do not use `eval()` anywhere — MV3 CSP blocks it
- Do not try to import `openai` npm package — use raw `fetch()` to the OpenAI-compatible endpoint instead
- Do not use `chrome.tabs.sendMessage` from background to popup — direction is background → `chrome.runtime.sendMessage` → popup's `onMessage` listener
