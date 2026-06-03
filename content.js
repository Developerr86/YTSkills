// Extract the JSON object literal that follows `ytInitialPlayerResponse =`
// by brace-matching from the first `{` to its matching `}`. A regex like
// /(\{.+?\});/ truncates on the first nested `};`, so we walk the string
// instead. Quote/escape aware so braces inside string values don't count.
function extractJsonObjectAfter(text, marker) {
  const markerIdx = text.indexOf(marker);
  if (markerIdx === -1) return null;

  const start = text.indexOf('{', markerIdx);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }

  return null; // unbalanced — likely truncated
}

// Read ytInitialPlayerResponse straight out of the page's <script> tags.
// This runs in the content script's isolated world but only reads DOM text,
// so it is not affected by YouTube's CSP (no inline script injection).
function extractPlayerResponseFromDom() {
  const scripts = document.querySelectorAll('script');
  for (const s of scripts) {
    const text = s.textContent;
    if (!text || !text.includes('ytInitialPlayerResponse')) continue;

    const json = extractJsonObjectAfter(text, 'ytInitialPlayerResponse');
    if (!json) continue;

    try {
      const parsed = JSON.parse(json);
      // Sanity check: only accept an object that actually looks like a
      // player response (avoids matching unrelated references to the name).
      if (parsed && (parsed.captions || parsed.videoDetails || parsed.streamingData)) {
        return parsed;
      }
    } catch {
      // try the next script tag
    }
  }
  return null;
}

async function extractPlayerResponse() {
  try {
    return extractPlayerResponseFromDom();
  } catch {
    return null;
  }
}

function getVideoTitle() {
  return document.querySelector('h1.ytd-video-primary-info-renderer')?.innerText
    || document.title.replace(' - YouTube', '');
}

function getVideoId() {
  return new URLSearchParams(window.location.search).get('v');
}

function sleep(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

// Poll `fn` until it returns a truthy value or we time out.
async function waitFor(fn, { timeout = 6000, interval = 200 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = fn();
    if (result) return result;
    await sleep(interval);
  }
  return null;
}

// ---- Primary source: YouTube's own "Show transcript" panel ----
// The timedtext baseUrls in ytInitialPlayerResponse now return an empty 200
// response unless the request carries a proof-of-origin token (pot), which an
// extension cannot generate. The rendered transcript panel needs no token, so
// we open it and read its segments straight from the DOM.

function readTranscriptFromPanel() {
  const segments = document.querySelectorAll('ytd-transcript-segment-renderer');
  if (!segments.length) return null;

  const parts = [];
  segments.forEach((seg) => {
    const node = seg.querySelector('.segment-text') || seg.querySelector('yt-formatted-string');
    const txt = (node?.innerText || node?.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt) parts.push(txt);
  });

  const full = parts.join(' ').replace(/\s+/g, ' ').trim();
  return full || null;
}

// Find the "Show transcript" control by its accessible label / text.
function findTranscriptButton() {
  const candidates = document.querySelectorAll(
    'button, a, yt-button-shape, ytd-button-renderer, ytd-menu-service-item-renderer'
  );
  for (const c of candidates) {
    const clickable = c.matches('button, a') ? c : c.querySelector('button, a') || c;
    const label = (
      c.getAttribute('aria-label') ||
      clickable.getAttribute?.('aria-label') ||
      c.textContent ||
      ''
    ).toLowerCase();
    if (label.includes('transcript')) return clickable;
  }
  return null;
}

async function openTranscriptPanel() {
  if (readTranscriptFromPanel()) return true;

  // The transcript button lives inside the (collapsed) description, so expand it first.
  const expand = document.querySelector('#description #expand, tp-yt-paper-button#expand, #expand');
  if (expand) {
    expand.click();
    await sleep(300);
  }

  let btn = findTranscriptButton();
  if (!btn) {
    await sleep(400); // give the description a moment to mount the button
    btn = findTranscriptButton();
  }
  if (!btn) return false;

  btn.click();
  return !!(await waitFor(() => (document.querySelectorAll('ytd-transcript-segment-renderer').length ? true : null)));
}

async function extractTranscript() {
  const playerResponse = await extractPlayerResponse();
  const tracks = playerResponse
    ?.captions
    ?.playerCaptionsTracklistRenderer
    ?.captionTracks;
  console.log('[YTSkill] playerResponse found:', !!playerResponse, '| captionTracks:', tracks?.length || 0);

  // 1) Primary: scrape the rendered transcript panel (no token required).
  try {
    const opened = await openTranscriptPanel();
    console.log('[YTSkill] transcript panel opened:', opened,
      '| segment nodes:', document.querySelectorAll('ytd-transcript-segment-renderer').length);
    if (opened) {
      const text = readTranscriptFromPanel();
      console.log('[YTSkill] panel transcript length:', text?.length || 0);
      if (text) {
        return {
          transcript: text,
          videoTitle: getVideoTitle(),
          videoId: getVideoId(),
        };
      }
    }
  } catch (e) {
    console.log('[YTSkill] panel scrape error:', e?.message);
    // fall through to the legacy fetch
  }

  // 2) Fallback: legacy timedtext fetch (only succeeds when a usable token is present).
  if (tracks && tracks.length) {
    const preferred = tracks.find(t => t.languageCode === 'en') || tracks[0];
    try {
      const res = await fetch(preferred.baseUrl + '&fmt=json3');
      if (res.ok) {
        const body = await res.text();
        if (body) {
          const data = JSON.parse(body);
          const fullText = (data.events || [])
            .filter(e => e.segs)
            .flatMap(e => e.segs)
            .map(s => (s.utf8 || '').replace(/\n/g, ' '))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (fullText) {
            return {
              transcript: fullText,
              videoTitle: getVideoTitle(),
              videoId: getVideoId(),
            };
          }
        }
      }
    } catch {
      // fall through to the error below
    }
  }

  // 3) Nothing worked — distinguish "no captions exist" from "couldn't read them".
  console.log('[YTSkill] extraction failed; tracks available:', tracks?.length || 0);
  if (!tracks || tracks.length === 0) {
    return { error: 'NO_CAPTIONS' };
  }
  return { error: 'FETCH_FAILED' };
}

chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (req.type === 'GET_VIDEO_INFO') {
    sendResponse({ title: getVideoTitle() });
    return true;
  }

  if (req.type === 'GET_TRANSCRIPT') {
    extractTranscript().then(sendResponse);
    return true;
  }
});
