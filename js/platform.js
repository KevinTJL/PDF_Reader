// 运行环境适配层：同一套阅读器代码既能作为扩展页面运行，也能作为 GitHub Pages 上的网页运行。
//
// 网页版通过一个隐藏的扩展 iframe（bridge.html）借用扩展的能力：下载 PDF、读本地文件、
// 读写注释存储、让后台打开标签页。没装扩展时退回到网页自己的 localStorage。

/* global PDFA */
const IN_EXT = location.protocol === 'chrome-extension:';
const EXT_ID_KEY = 'pdfAnnotator.extId';

let frame = null;
let extId = null;
let connected = IN_EXT;
let seq = 0;
const pending = new Map();

const ls = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
};

function readExtParam() {
  const m = location.search.match(/[?&]ext=([a-p]{32})(?=&|$)/);
  return m ? m[1] : null;
}

async function connectBridge() {
  extId = readExtParam() || ls.get(EXT_ID_KEY);
  if (!extId || !/^[a-p]{32}$/.test(extId)) return false;
  const origin = 'chrome-extension://' + extId;
  frame = document.createElement('iframe');
  frame.hidden = true;
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.src = origin + '/bridge.html';

  const ok = await new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeEventListener('message', onReady);
      resolve(v);
    };
    const timer = setTimeout(() => done(false), 5000);
    function onReady(e) {
      if (e.origin === origin && e.source === frame.contentWindow && e.data && e.data.type === 'pdfa-bridge-ready') done(true);
    }
    addEventListener('message', onReady);
    // 扩展没装或没开放这个页面时，iframe 会加载一个错误页：稍等一下还没“就绪”就放弃
    frame.addEventListener('load', () => setTimeout(() => done(false), 800));
    document.body.append(frame);
  });

  if (!ok) {
    frame.remove();
    frame = null;
    return false;
  }
  addEventListener('message', (e) => {
    if (e.origin !== origin || !frame || e.source !== frame.contentWindow) return;
    const data = e.data || {};
    const p = pending.get(data.id);
    if (!p) return;
    if (data.progress) {
      if (p.onProgress) p.onProgress(data.progress);
      return;
    }
    pending.delete(data.id);
    if (data.ok) p.resolve(data.value);
    else p.reject(Object.assign(new Error(data.error), { code: data.code, status: data.status }));
  });
  ls.set(EXT_ID_KEY, extId);
  return true;
}

function call(type, args, onProgress) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, onProgress });
    frame.contentWindow.postMessage({ id, type, args }, 'chrome-extension://' + extId);
  });
}

export const platform = {
  get inExtension() {
    return IN_EXT;
  },
  /** 网页版是否连上了扩展 */
  get connected() {
    return connected;
  },
  get extId() {
    return IN_EXT ? chrome.runtime.id : extId;
  },

  async init() {
    if (!IN_EXT) connected = await connectBridge();
    return connected;
  },

  async storageGet(key) {
    if (IN_EXT) return (await chrome.storage.local.get(key))[key] ?? null;
    if (connected) return call('storageGet', { key });
    try {
      return JSON.parse(ls.get('pdfa:' + key));
    } catch {
      return null;
    }
  },

  async storageSet(key, value) {
    if (IN_EXT) return chrome.storage.local.set({ [key]: value });
    if (connected) return call('storageSet', { key, value });
    ls.set('pdfa:' + key, JSON.stringify(value));
  },

  /** 网页版下载 PDF（扩展页面直接让 PDF.js 按网址加载，不走这里） */
  async fetchPdf(url, onProgress) {
    if (connected && !IN_EXT) return new Uint8Array(await call('fetchPdf', { url }, onProgress));
    if (/^file:/i.test(url)) throw Object.assign(new Error('FILE_ACCESS'), { code: 'FILE_ACCESS' });
    const res = await fetch(url);
    if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { code: 'HTTP', status: res.status });
    return new Uint8Array(await res.arrayBuffer());
  },

  /** 发给扩展后台的消息 */
  async runtime(msg) {
    if (IN_EXT) return chrome.runtime.sendMessage(msg);
    if (connected) return call('runtime', { msg });
    throw new Error('没有连接到 PDF 注释器扩展');
  },

  /** 去掉 file 参数后的本页地址（网页版保留 ext 参数） */
  baseUrl() {
    return location.pathname + (!IN_EXT && extId ? '?ext=' + extId : '');
  },
};
