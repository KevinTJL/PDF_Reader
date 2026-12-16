/* global PDFA */
const EXT_ID = chrome.runtime.id;
const modeStatus = document.getElementById('modeStatus');
let effective = 'extension';

async function refreshMode() {
  modeStatus.hidden = false;
  modeStatus.className = 'status';
  modeStatus.textContent = '正在检测网页版…';
  let info;
  try {
    info = await chrome.runtime.sendMessage({ type: 'recheck-web' });
  } catch {}
  if (!info || !info.ok) {
    modeStatus.textContent = '无法检测网页版状态';
    return;
  }
  effective = info.effective;
  for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === info.viewerMode;
  if (info.viewerMode === 'web' && info.webOk) {
    modeStatus.className = 'status ok';
    modeStatus.textContent = '网页版可用。在阅读器里按 Alt+G 打开 Gemini 即可。';
  } else if (info.viewerMode === 'web') {
    modeStatus.textContent = '网页版暂时打不开（GitHub Pages 还没开启，或者没有网络），现在自动使用扩展内置版。';
  } else {
    modeStatus.hidden = true;
  }
}

for (const r of document.querySelectorAll('input[name="mode"]')) {
  r.addEventListener('change', async () => {
    await chrome.storage.local.set({ viewerMode: r.value });
    refreshMode();
  });
}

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
  const isViewer = url.startsWith(`chrome-extension://${EXT_ID}/viewer.html`) || url.startsWith(PDFA.WEB_VIEWER_URL);
  openCurrent.disabled = !usable || isViewer;
  openCurrent.addEventListener('click', () => {
    chrome.tabs.update(tab.id, { url: PDFA.viewerUrl(effective, EXT_ID, url) });
    window.close();
  });
  await refreshMode();

  chrome.extension.isAllowedFileSchemeAccess((allowed) => {
    fileAccess.hidden = allowed;
  });
})();

autoOpen.addEventListener('change', () => {
  chrome.storage.local.set({ autoOpen: autoOpen.checked });
});

openLocal.addEventListener('click', () => {
  chrome.tabs.create({ url: PDFA.viewerUrl(effective, EXT_ID, null) });
  window.close();
});

document.getElementById('openSettings').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
  window.close();
});
