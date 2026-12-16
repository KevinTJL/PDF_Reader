// PDF 注释器 - 后台 service worker
// 负责：把浏览器里打开的 PDF 转到扩展自带的注释阅读器（viewer.html）。

const VIEWER_URL = chrome.runtime.getURL('viewer.html');
const RULE_ID = 1;
const RULE_ID_OCTET = 2;

function viewerUrlFor(fileUrl) {
  return VIEWER_URL + '?file=' + encodeURIComponent(fileUrl);
}

async function isAutoOpenEnabled() {
  const { autoOpen = true } = await chrome.storage.local.get('autoOpen');
  return autoOpen;
}

// 对 http/https：用 declarativeNetRequest 在收到响应头时判断 Content-Type，
// 是 PDF 就重定向到阅读器。这样像 arxiv.org/pdf/xxxx 这种没有 .pdf 后缀的链接也能识别。
// 带 "Content-Disposition: attachment" 的（即网站要求下载的）不拦截。
async function syncRedirectRule() {
  const enabled = await isAutoOpenEnabled();
  const addRules = enabled
    ? [
        {
          id: RULE_ID,
          priority: 1,
          action: {
            type: 'redirect',
            redirect: { regexSubstitution: VIEWER_URL + '?file=\\0' },
          },
          condition: {
            regexFilter: '^https?://.*$',
            resourceTypes: ['main_frame'],
            requestMethods: ['get'],
            responseHeaders: [
              {
                header: 'content-type',
                values: ['application/pdf', 'application/pdf;*', 'application/x-pdf', 'application/x-pdf;*'],
              },
            ],
            excludedResponseHeaders: [{ header: 'content-disposition', values: ['attachment*'] }],
          },
        },
      ]
    : [];
  // 有些网站（如 GitHub raw）用 application/octet-stream 发送 .pdf 文件，Chrome 默认会直接下载；
  // 网址以 .pdf 结尾且没有要求“附件下载”的，也交给阅读器打开。
  if (enabled) {
    addRules.push({
      id: RULE_ID_OCTET,
      priority: 1,
      action: { type: 'redirect', redirect: { regexSubstitution: VIEWER_URL + '?file=\\0' } },
      condition: {
        regexFilter: '^https?://[^?#]*\\.pdf([?#].*)?$',
        isUrlFilterCaseSensitive: false,
        resourceTypes: ['main_frame'],
        requestMethods: ['get'],
        responseHeaders: [
          { header: 'content-type', values: ['application/octet-stream*', 'binary/octet-stream*', 'application/download*', 'application/force-download*'] },
        ],
        excludedResponseHeaders: [{ header: 'content-disposition', values: ['attachment*'] }],
      },
    });
  }
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [RULE_ID, RULE_ID_OCTET], addRules });
  } catch (e) {
    console.error('[PDF 注释器] 设置拦截规则失败：', e);
  }
}

// 对本地 file:// PDF：DNR 不处理 file 协议，改用 webNavigation 监听。
// 需要在 chrome://extensions 里给本扩展打开「允许访问文件网址」。
chrome.webNavigation.onBeforeNavigate.addListener(
  async (details) => {
    if (details.frameId !== 0) return;
    if (!(await isAutoOpenEnabled())) return;
    // 阅读器里点了「在新标签页用 Chrome 阅读器打开」：这一次不接管
    const key = 'bypass:' + details.url;
    const flag = (await chrome.storage.session.get(key))[key];
    if (flag && Date.now() - flag < 30_000) {
      chrome.storage.session.remove(key);
      return;
    }
    chrome.tabs.update(details.tabId, { url: viewerUrlFor(details.url) });
  },
  {
    url: [
      { schemes: ['file'], pathSuffix: '.pdf' },
      { schemes: ['file'], pathSuffix: '.PDF' },
    ],
  }
);

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'open-link-in-annotator',
      title: '用 PDF 注释器打开此链接',
      contexts: ['link'],
    });
  });
  syncRedirectRule();
});

chrome.runtime.onStartup.addListener(syncRedirectRule);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && 'autoOpen' in changes) syncRedirectRule();
});

// 阅读器里点「用 Chrome 自带阅读器打开」时，临时放行这个网址一次（30 秒内有效）
async function allowOnce(url) {
  const id = 1000 + Math.floor(Math.random() * 1_000_000);
  const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await chrome.declarativeNetRequest.updateSessionRules({
    addRules: [
      {
        id,
        priority: 2,
        action: { type: 'allow' },
        condition: { regexFilter: '^' + escaped + '$', resourceTypes: ['main_frame'] },
      },
    ],
  });
  setTimeout(() => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {}), 30_000);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'bypass-once' && typeof msg.url === 'string' && /^https?:/i.test(msg.url)) {
    allowOnce(msg.url).then(
      () => sendResponse({ ok: true }),
      (e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) })
    );
    return true;
  }
  if (msg && msg.type === 'open-native-tab' && typeof msg.url === 'string') {
    (async () => {
      if (/^https?:/i.test(msg.url)) await allowOnce(msg.url);
      else if (/^file:/i.test(msg.url)) await chrome.storage.session.set({ ['bypass:' + msg.url]: Date.now() });
      else throw new Error('不支持的地址');
      const tab = sender.tab;
      await chrome.tabs.create({
        url: msg.url,
        index: tab ? tab.index + 1 : undefined,
        openerTabId: tab ? tab.id : undefined,
      });
    })().then(
      () => sendResponse({ ok: true }),
      (e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) })
    );
    return true;
  }
  return false;
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'open-link-in-annotator' && info.linkUrl) {
    chrome.tabs.create({
      url: viewerUrlFor(info.linkUrl),
      index: tab ? tab.index + 1 : undefined,
      openerTabId: tab ? tab.id : undefined,
    });
  }
});
