const fields = ['apiKey', 'apiBaseUrl', 'model'];
const defaults = {
  apiBaseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o',
};

chrome.storage.local.get(fields, (data) => {
  fields.forEach(f => {
    const el = document.getElementById(f);
    if (data[f]) {
      el.value = data[f];
    } else if (defaults[f]) {
      el.value = defaults[f];
    }
  });
});

fields.forEach(f => {
  document.getElementById(f).addEventListener('blur', () => {
    chrome.storage.local.set({ [f]: document.getElementById(f).value });
  });
});
