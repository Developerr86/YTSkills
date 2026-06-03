const transcriptErrors = {
  NO_CAPTIONS: 'This video has no captions. Try a video with CC enabled.',
  PARSE_FAILED: 'Could not read video data. Try refreshing the YouTube page.',
  FETCH_FAILED: 'Could not fetch transcript. Check your connection.',
  NOT_YOUTUBE: 'Open a YouTube video tab first.',
};

function extractSkillName(skillMd) {
  const match = skillMd.match(/^name:\s*(.+)$/m);
  return match ? match[1].trim() : 'my-skill';
}

function showState(state) {
  document.getElementById('state-idle').hidden = true;
  document.getElementById('state-generating').hidden = true;
  document.getElementById('state-done').hidden = true;
  document.getElementById('state-error').hidden = true;

  document.getElementById('state-' + state).hidden = false;
}

function showError(message) {
  document.getElementById('error-message').textContent = message;
  showState('error');
}

let finalSkillContent = '';

document.addEventListener('DOMContentLoaded', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab.url || !tab.url.includes('youtube.com/watch')) {
    showError(transcriptErrors.NOT_YOUTUBE);
    return;
  }

  try {
    const info = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIDEO_INFO' });
    document.getElementById('video-title').textContent = info.title || 'Untitled Video';
  } catch {
    document.getElementById('video-title').textContent = 'YouTube Video';
  }
});

document.getElementById('btn-generate').addEventListener('click', async () => {
  const settings = await chrome.storage.local.get(['apiKey', 'apiBaseUrl', 'model']);
  if (!settings.apiKey) {
    showError('Add your API key in Settings.');
    return;
  }
  if (!settings.apiBaseUrl) {
    settings.apiBaseUrl = 'https://api.openai.com/v1';
  }
  if (!settings.model) {
    settings.model = 'gpt-4o';
  }

  showState('generating');
  document.getElementById('status-text').textContent = 'Extracting transcript...';
  document.getElementById('skill-preview').textContent = '';

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  let transcriptData;
  try {
    transcriptData = await chrome.tabs.sendMessage(tab.id, { type: 'GET_TRANSCRIPT' });
  } catch {
    showError('Could not reach the YouTube page. Try refreshing.');
    return;
  }

  if (transcriptData.error) {
    showError(transcriptErrors[transcriptData.error] || transcriptData.error);
    return;
  }

  document.getElementById('status-text').textContent = 'Generating skill...';

  let accumulated = '';
  finalSkillContent = '';

  function streamListener(msg) {
    if (msg.type === 'SKILL_CHUNK') {
      accumulated += msg.token;
      document.getElementById('skill-preview').textContent = accumulated;
      document.getElementById('skill-preview').scrollTop = document.getElementById('skill-preview').scrollHeight;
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
  }

  chrome.runtime.onMessage.addListener(streamListener);

  chrome.runtime.sendMessage({
    type: 'GENERATE_SKILL',
    payload: {
      transcript: transcriptData.transcript,
      videoTitle: transcriptData.videoTitle,
      videoId: transcriptData.videoId,
      apiKey: settings.apiKey,
      apiBaseUrl: settings.apiBaseUrl,
      model: settings.model,
    }
  });
});

document.getElementById('btn-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(finalSkillContent);
    const btn = document.getElementById('btn-copy');
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  } catch {
    const btn = document.getElementById('btn-copy');
    btn.textContent = 'Failed';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  }
});

document.getElementById('btn-download').addEventListener('click', async () => {
  const skillName = extractSkillName(finalSkillContent);
  const zip = new JSZip();
  const folder = zip.folder(skillName);
  folder.file('SKILL.md', finalSkillContent);

  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${skillName}.zip`;
  a.click();
  URL.revokeObjectURL(url);
});

document.getElementById('btn-reset').addEventListener('click', () => {
  finalSkillContent = '';
  document.getElementById('skill-preview').textContent = '';
  document.getElementById('skill-output').textContent = '';
  showState('idle');
});

document.getElementById('btn-retry').addEventListener('click', () => {
  showState('idle');
});

document.getElementById('open-settings').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
