// 桥接页：作为隐藏 iframe 嵌在 GitHub Pages 上的网页版阅读器里。
// 网页本身不能跨域下载 PDF、不能读本地文件、也拿不到扩展的存储，这些都由这里代办。
//
// 安全限制：
//   - 只接受嵌在 PDFA.WEB_ORIGIN（你的 GitHub Pages）里、并且来自它的消息（manifest 里也只对这个网站开放本页面）
//   - 下载的内容必须是 PDF（以 %PDF- 开头），不会替网页读取其他类型的网页内容
//   - 存储只开放注释相关的键，后台消息只开放两种
(function () {
  const ALLOWED = PDFA.WEB_ORIGIN;
  const parentOrigin = location.ancestorOrigins && location.ancestorOrigins[0];
  if (window.parent === window || parentOrigin !== ALLOWED) return;

  const RUNTIME_TYPES = new Set(['bypass-once', 'open-native-tab', 'open-in-extension']);

  function looksLikePdf(buf) {
    const head = new Uint8Array(buf, 0, Math.min(1024, buf.byteLength));
    for (let i = 0; i + 4 < head.length; i++) {
      if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46 && head[i + 4] === 0x2d) return true;
    }
    return false;
  }

  function readLocal(url) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.responseType = 'arraybuffer';
      xhr.onload = () =>
        (xhr.status === 0 || xhr.status === 200) && xhr.response && xhr.response.byteLength
          ? resolve(xhr.response)
          : reject(Object.assign(new Error('FILE_ACCESS'), { code: 'FILE_ACCESS' }));
      xhr.onerror = () => reject(Object.assign(new Error('FILE_ACCESS'), { code: 'FILE_ACCESS' }));
      xhr.send();
    });
  }

  async function fetchRemote(url, progress) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { code: 'HTTP', status: res.status });
    const total = Number(res.headers.get('content-length')) || 0;
    if (!res.body) return res.arrayBuffer();
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0, last = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      const now = Date.now();
      if (now - last > 150) {
        last = now;
        progress({ loaded, total });
      }
    }
    const out = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out.buffer;
  }

  const handlers = {
    async fetchPdf({ url }, progress) {
      if (typeof url !== 'string' || !/^(https?|file):/i.test(url)) throw new Error('不支持的地址');
      const buf = /^file:/i.test(url) ? await readLocal(url) : await fetchRemote(url, progress);
      if (!looksLikePdf(buf)) throw Object.assign(new Error('NOT_PDF'), { code: 'NOT_PDF' });
      return { value: buf, transfer: [buf] };
    },
    async storageGet({ key }) {
      if (!PDFA.STORAGE_KEY_RE.test(key)) throw new Error('不允许的存储键');
      const r = await chrome.storage.local.get(key);
      return { value: r[key] ?? null };
    },
    async storageSet({ key, value }) {
      if (!PDFA.STORAGE_KEY_RE.test(key)) throw new Error('不允许的存储键');
      await chrome.storage.local.set({ [key]: value });
      return { value: true };
    },
    async runtime({ msg }) {
      if (!msg || !RUNTIME_TYPES.has(msg.type)) throw new Error('不允许的操作');
      return { value: await chrome.runtime.sendMessage(msg) };
    },
  };

  window.addEventListener('message', async (e) => {
    if (e.origin !== ALLOWED || e.source !== window.parent) return;
    const { id, type, args } = e.data || {};
    const h = handlers[type];
    if (typeof id !== 'number' || !h) return;
    const reply = (msg, transfer) => window.parent.postMessage({ id, ...msg }, ALLOWED, transfer || []);
    try {
      const { value, transfer } = await h(args || {}, (p) => reply({ progress: p }));
      reply({ ok: true, value }, transfer);
    } catch (err) {
      reply({ ok: false, error: String(err && err.message ? err.message : err), code: err.code, status: err.status });
    }
  });

  window.parent.postMessage({ type: 'pdfa-bridge-ready', version: PDFA.BRIDGE_VERSION }, ALLOWED);
})();
