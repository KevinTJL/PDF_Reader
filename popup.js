const VIEWER_URL = chrome.runtime.getURL('viewer.html');

const autoOpen = document.getElementById('autoOpen');
const openCurrent = document.getElementById('openCurrent');
const openLocal = document.getElementById('openLocal');
const fileAccess = document.getElementById('fileAccess');

(async () => {
  const { autoOpen: enabled = true } = await chrome.storage.local.get('autoOpen');
  autoOpen.checked = enabled;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab && tab.url ? tab.url : '';
  const usable = /^(https?|file):/i.test(url);
  openCurrent.disabled = !usable || url.startsWith(VIEWER_URL);
  openCurrent.addEventListener('click', () => {
    chrome.tabs.update(tab.id, { url: VIEWER_URL + '?file=' + encodeURIComponent(url) });
    window.close();
  });

  chrome.extension.isAllowedFileSchemeAccess((allowed) => {
    fileAccess.hidden = allowed;
  });
})();

autoOpen.addEventListener('change', () => {
  chrome.storage.local.set({ autoOpen: autoOpen.checked });
});

openLocal.addEventListener('click', () => {
  chrome.tabs.create({ url: VIEWER_URL });
  window.close();
});

document.getElementById('openSettings').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
  window.close();
});
