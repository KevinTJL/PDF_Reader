// 公共常量与小工具

export const COLORS = [
  { hex: '#ffd400', name: '黄', emoji: '🟨' },
  { hex: '#ff6666', name: '红', emoji: '🟥' },
  { hex: '#5fb236', name: '绿', emoji: '🟩' },
  { hex: '#2ea8e5', name: '蓝', emoji: '🟦' },
  { hex: '#a28ae5', name: '紫', emoji: '🟪' },
  { hex: '#f19837', name: '橙', emoji: '🟧' },
  { hex: '#1f2337', name: '黑', emoji: '⬛' },
];

// 线宽（PDF 单位，1 = 1/72 英寸）
export const WIDTHS = [
  { value: 0.75, label: '细' },
  { value: 1.5, label: '中' },
  { value: 3, label: '粗' },
];

export const HIGHLIGHT_OPACITY = 0.5;
export const NOTE_SIZE = 18;

export const TYPE_LABELS = {
  highlight: '高亮',
  underline: '下划线',
  ink: '画笔',
  rect: '矩形框',
  note: '便签',
};

export const DEFAULT_SETTINGS = {
  colors: {
    highlight: '#ffd400',
    underline: '#ff6666',
    ink: '#ff6666',
    rect: '#2ea8e5',
    note: '#ffd400',
  },
  widths: { ink: 1.5, rect: 1.5 },
  sidebarOpen: false,
  sidebarTab: 'annotations',
};

export function uid() {
  return 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export const round2 = (n) => Math.round(n * 100) / 100;

export function normRect(x1, y1, x2, y2) {
  return [round2(Math.min(x1, x2)), round2(Math.min(y1, y2)), round2(Math.max(x1, x2)), round2(Math.max(y1, y2))];
}

/** 注释在 PDF 坐标系中的外接矩形 [x1, y1, x2, y2]（y 轴向上） */
export function bbox(a) {
  switch (a.type) {
    case 'highlight':
    case 'underline': {
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      for (const r of a.rects) {
        x1 = Math.min(x1, r[0]); y1 = Math.min(y1, r[1]);
        x2 = Math.max(x2, r[2]); y2 = Math.max(y2, r[3]);
      }
      return [x1, y1, x2, y2];
    }
    case 'ink': {
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      for (const path of a.paths) for (const [x, y] of path) {
        x1 = Math.min(x1, x); y1 = Math.min(y1, y);
        x2 = Math.max(x2, x); y2 = Math.max(y2, y);
      }
      const h = (a.width || 1) / 2;
      return [x1 - h, y1 - h, x2 + h, y2 + h];
    }
    case 'rect': {
      const h = (a.width || 1) / 2;
      return [a.rect[0] - h, a.rect[1] - h, a.rect[2] + h, a.rect[3] + h];
    }
    case 'note':
      return [a.pos[0], a.pos[1] - NOTE_SIZE, a.pos[0] + NOTE_SIZE, a.pos[1]];
  }
  return [0, 0, 0, 0];
}

/** 页内阅读顺序：从上到下、从左到右 */
export function sortAnnotations(list) {
  return [...list].sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    const ba = bbox(a), bb = bbox(b);
    if (Math.abs(bb[3] - ba[3]) > 4) return bb[3] - ba[3];
    return ba[0] - bb[0];
  });
}

export function hexToRgb01(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function colorEmoji(hex) {
  return (COLORS.find((c) => c.hex === hex) || COLORS[0]).emoji;
}

const CJK = '[\\u2E80-\\u9FFF\\uF900-\\uFAFF\\uFF00-\\uFFEF\\u3000-\\u303F]';
const CJK_GAP = new RegExp(`(${CJK})\\s+(?=${CJK})`, 'g');

/** 整理从 PDF 文本层拷出来的文字：去掉断行连字符、中文之间的多余空白等 */
export function cleanText(s) {
  return s
    .replace(/­/g, '')
    .replace(/([A-Za-z])-\s*\n\s*([a-z])/g, '$1$2')
    .replace(CJK_GAP, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function safeFilename(name, fallback = 'document') {
  const cleaned = (name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

export function formatTime(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** 简单的存储封装：扩展环境下用 chrome.storage.local，否则退回 localStorage（便于本地调试） */
const hasChromeStorage = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

export const storage = {
  async get(key) {
    if (hasChromeStorage) {
      const r = await chrome.storage.local.get(key);
      return r[key] ?? null;
    }
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch {
      return null;
    }
  },
  async set(key, value) {
    if (hasChromeStorage) return chrome.storage.local.set({ [key]: value });
    localStorage.setItem(key, JSON.stringify(value));
  },
};
