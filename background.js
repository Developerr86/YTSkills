async function loadSystemPrompt() {
  const res = await fetch(chrome.runtime.getURL('prompts/skill_builder.txt'));
  return res.text();
}

function buildUserPrompt(title, transcript) {
  return `Video Title: "${title}"\n\nTranscript:\n${transcript}`;
}

function extractSkillName(skillMd) {
  const match = skillMd.match(/^name:\s*(.+)$/m);
  return match ? match[1].trim() : 'my-skill';
}

async function generateSkill({ transcript, videoTitle, apiKey, apiBaseUrl, model }) {
  try {
    const systemPrompt = await loadSystemPrompt();
    const userPrompt = buildUserPrompt(videoTitle, transcript);
    const baseUrl = (apiBaseUrl || '').replace(/\/+$/, '');
    const endpoint = `${baseUrl}/chat/completions`;
    console.log('[YTSkill] LLM request →', endpoint, '| model:', model,
      '| transcript chars:', transcript?.length || 0, '| key set:', !!apiKey);

    const response = await fetch(endpoint, {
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
          { role: 'user', content: userPrompt }
        ]
      })
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => 'Unknown error');
      chrome.runtime.sendMessage({ type: 'SKILL_ERROR', message: `API error ${response.status}: ${errText}` });
      return;
    }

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
  } catch (err) {
    console.error('[YTSkill] generateSkill failed:', err);
    chrome.runtime.sendMessage({ type: 'SKILL_ERROR', message: err.message });
  }
}

chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (req.type === 'GENERATE_SKILL') {
    generateSkill(req.payload);
    return true;
  }
});
