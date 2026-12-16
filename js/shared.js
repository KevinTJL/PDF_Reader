// 扩展各部分（后台、弹窗、阅读器、桥接页）共用的配置。普通脚本，挂在 globalThis.PDFA 上。
//
// 阅读器有两种运行位置：
//   web       —— 放在 GitHub Pages 上的网页版（普通 https 网页，Chrome 里的 Gemini 能读取）
//   extension —— 扩展自带的页面（chrome-extension://…，离线可用，但 Gemini 读不到）
(function (g) {
  const WEB_ORIGIN = 'https://kevintjl.github.io';
  const WEB_VIEWER_URL = WEB_ORIGIN + '/PDF_Reader/viewer.html';

  /**
   * 生成阅读器地址。file 参数必须放在最后（网址里可能带 & 和 ?，阅读器按“file= 之后全部”来读）。
   * @param raw  true 时 fileUrl 原样拼接（给 declarativeNetRequest 的 \0 用）
   */
  function viewerUrl(mode, extId, fileUrl, raw = false) {
    const file = fileUrl == null ? '' : 'file=' + (raw ? fileUrl : encodeURIComponent(fileUrl));
    if (mode === 'web') return `${WEB_VIEWER_URL}?ext=${extId}${file ? '&' + file : ''}`;
    return `chrome-extension://${extId}/viewer.html${file ? '?' + file : ''}`;
  }

  g.PDFA = Object.freeze({
    WEB_ORIGIN,
    WEB_VIEWER_URL,
    DEFAULT_MODE: 'web',
    BRIDGE_VERSION: 1,
    // 网页版只能通过桥接页读写这些键
    STORAGE_KEY_RE: /^(doc:|src:)|^settings$/,
    viewerUrl,
  });
})(globalThis);
