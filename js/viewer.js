// PDF 注释器 - 阅读器主程序

import * as pdfjsLib from '../lib/pdfjs/build/pdf.min.mjs';
import * as pdfjsViewer from '../lib/pdfjs/web/pdf_viewer.mjs';
import { AnnotationStore } from './store.js';
import { Overlay } from './overlay.js';
import {
  buildAnnotatedPdf, buildMarkdown, buildBackup, parseBackup, EncryptedPdfError, hasEmbeddedMark, extractEmbedded,
} from './exporter.js';
import { fileHandles, fsAccessSupported, ensureWritable } from './handles.js';
import { renderRegion, pageTextForAI } from './snapshot.js';
import { platform } from './platform.js';
import { DocText } from './doctext.js';
import { NotesPane } from './notes.js';
import {
  COLORS, WIDTHS, TYPE_LABELS, DEFAULT_SETTINGS, sortAnnotations, downloadBlob, safeFilename,
  escapeHtml, cleanText, storage,
} from './util.js';
import { applyIcons, icon } from './icons.js';

const LIB = new URL('../lib/pdfjs/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = LIB + 'build/pdf.worker.min.mjs';

const $ = (id) => document.getElementById(id);
const els = {
  container: $('viewerContainer'),
  viewer: $('viewer'),
  sidebar: $('sidebar'),
  annList: $('annList'),
  annCount: $('annCount'),
  outline: $('outlinePanel'),
  pageInput: $('pageInput'),
  pageCount: $('pageCount'),
  zoomSelect: $('zoomSelect'),
  zoomCustom: $('zoomCustom'),
  palette: $('palette'),
  widthPicker: $('widthPicker'),
  undo: $('btnUndo'),
  redo: $('btnRedo'),
  findInput: $('findInput'),
  findCount: $('findCount'),
  saveStatus: $('saveStatus'),
  exportMenu: $('exportMenu'),
  popover: $('popover'),
  selbar: $('selbar'),
  toast: $('toast'),
  fileInput: $('fileInput'),
  jsonInput: $('jsonInput'),
  emptyState: $('emptyState'),
  loadingState: $('loadingState'),
  loadingText: $('loadingText'),
  errorState: $('errorState'),
  errorText: $('errorText'),
  errorOriginal: $('errorOriginal'),
  errorExt: $('btnErrorExt'),
  textPanel: $('textPanel'),
  docText: $('docText'),
  dropHint: $('dropHint'),
};

const COLOR_TOOLS = new Set(['highlight', 'underline', 'ink', 'rect', 'note']);
const WIDTH_TOOLS = new Set(['ink', 'rect']);
const TOOL_KEYS = { v: 'select', h: 'highlight', u: 'underline', p: 'ink', r: 'rect', n: 'note', e: 'eraser', s: 'capture' };
const IS_MAC = /mac/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '');
const GEMINI_HINT = `按 ${IS_MAC ? 'Ctrl+G' : 'Alt+G'} 打开 Gemini，再按 ${IS_MAC ? '⌘V' : 'Ctrl+V'} 粘贴即可提问。`;

const state = {
  pdfDoc: null,
  loadingTask: null,
  fingerprint: null,
  title: '',
  sourceUrl: null,
  filename: '',
  tool: 'select',
  settings: structuredClone(DEFAULT_SETTINGS),
  popover: null, // { id, isNew, depth, editing }
  fileHandle: null, // 本次会话里要写回的文件（从「打开」/拖入获得，或「另存为」选的）
  savedHandle: null, // 以前第一次保存时选定、记在 IndexedDB 里的文件
  targetKey: null,
  fileDirty: false, // 有没有改动还没写进 PDF 文件
};

// ---------------------------------------------------------------- PDF.js

const eventBus = new pdfjsViewer.EventBus();
const linkService = new pdfjsViewer.PDFLinkService({
  eventBus,
  externalLinkTarget: pdfjsViewer.LinkTarget.BLANK,
  externalLinkRel: 'noopener noreferrer nofollow',
});
const findController = new pdfjsViewer.PDFFindController({ eventBus, linkService });
const pdfViewer = new pdfjsViewer.PDFViewer({
  container: els.container,
  viewer: els.viewer,
  eventBus,
  linkService,
  findController,
  annotationMode: pdfjsLib.AnnotationMode.ENABLE,
  annotationEditorMode: pdfjsLib.AnnotationEditorType.DISABLE,
  removePageBorders: true,
  imageResourcesPath: LIB + 'web/images/',
});
linkService.setViewer(pdfViewer);

const store = new AnnotationStore();
const overlay = new Overlay({
  pdfViewer,
  eventBus,
  store,
  container: els.container,
  viewerEl: els.viewer,
  getToolState: () => ({
    tool: state.tool,
    color: state.settings.colors[state.tool] || COLORS[0].hex,
    width: state.settings.widths[state.tool] || 1.5,
  }),
});

// ---------------------------------------------------------------- 设置

let settingsTimer;
function saveSettings() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => storage.set('settings', state.settings), 300);
}

async function loadSettings() {
  const saved = await storage.get('settings');
  if (saved) {
    state.settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      ...saved,
      colors: { ...DEFAULT_SETTINGS.colors, ...(saved.colors || {}) },
      widths: { ...DEFAULT_SETTINGS.widths, ...(saved.widths || {}) },
    };
  }
}

// ---------------------------------------------------------------- 工具栏

const toolButtons = [...document.querySelectorAll('[data-tool]')];

function setTool(tool) {
  if (state.tool !== tool) closePopover();
  state.tool = tool;
  for (const c of [...document.body.classList]) if (c.startsWith('tool-')) document.body.classList.remove(c);
  document.body.classList.add('tool-' + tool);
  for (const b of toolButtons) b.classList.toggle('active', b.dataset.tool === tool);
  hideSelbar();
  renderPalette();
  renderWidthPicker();
  // 先选中文字再按 H / U 也可以直接生效
  if ((tool === 'highlight' || tool === 'underline') && overlay.selectionInViewer()) {
    overlay.createFromSelection(tool, state.settings.colors[tool]);
  }
}

function renderToolColors() {
  for (const b of toolButtons) {
    const t = b.dataset.tool;
    let bar = b.querySelector('.tool-color');
    if (!COLOR_TOOLS.has(t)) continue;
    if (!bar) {
      bar = document.createElement('span');
      bar.className = 'tool-color';
      b.append(bar);
    }
    bar.style.background = state.settings.colors[t];
  }
}

function renderPalette() {
  const show = COLOR_TOOLS.has(state.tool);
  els.palette.style.visibility = show ? 'visible' : 'hidden';
  const current = state.settings.colors[state.tool];
  els.palette.innerHTML = COLORS.map(
    (c) => `<button class="swatch${c.hex === current ? ' active' : ''}" data-color="${c.hex}" style="background:${c.hex}" title="${c.name}色"></button>`
  ).join('');
}

function renderWidthPicker() {
  els.widthPicker.hidden = !WIDTH_TOOLS.has(state.tool);
  if (els.widthPicker.hidden) return;
  const current = state.settings.widths[state.tool];
  els.widthPicker.innerHTML = WIDTHS.map(
    (w) => `<button data-width="${w.value}" class="${w.value === current ? 'active' : ''}" title="${w.label}"><i style="height:${Math.max(1.5, w.value * 1.4)}px"></i></button>`
  ).join('');
}

els.palette.addEventListener('click', (e) => {
  const b = e.target.closest('[data-color]');
  if (!b || !COLOR_TOOLS.has(state.tool)) return;
  state.settings.colors[state.tool] = b.dataset.color;
  saveSettings();
  renderPalette();
  renderToolColors();
});

els.widthPicker.addEventListener('click', (e) => {
  const b = e.target.closest('[data-width]');
  if (!b) return;
  state.settings.widths[state.tool] = +b.dataset.width;
  saveSettings();
  renderWidthPicker();
});

for (const b of toolButtons) {
  b.addEventListener('click', () => {
    setTool(b.dataset.tool);
    els.container.focus({ preventScroll: true });
  });
}

function updateUndoButtons() {
  els.undo.disabled = !store.canUndo;
  els.redo.disabled = !store.canRedo;
}

function doUndo() {
  if (store.undo()) afterHistoryJump();
}
function doRedo() {
  if (store.redo()) afterHistoryJump();
}
function afterHistoryJump() {
  if (state.popover && !store.get(state.popover.id)) {
    state.popover = null;
    els.popover.hidden = true;
  }
  if (overlay.selectedId && !store.get(overlay.selectedId)) overlay.select(null);
  else if (state.popover) renderPopover();
}
els.undo.addEventListener('click', doUndo);
els.redo.addEventListener('click', doRedo);

// 页码
$('btnPrev').addEventListener('click', () => pdfViewer.previousPage());
$('btnNext').addEventListener('click', () => pdfViewer.nextPage());
els.pageInput.addEventListener('change', () => {
  const n = parseInt(els.pageInput.value, 10);
  if (state.pdfDoc && n >= 1 && n <= pdfViewer.pagesCount) pdfViewer.currentPageNumber = n;
  else els.pageInput.value = pdfViewer.currentPageNumber || '–';
});
els.pageInput.addEventListener('focus', () => els.pageInput.select());
els.pageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    els.pageInput.dispatchEvent(new Event('change'));
    els.container.focus({ preventScroll: true });
  }
});

eventBus.on('pagechanging', ({ pageNumber }) => {
  els.pageInput.value = pageNumber;
  $('btnPrev').disabled = pageNumber <= 1;
  $('btnNext').disabled = pageNumber >= pdfViewer.pagesCount;
  if (state.pdfDoc) store.setMeta({ lastPage: pageNumber });
});

// 缩放
els.zoomSelect.addEventListener('change', () => {
  if (els.zoomSelect.value === 'custom') return;
  pdfViewer.currentScaleValue = els.zoomSelect.value;
  state.settings.zoom = els.zoomSelect.value;
  saveSettings();
  els.container.focus({ preventScroll: true });
});
$('btnZoomIn').addEventListener('click', () => pdfViewer.increaseScale());
$('btnZoomOut').addEventListener('click', () => pdfViewer.decreaseScale());

eventBus.on('scalechanging', ({ scale, presetValue }) => {
  const options = [...els.zoomSelect.options];
  let match = presetValue && options.find((o) => o.value === presetValue);
  if (!match) match = options.find((o) => o.value !== 'custom' && !isNaN(+o.value) && Math.abs(+o.value - scale) < 1e-3);
  if (match) {
    els.zoomCustom.hidden = true;
    els.zoomSelect.value = match.value;
  } else {
    els.zoomCustom.hidden = false;
    els.zoomCustom.textContent = Math.round(scale * 100) + '%';
    els.zoomSelect.value = 'custom';
  }
  if (state.popover) requestAnimationFrame(positionPopover);
});

// 侧栏、笔记栏开关或窗口大小变化时，「自动 / 适合宽度 / 整页」缩放要重新适配
let resizeTimer = 0;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!state.pdfDoc) return;
    const v = pdfViewer.currentScaleValue;
    if (v === 'auto' || v === 'page-width' || v === 'page-fit') pdfViewer.currentScaleValue = v;
    if (state.popover) positionPopover();
  }, 120);
}).observe(els.container);

let wheelFactor = 1;
els.container.addEventListener(
  'wheel',
  (e) => {
    if (!(e.ctrlKey || e.metaKey) || !state.pdfDoc) return;
    e.preventDefault();
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    wheelFactor *= Math.exp(-delta / 400);
    if (Math.abs(wheelFactor - 1) * pdfViewer.currentScale >= 0.01) {
      pdfViewer.updateScale({ scaleFactor: wheelFactor, origin: [e.clientX, e.clientY], drawingDelay: 300 });
      wheelFactor = 1;
    }
  },
  { passive: false }
);

// ---------------------------------------------------------------- 搜索

function dispatchFind(type, findPrevious = false) {
  const query = els.findInput.value;
  if (!query) {
    eventBus.dispatch('findbarclose', { source: window });
    els.findCount.textContent = '';
    return;
  }
  eventBus.dispatch('find', {
    source: window, type, query, caseSensitive: false, entireWord: false,
    highlightAll: true, findPrevious, matchDiacritics: false,
  });
}
function showMatches({ current, total } = {}) {
  els.findCount.classList.remove('notfound');
  els.findCount.textContent = total ? `${current}/${total}` : '';
}
els.findInput.addEventListener('input', () => dispatchFind(''));
els.findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    dispatchFind('again', e.shiftKey);
  } else if (e.key === 'Escape') {
    els.findInput.value = '';
    dispatchFind('');
    els.container.focus({ preventScroll: true });
  }
});
eventBus.on('updatefindmatchescount', ({ matchesCount }) => showMatches(matchesCount));
eventBus.on('updatefindcontrolstate', ({ state: s, matchesCount }) => {
  if (s === pdfjsViewer.FindState.NOT_FOUND) {
    els.findCount.textContent = '无结果';
    els.findCount.classList.add('notfound');
  } else if (s !== pdfjsViewer.FindState.PENDING) {
    showMatches(matchesCount);
  }
});

// ---------------------------------------------------------------- 保存状态

store.addEventListener('status', (e) => {
  const s = e.detail;
  els.saveStatus.classList.toggle('error', s === 'error');
  els.saveStatus.textContent = s === 'saving' ? '保存中…' : s === 'saved' ? '已自动保存' : '保存失败';
});
store.addEventListener('change', () => {
  updateUndoButtons();
  scheduleListRender();
});
store.addEventListener('status', (e) => {
  if (e.detail === 'saving' && state.pdfDoc) {
    state.fileDirty = true;
    updateSaveButton();
  }
});

// ---------------------------------------------------------------- 注释弹窗

overlay.addEventListener('activate', (e) => openPopover(e.detail.id));
overlay.addEventListener('deactivate', () => closePopover());
overlay.addEventListener('capture', (e) => captureRegion(e.detail));
overlay.addEventListener('created', (e) => {
  if (e.detail.type === 'note') {
    setTool('select');
    openPopover(e.detail.id, { isNew: true });
  }
});

function openPopover(id, { isNew = false, flash = false } = {}) {
  if (state.popover && state.popover.id !== id) closePopover();
  const a = store.get(id);
  if (!a) return;
  hideSelbar();
  overlay.select(id, { flash });
  state.popover = { id, isNew, depth: store.past.length, editing: false };
  renderPopover();
  els.popover.hidden = false;
  positionPopover();
  if (isNew || a.type === 'note') {
    const ta = els.popover.querySelector('textarea');
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
  markListSelection();
}

function renderPopover() {
  const p = state.popover;
  const a = p && store.get(p.id);
  if (!a) return;
  const swatches = COLORS.map(
    (c) => `<button class="swatch${c.hex === a.color ? ' active' : ''}" data-color="${c.hex}" style="background:${c.hex}" title="${c.name}色"></button>`
  ).join('');
  const focused = document.activeElement && els.popover.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA';
  if (focused) {
    // 正在输入时只更新颜色，不重建 textarea
    els.popover.querySelector('.pop-colors').innerHTML = swatches;
    return;
  }
  els.popover.innerHTML = `
    <div class="pop-head">
      <span class="pop-title">${TYPE_LABELS[a.type]} · 第 ${a.page + 1} 页</span>
      <button class="icon-btn" data-act="to-note" title="加入笔记">${icon('notePlus')}</button>
      ${a.text ? `<button class="icon-btn" data-act="copy" title="复制原文">${icon('copy')}</button>` : ''}
      <button class="icon-btn danger" data-act="delete" title="删除（Delete）">${icon('trash')}</button>
      <button class="icon-btn" data-act="close" title="关闭（Esc）">${icon('x')}</button>
    </div>
    <div class="pop-head pop-colors">${swatches}</div>
    ${a.text ? `<p class="pop-quote" style="--c:${escapeHtml(a.color)}">${escapeHtml(a.text)}</p>` : ''}
    <textarea placeholder="${a.type === 'note' ? '写点什么…' : '添加批注…'}">${escapeHtml(a.comment || '')}</textarea>`;
}

function positionPopover() {
  const p = state.popover;
  const a = p && store.get(p.id);
  if (!a) return;
  const r = overlay.clientRect(a);
  if (!r) return;
  const pop = els.popover;
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  const margin = 8;
  const minTop = document.getElementById('toolbar').getBoundingClientRect().bottom + margin;
  const maxTop = innerHeight - ph - margin;
  let top = r.bottom + 10;
  if (top > maxTop) top = r.top - ph - 10;
  top = Math.max(minTop, Math.min(top, maxTop));
  let left = Math.max(margin, Math.min(r.left, innerWidth - pw - margin));
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
}

function closePopover() {
  const p = state.popover;
  if (!p) return;
  state.popover = null;
  els.popover.hidden = true;
  const a = store.get(p.id);
  // 新建后什么都没写的便签直接丢弃
  if (p.isNew && a && a.type === 'note' && !(a.comment || '').trim()) {
    if (store.past.length === p.depth) store.rollback();
    else store.remove(a.id, { checkpoint: false });
  }
  overlay.select(null);
  markListSelection();
}

function deleteAnnotation(id) {
  if (state.popover && state.popover.id === id) {
    state.popover = null;
    els.popover.hidden = true;
  }
  store.remove(id);
  overlay.select(null);
  toast('已删除（Ctrl+Z 可撤销）');
}

els.popover.addEventListener('click', async (e) => {
  const p = state.popover;
  if (!p) return;
  const sw = e.target.closest('[data-color]');
  if (sw) {
    store.update(p.id, { color: sw.dataset.color });
    renderPopover();
    return;
  }
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'delete') deleteAnnotation(p.id);
  else if (act === 'close') closePopover();
  else if (act === 'copy') {
    const a = store.get(p.id);
    await copyText(a.text);
  } else if (act === 'to-note') {
    const a = store.get(p.id);
    closePopover();
    if (a) notesPane.insertAnnotation(a);
  }
});

els.popover.addEventListener('input', (e) => {
  const p = state.popover;
  if (!p || e.target.tagName !== 'TEXTAREA') return;
  if (!p.editing) {
    store.checkpoint();
    p.editing = true;
  }
  store.update(p.id, { comment: e.target.value }, { checkpoint: false });
});
els.popover.addEventListener('focusout', () => {
  if (state.popover) state.popover.editing = false;
});

document.addEventListener(
  'pointerdown',
  (e) => {
    if (!els.exportMenu.hidden && !e.target.closest('.menu-wrap')) els.exportMenu.hidden = true;
    if (!state.popover) return;
    if (els.popover.contains(e.target)) return;
    if (els.container.contains(e.target)) return; // 页面内的点击由 overlay 决定
    closePopover();
  },
  true
);

els.container.addEventListener('scroll', () => {
  if (state.popover) requestAnimationFrame(positionPopover);
  hideSelbar();
});
window.addEventListener('resize', () => state.popover && positionPopover());

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    toast('复制失败', { type: 'error' });
  }
}

// ---------------------------------------------------------------- 选中文字后的快捷条 / 高亮工具

document.addEventListener('pointerup', (e) => {
  if (e.button !== 0 || !state.pdfDoc) return;
  if (!els.container.contains(e.target)) return;
  setTimeout(() => {
    if (state.tool === 'highlight' || state.tool === 'underline') {
      overlay.createFromSelection(state.tool, state.settings.colors[state.tool]);
    } else if (state.tool === 'select') {
      maybeShowSelbar();
    }
  }, 0);
});

document.addEventListener('selectionchange', () => {
  if (!els.selbar.hidden && !overlay.selectionInViewer()) hideSelbar();
});

function maybeShowSelbar() {
  const range = overlay.selectionInViewer();
  if (!range) return hideSelbar();
  const swatches = COLORS.slice(0, 6).map(
    (c) => `<button class="swatch" data-color="${c.hex}" style="background:${c.hex}" title="${c.name}色高亮"></button>`
  ).join('');
  els.selbar.innerHTML = `${swatches}<span class="sep"></span>
    <button class="icon-btn" data-act="underline" title="下划线">${icon('underline')}</button>
    <button class="icon-btn" data-act="note" title="高亮并写批注">${icon('note')}</button>
    <button class="icon-btn" data-act="copy" title="复制（自动去掉断行）">${icon('copy')}</button>
    <button class="icon-btn" data-act="to-note" title="把选中的文字加入笔记">${icon('notePlus')}</button>
    <button class="icon-btn" data-act="ai" title="复制给 AI（附上标题和页码），然后在 Gemini 里粘贴">${icon('sparkles')}</button>`;
  els.selbar.hidden = false;
  const r = range.getBoundingClientRect();
  const w = els.selbar.offsetWidth, h = els.selbar.offsetHeight;
  const minTop = document.getElementById('toolbar').getBoundingClientRect().bottom + 6;
  let top = r.top - h - 8;
  if (top < minTop) top = r.bottom + 8;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8));
  els.selbar.style.top = top + 'px';
  els.selbar.style.left = left + 'px';
}

function hideSelbar() {
  els.selbar.hidden = true;
}

els.selbar.addEventListener('mousedown', (e) => e.preventDefault()); // 保留选区
els.selbar.addEventListener('click', async (e) => {
  const sw = e.target.closest('[data-color]');
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (sw) {
    overlay.createFromSelection('highlight', sw.dataset.color);
  } else if (act === 'underline') {
    overlay.createFromSelection('underline', state.settings.colors.underline);
  } else if (act === 'note') {
    const [a] = overlay.createFromSelection('highlight', state.settings.colors.highlight);
    if (a) {
      hideSelbar();
      openPopover(a.id, { isNew: false });
      els.popover.querySelector('textarea').focus();
      return;
    }
  } else if (act === 'copy') {
    await copyText(cleanText(window.getSelection().toString()));
  } else if (act === 'to-note') {
    const sel = window.getSelection();
    const text = cleanText(sel.toString());
    const node = sel.rangeCount ? sel.getRangeAt(0).startContainer : null;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    const pageEl = el && el.closest('.page');
    if (text) notesPane.insertQuote(text, pageEl ? +pageEl.dataset.pageNumber : pdfViewer.currentPageNumber);
    sel.removeAllRanges();
  } else if (act === 'ai') {
    const sel = window.getSelection();
    const text = cleanText(sel.toString());
    const node = sel.rangeCount ? sel.getRangeAt(0).startContainer : null;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    const pageEl = el && el.closest('.page');
    const pageNo = pageEl ? +pageEl.dataset.pageNumber : pdfViewer.currentPageNumber;
    copyForAI(`以下内容摘自《${state.title}》第 ${pageNo} 页：\n\n${text}\n\n我的问题：`, '选中的文字');
  }
  hideSelbar();
});

// ---------------------------------------------------------------- 侧栏

function applySidebar() {
  const open = !!state.settings.sidebarOpen && !!state.pdfDoc;
  els.sidebar.hidden = !open;
  $('btnSidebar').classList.toggle('active', open);
  const tab = state.settings.sidebarTab || 'annotations';
  for (const b of els.sidebar.querySelectorAll('[data-tab]')) b.classList.toggle('active', b.dataset.tab === tab);
  els.annList.hidden = tab !== 'annotations';
  els.outline.hidden = tab !== 'outline';
  els.textPanel.hidden = tab !== 'text';
  // 全文平时放在页面里但视觉隐藏（AI 助手仍能读到）；打开「全文」页时挪进侧栏直接显示
  const showText = open && tab === 'text';
  if (showText && els.docText.parentNode !== els.textPanel) els.textPanel.append(els.docText);
  if (!showText && els.docText.parentNode !== document.body) document.body.append(els.docText);
  els.docText.classList.toggle('visually-hidden', !showText);
}

const docText = new DocText(els.docText);
let notesTimer = 0;
const refreshDocNotes = () => {
  clearTimeout(notesTimer);
  notesTimer = setTimeout(() => docText.renderNotes(store.list, store.notes), 400);
};
store.addEventListener('change', refreshDocNotes);
store.addEventListener('notes', refreshDocNotes);

// ---------------------------------------------------------------- 笔记栏

const notesPane = new NotesPane({
  store,
  toast: (msg) => toast(msg),
  onJump: (annId, page) => {
    const a = annId && store.get(annId);
    if (a) {
      if (state.tool !== 'select') setTool('select');
      overlay.jumpTo(a);
      overlay.select(a.id, { flash: true });
      setTimeout(() => {
        if (!state.popover && overlay.selectedId === a.id) overlay.select(null);
      }, 1800);
    } else if (page >= 1 && state.pdfDoc && page <= pdfViewer.pagesCount) {
      pdfViewer.currentPageNumber = page;
    }
  },
  onVisibility: (open, width) => {
    $('btnNotes').classList.toggle('active', open);
    if (!state.pdfDoc) return;
    state.settings.notesOpen = open;
    if (width) state.settings.notesWidth = Math.round(width);
    saveSettings();
  },
});
$('btnNotes').addEventListener('click', () => {
  if (requireDoc()) notesPane.toggle();
});

// 注释卡片可以拖进笔记
els.annList.addEventListener('dragstart', (e) => {
  const card = e.target.closest('.ann-card');
  const a = card && store.get(card.dataset.id);
  if (!a) return;
  e.dataTransfer.setData('application/x-pdfa-ann', a.id);
  e.dataTransfer.setData('text/plain', a.text || a.comment || '');
  e.dataTransfer.effectAllowed = 'copy';
});

$('btnSidebar').addEventListener('click', () => {
  state.settings.sidebarOpen = !state.settings.sidebarOpen;
  saveSettings();
  applySidebar();
});
els.sidebar.querySelector('.tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  state.settings.sidebarTab = b.dataset.tab;
  saveSettings();
  applySidebar();
});

let listRaf = 0;
function scheduleListRender() {
  cancelAnimationFrame(listRaf);
  listRaf = requestAnimationFrame(renderList);
}

function renderList() {
  const list = sortAnnotations(store.list);
  els.annCount.textContent = list.length;
  if (!state.pdfDoc) {
    els.annList.innerHTML = '';
    return;
  }
  if (!list.length) {
    els.annList.innerHTML =
      '<div class="empty">还没有注释。<br>选中文字即可快速高亮，<br>也可以用工具栏的画笔、矩形框和便签。</div>';
    return;
  }
  let html = '';
  let page = -1;
  for (const a of list) {
    if (a.page !== page) {
      page = a.page;
      html += `<div class="page-heading">第 ${page + 1} 页</div>`;
    }
    const sel = a.id === overlay.selectedId ? ' selected' : '';
    html += `<div class="ann-card${sel}" draggable="true" title="点击跳转；可以拖进笔记" data-id="${escapeHtml(a.id)}" style="--c:${escapeHtml(a.color)}">
      <div class="meta">${TYPE_LABELS[a.type] || ''}${a.type === 'ink' ? `（${a.paths.length} 笔）` : ''}</div>
      ${a.text ? `<blockquote>${escapeHtml(a.text)}</blockquote>` : ''}
      ${a.comment ? `<div class="comment${a.text ? '' : ' solo'}">${escapeHtml(a.comment)}</div>` : ''}
    </div>`;
  }
  els.annList.innerHTML = html;
}

function markListSelection() {
  for (const c of els.annList.querySelectorAll('.ann-card')) {
    c.classList.toggle('selected', c.dataset.id === overlay.selectedId);
  }
}

els.annList.addEventListener('click', (e) => {
  const card = e.target.closest('.ann-card');
  if (!card) return;
  const a = store.get(card.dataset.id);
  if (!a) return;
  if (state.tool !== 'select') setTool('select');
  overlay.jumpTo(a);
  requestAnimationFrame(() => openPopover(a.id, { flash: true }));
});

async function renderOutline(doc) {
  els.outline.innerHTML = '';
  let outline = null;
  try {
    outline = await doc.getOutline();
  } catch {}
  if (doc !== state.pdfDoc) return;
  if (!outline || !outline.length) {
    els.outline.innerHTML = '<div class="empty">这个 PDF 没有目录</div>';
    return;
  }
  const build = (items) => {
    const ul = document.createElement('ul');
    for (const it of items) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.textContent = it.title || '（无标题）';
      a.addEventListener('click', () => {
        if (it.dest) linkService.goToDestination(it.dest);
        else if (it.url) window.open(it.url, '_blank', 'noopener');
      });
      li.append(a);
      if (it.items && it.items.length) li.append(build(it.items));
      ul.append(li);
    }
    return ul;
  };
  const root = build(outline);
  root.className = 'outline';
  els.outline.append(root);
}

// ---------------------------------------------------------------- 导出菜单

$('btnExport').addEventListener('click', () => {
  els.exportMenu.hidden = !els.exportMenu.hidden;
});

els.exportMenu.addEventListener('click', (e) => {
  const act = e.target.closest('[data-action]')?.dataset.action;
  if (!act) return;
  els.exportMenu.hidden = true;
  ({
    'save-as': () => saveToFile({ saveAs: true }),
    'export-md': exportMarkdown,
    'export-json': exportJson,
    'import-json': () => els.jsonInput.click(),
    'download-original': downloadOriginal,
    print: printAnnotated,
    'copy-page-text': copyPageText,
    'copy-all-text': copyAllText,
    'open-native-tab': openNativeTab,
    'clear-all': clearAll,
  })[act]?.();
});

function isWebSource() {
  return !!state.sourceUrl && /^https?:/i.test(state.sourceUrl);
}

function baseName() {
  const fromFile = (state.filename || '').replace(/\.pdf$/i, '');
  return safeFilename(fromFile || state.title, 'document');
}

function requireDoc() {
  if (!state.pdfDoc) {
    toast('请先打开一个 PDF', { type: 'error' });
    return false;
  }
  return true;
}

async function exportPdf() {
  if (!requireDoc()) return;
  if (!store.list.length) {
    toast('当前还没有注释，已下载原始 PDF');
    return downloadOriginal();
  }
  toast('正在生成带注释的 PDF…', { duration: 0 });
  try {
    const bytes = await state.pdfDoc.getData();
    const out = await buildAnnotatedPdf(bytes, store.list, { fingerprint: state.fingerprint, notes: store.notes });
    downloadBlob(new Blob([out], { type: 'application/pdf' }), `${baseName()}_注释版.pdf`);
    toast(`已导出带 ${store.list.length} 条注释的 PDF`);
  } catch (err) {
    console.error(err);
    if (err instanceof EncryptedPdfError) {
      toast('这个 PDF 有加密保护，无法写入注释。可以改用「导出笔记（Markdown）」或「备份注释（JSON）」。', {
        type: 'error',
        duration: 8000,
      });
    } else {
      toast('生成失败：' + (err.message || err), { type: 'error', duration: 6000 });
    }
  }
}

// ---------------------------------------------------------------- 分享给 AI（Gemini 等）
//
// Gemini in Chrome 读不到扩展自己的页面，所以这里把内容放进剪贴板，
// 用户按 Alt+G 打开 Gemini 后直接粘贴。

async function copyForAI(textOrPromise, label) {
  const textPromise = Promise.resolve(textOrPromise);
  try {
    // 在点击的当下就调用 write，内容可以稍后生成（避免失去用户手势）
    await navigator.clipboard.write([
      new ClipboardItem({ 'text/plain': textPromise.then((t) => new Blob([t], { type: 'text/plain' })) }),
    ]);
  } catch (err) {
    try {
      await navigator.clipboard.writeText(await textPromise);
    } catch (err2) {
      console.error(err, err2);
      toast('复制失败：' + (err2.message || err2), { type: 'error', duration: 5000 });
      return;
    }
  }
  const n = (await textPromise).length;
  toast(`${label}已复制（${n.toLocaleString()} 字）。${GEMINI_HINT}`, { duration: 6000 });
}

function copyPageText() {
  if (!requireDoc()) return;
  const n = pdfViewer.currentPageNumber;
  const text = state.pdfDoc
    .getPage(n)
    .then(pageTextForAI)
    .then((t) => `以下是《${state.title}》第 ${n} 页的内容：\n\n${t || '（这一页没有可提取的文字，可能是扫描件，请改用截图）'}\n\n我的问题：`);
  copyForAI(text, `第 ${n} 页的文字`);
}

function copyAllText() {
  if (!requireDoc()) return;
  const doc = state.pdfDoc;
  const total = doc.numPages;
  toast('正在提取全文…', { duration: 0 });
  const text = (async () => {
    const parts = [`以下是《${state.title}》的全文（共 ${total} 页）：`];
    for (let i = 1; i <= total; i++) {
      parts.push(`\n--- 第 ${i} 页 ---\n` + (await pageTextForAI(await doc.getPage(i))));
      if (i % 10 === 0) els.toast.textContent = `正在提取全文… ${i}/${total}`;
    }
    parts.push('\n我的问题：');
    return parts.join('\n');
  })();
  copyForAI(text, '全文');
}

function captureRegion({ page, rect }) {
  if (!state.pdfDoc) return;
  const pv = pdfViewer.getPageView(page);
  const rotation = pv ? pv.viewport.rotation : 0;
  const blob = state.pdfDoc
    .getPage(page + 1)
    .then((p) => renderRegion(p, rotation, rect, store.onPage(page)));
  setTool('select');
  toast('正在生成截图…', { duration: 0 });
  navigator.clipboard
    .write([new ClipboardItem({ 'image/png': blob })])
    .then(() => toast(`截图已复制到剪贴板。${GEMINI_HINT}`, { duration: 6000 }))
    .catch(async (err) => {
      console.error(err);
      try {
        downloadBlob(await blob, `${baseName()}_第${page + 1}页截图.png`);
        toast('无法写入剪贴板，已改为下载图片', { type: 'error', duration: 5000 });
      } catch (e2) {
        toast('截图失败：' + (e2.message || e2), { type: 'error', duration: 5000 });
      }
    });
}

/** 在新标签页用 Chrome 自带阅读器打开同一份 PDF（不关闭注释器），方便 Gemini 读取全文 */
async function openNativeTab() {
  if (!requireDoc()) return;
  const hint = `已在新标签页用 Chrome 自带阅读器打开。在那个标签页里按 ${IS_MAC ? 'Ctrl+G' : 'Alt+G'}，Gemini 就能读这份 PDF。`;
  if (state.sourceUrl && /^(https?|file):/i.test(state.sourceUrl)) {
    try {
      const res = await platform.runtime({ type: 'open-native-tab', url: state.sourceUrl });
      if (!res || !res.ok) throw new Error(res && res.error);
      toast(hint, { duration: 7000 });
    } catch (err) {
      toast('无法打开：' + (err.message || err), { type: 'error', duration: 6000 });
    }
    return;
  }
  // 用「打开」或拖入的文件没有网址，用一份临时副本打开
  const url = URL.createObjectURL(new Blob([await state.pdfDoc.getData()], { type: 'application/pdf' }));
  if (!window.open(url, '_blank')) toast('浏览器拦截了新标签页', { type: 'error' });
  else toast(hint, { duration: 7000 });
  setTimeout(() => URL.revokeObjectURL(url), 30 * 60_000);
}

// ---------------------------------------------------------------- 保存到文件（覆盖原文件）

const isFileSource = () => !!state.sourceUrl && /^file:/i.test(state.sourceUrl);
const hasLocalTarget = () => !!(state.fileHandle || state.savedHandle || isFileSource());

function updateSaveButton() {
  const btn = $('btnSave');
  const target = state.fileHandle || state.savedHandle;
  btn.querySelector('.dirty-dot').hidden = !(state.pdfDoc && hasLocalTarget() && state.fileDirty);
  btn.title = target
    ? `保存到「${target.name}」（Ctrl+S）`
    : isFileSource()
      ? '保存到原文件（Ctrl+S，第一次需要在窗口里选中原文件确认一次）'
      : '保存为 PDF 文件（Ctrl+S，第一次会询问保存位置）';
}

/** 本地文件第一次保存时，让保存窗口尽量直接打开原文件所在的常用目录 */
function guessStartIn() {
  if (!isFileSource()) return undefined;
  let path = '';
  try {
    path = decodeURIComponent(new URL(state.sourceUrl).pathname).toLowerCase();
  } catch {}
  if (path.includes('/downloads/')) return 'downloads';
  if (path.includes('/desktop/')) return 'desktop';
  if (path.includes('/documents/')) return 'documents';
  return undefined;
}

let saving = false;
async function saveToFile({ saveAs = false } = {}) {
  if (!requireDoc() || saving) return;
  if (!fsAccessSupported) {
    toast('当前浏览器不支持直接写入文件，已改为下载带注释的 PDF');
    return exportPdf();
  }
  saving = true;
  try {
    let handle = saveAs ? null : state.fileHandle || state.savedHandle;
    let picked = false;
    if (!handle) {
      if (!saveAs && isFileSource()) {
        toast(`第一次保存：请在弹出的窗口里选中原文件「${state.filename}」并确认替换。之后按 Ctrl+S 就会直接覆盖保存。`, { duration: 0 });
      }
      const opts = {
        suggestedName: state.filename || baseName() + '.pdf',
        id: 'pdf-annotator-save',
        types: [{ description: 'PDF 文件', accept: { 'application/pdf': ['.pdf'] } }],
      };
      const startIn = guessStartIn();
      if (startIn) opts.startIn = startIn;
      try {
        handle = await window.showSaveFilePicker(opts);
      } catch (err) {
        els.toast.hidden = true;
        if (err.name !== 'AbortError') toast('无法打开保存窗口：' + err.message, { type: 'error', duration: 6000 });
        return;
      }
      picked = true;
    }
    if (!(await ensureWritable(handle))) {
      toast('没有获得写入这个文件的权限，未保存', { type: 'error', duration: 5000 });
      return;
    }
    toast('正在保存…', { duration: 0 });
    const bytes = await buildAnnotatedPdf(await state.pdfDoc.getData(), store.list, {
      notes: store.notes,
      fingerprint: state.fingerprint,
      savedAt: Date.now(),
    });
    const writable = await handle.createWritable();
    await writable.write(bytes);
    await writable.close();

    if (saveAs) {
      state.fileHandle = handle; // 另存为之后，本次的 Ctrl+S 都保存到新文件
    } else if (picked) {
      state.savedHandle = handle; // 记住这次选的文件，以后打开同一份 PDF 时 Ctrl+S 直接覆盖
      fileHandles.set(state.targetKey, handle);
    }
    state.fileDirty = false;
    updateSaveButton();
    els.saveStatus.classList.remove('error');
    els.saveStatus.textContent = '已保存到文件';
    toast(`已保存到「${handle.name}」${store.list.length ? `（${store.list.length} 条注释）` : ''}`);
  } catch (err) {
    console.error(err);
    if (err instanceof EncryptedPdfError) {
      toast('这个 PDF 有加密保护，无法写入注释。注释仍保存在浏览器里，也可以导出 Markdown / JSON。', { type: 'error', duration: 8000 });
    } else if (err.name === 'NoModificationAllowedError' || err.name === 'InvalidStateError') {
      toast('文件可能正被其他程序打开（比如 Acrobat），关闭后再按 Ctrl+S。', { type: 'error', duration: 7000 });
    } else if (err.name === 'NotAllowedError') {
      toast('没有写入这个文件的权限，未保存', { type: 'error', duration: 5000 });
    } else {
      toast('保存失败：' + (err.message || err), { type: 'error', duration: 6000 });
    }
  } finally {
    saving = false;
  }
}

$('btnSave').addEventListener('click', () => saveToFile());

async function annotatedBlob() {
  const bytes = await state.pdfDoc.getData();
  if (!store.list.length) return new Blob([bytes], { type: 'application/pdf' });
  return new Blob([await buildAnnotatedPdf(bytes, store.list, { fingerprint: state.fingerprint, notes: store.notes })], { type: 'application/pdf' });
}

/** 打印：生成带注释的 PDF，在新标签页用 Chrome 自带阅读器打开，在那里打印 */
async function printAnnotated() {
  if (!requireDoc()) return;
  toast('正在准备打印版…', { duration: 0 });
  try {
    const url = URL.createObjectURL(await annotatedBlob());
    const win = window.open(url, '_blank');
    if (!win) throw new Error('浏览器拦截了新标签页');
    toast('已在新标签页打开带注释的 PDF，请在那里按 Ctrl+P 打印', { duration: 5000 });
    setTimeout(() => URL.revokeObjectURL(url), 10 * 60_000);
  } catch (err) {
    console.error(err);
    if (err instanceof EncryptedPdfError) toast('这个 PDF 有加密保护，无法生成带注释的打印版。', { type: 'error', duration: 6000 });
    else toast('无法打开打印版：' + (err.message || err), { type: 'error', duration: 6000 });
  }
}

function exportMarkdown() {
  if (!requireDoc()) return;
  const md = buildMarkdown(store.list, { title: state.title, source: state.sourceUrl || state.filename, notes: store.notes });
  downloadBlob(new Blob([md], { type: 'text/markdown;charset=utf-8' }), `${baseName()}_笔记.md`);
}

function exportJson() {
  if (!requireDoc()) return;
  const json = buildBackup({
    fingerprint: state.fingerprint, title: state.title, source: state.sourceUrl || state.filename, annotations: store.list,
    notes: store.notes,
  });
  downloadBlob(new Blob([json], { type: 'application/json' }), `${baseName()}_注释备份.json`);
}

els.jsonInput.addEventListener('change', async () => {
  const file = els.jsonInput.files[0];
  els.jsonInput.value = '';
  if (!file || !requireDoc()) return;
  try {
    const data = parseBackup(await file.text());
    if (data.fingerprint && data.fingerprint !== state.fingerprint) {
      const ok = confirm(`这份备份来自另一个 PDF（${data.title || '未知标题'}），页码和位置可能对不上。仍要导入吗？`);
      if (!ok) return;
    }
    const byId = new Map(store.list.map((a) => [a.id, a]));
    let added = 0;
    for (const a of data.annotations) {
      if (a.page >= state.pdfDoc.numPages) continue;
      if (!byId.has(a.id)) added++;
      byId.set(a.id, a);
    }
    store.replaceAll([...byId.values()]);
    if (data.notes.length) {
      const nById = new Map(store.notes.map((n) => [n.id, n]));
      for (const n of data.notes) nById.set(n.id, n);
      store.replaceNotes([...nById.values()]);
    }
    toast(`已导入 ${data.annotations.length} 条注释（新增 ${added} 条）${data.notes.length ? `、${data.notes.length} 条笔记` : ''}`);
  } catch (err) {
    toast('导入失败：' + err.message, { type: 'error', duration: 5000 });
  }
});

async function downloadOriginal() {
  if (!requireDoc()) return;
  const bytes = await state.pdfDoc.getData();
  downloadBlob(new Blob([bytes], { type: 'application/pdf' }), `${baseName()}.pdf`);
}

function clearAll() {
  if (!requireDoc() || !store.list.length) return;
  if (!confirm(`确定清空本文件的全部 ${store.list.length} 条注释吗？（之后仍可用 Ctrl+Z 撤销）`)) return;
  closePopover();
  store.replaceAll([]);
}

async function openNative() {
  if (!isWebSource()) return;
  await store.flush();
  try {
    const res = await platform.runtime({ type: 'bypass-once', url: state.sourceUrl });
    if (!res || !res.ok) throw new Error(res && res.error);
    location.href = state.sourceUrl;
  } catch {
    toast('无法临时放行这个网址。可以在扩展图标的弹窗里关闭「自动用注释器打开 PDF」后再打开。', {
      type: 'error',
      duration: 7000,
    });
  }
}

// ---------------------------------------------------------------- 打开文件

/** 用系统文件窗口打开（能拿到文件句柄，之后可以直接覆盖保存） */
async function pickAndOpen() {
  if (!window.showOpenFilePicker) return els.fileInput.click();
  let handle;
  try {
    [handle] = await window.showOpenFilePicker({
      id: 'pdf-annotator-open',
      types: [{ description: 'PDF 文件', accept: { 'application/pdf': ['.pdf'] } }],
    });
  } catch (err) {
    if (err.name !== 'AbortError') els.fileInput.click();
    return;
  }
  await openFile(await handle.getFile(), handle);
}

$('btnOpen').addEventListener('click', pickAndOpen);
$('btnOpenBig').addEventListener('click', pickAndOpen);
$('btnErrorOpen').addEventListener('click', pickAndOpen);
els.errorExt.addEventListener('click', async () => {
  try {
    await platform.runtime({ type: 'open-in-extension', url: state.sourceUrl });
  } catch (err) {
    toast('无法切换：' + err.message, { type: 'error' });
  }
});
els.errorOriginal.addEventListener('click', (e) => {
  e.preventDefault();
  openNative();
});
els.fileInput.addEventListener('change', () => {
  const f = els.fileInput.files[0];
  els.fileInput.value = '';
  if (f) openFile(f);
});

async function openFile(file, handle = null) {
  const data = new Uint8Array(await file.arrayBuffer());
  history.replaceState(null, '', platform.baseUrl());
  await openPdf({ data, filename: file.name, handle });
}

let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  els.dropHint.hidden = false;
});
window.addEventListener('dragover', (e) => {
  if (hasFiles(e)) e.preventDefault();
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  if (--dragDepth <= 0) {
    dragDepth = 0;
    els.dropHint.hidden = true;
  }
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  els.dropHint.hidden = true;
  const isPdf = (f) => f && (f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  // 拖放的数据只在事件期间有效，先同步取出文件和句柄
  const item = [...e.dataTransfer.items].find((i) => i.kind === 'file' && isPdf(i.getAsFile()));
  if (!item) return toast('请拖入 PDF 文件', { type: 'error' });
  const file = item.getAsFile();
  const handlePromise = item.getAsFileSystemHandle ? item.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null);
  handlePromise.then((h) => openFile(file, h && h.kind === 'file' ? h : null));
});

function showState(which) {
  els.emptyState.hidden = which !== 'empty';
  els.loadingState.hidden = which !== 'loading';
  els.errorState.hidden = which !== 'error';
  els.container.style.visibility = which === 'viewer' ? 'visible' : 'hidden';
}

function filenameFromUrl(url) {
  try {
    return decodeURIComponent(pdfjsLib.getPdfFilenameFromUrl(url, '') || '');
  } catch {
    return '';
  }
}

function readLocalFile(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      if ((xhr.status === 0 || xhr.status === 200) && xhr.response && xhr.response.byteLength) {
        resolve(new Uint8Array(xhr.response));
      } else reject(Object.assign(new Error('FILE_ACCESS'), { fileAccess: true }));
    };
    xhr.onerror = () => reject(Object.assign(new Error('FILE_ACCESS'), { fileAccess: true }));
    xhr.send();
  });
}

let openSeq = 0;

// PDF.js 6 的文档对象没有 destroy()，要通过它的 loadingTask 释放
function destroyDoc(doc) {
  try {
    doc && doc.loadingTask && doc.loadingTask.destroy().catch(() => {});
  } catch {}
}
async function openPdf({ url = null, data = null, filename = '', handle = null }) {
  const seq = ++openSeq;
  closePopover();
  hideSelbar();
  showState('loading');
  els.loadingText.textContent = '正在加载 PDF…';

  if (state.loadingTask) {
    state.loadingTask.destroy().catch(() => {});
    state.loadingTask = null;
  }
  notesPane.flush();
  if (state.pdfDoc) {
    await store.flush();
    pdfViewer.setDocument(null);
    linkService.setDocument(null);
    overlay.reset();
    destroyDoc(state.pdfDoc);
    state.pdfDoc = null;
  }

  docText.clear();
  state.sourceUrl = url;
  state.fileHandle = handle;
  state.savedHandle = null;
  state.fileDirty = false;
  state.passwordCancelled = false;
  state.filename = filename || (url ? filenameFromUrl(url) : '') || 'document.pdf';
  updateSaveButton();

  const loadDoc = (src) => {
    const task = pdfjsLib.getDocument({
      cMapUrl: LIB + 'cmaps/',
      cMapPacked: true,
      standardFontDataUrl: LIB + 'standard_fonts/',
      wasmUrl: LIB + 'wasm/',
      iccUrl: LIB + 'iccs/',
      isEvalSupported: false,
      enableXfa: false,
      ...(src.data ? { data: src.data } : { url: src.url, withCredentials: true }),
    });
    state.loadingTask = task;
    task.onPassword = (update, reason) => {
      const msg = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? '密码不正确，请重新输入：' : '这个 PDF 需要密码才能打开：';
      const pw = prompt(msg);
      if (pw === null) {
        state.passwordCancelled = true;
        task.destroy();
      } else update(pw);
    };
    task.onProgress = ({ loaded, total }) => {
      if (total > 0) els.loadingText.textContent = `正在加载 PDF… ${Math.min(100, Math.round((loaded / total) * 100))}%`;
    };
    return task.promise;
  };

  try {
    if (url && !platform.inExtension) {
      // 网页版：由扩展代为下载（网页自己跨域下载会被拦）
      data = await platform.fetchPdf(url, ({ loaded, total }) => {
        els.loadingText.textContent = total
          ? `正在加载 PDF… ${Math.min(100, Math.round((loaded / total) * 100))}%`
          : `正在加载 PDF… ${(loaded / 1048576).toFixed(1)} MB`;
      });
    } else if (url && /^file:/i.test(url)) {
      data = await readLocalFile(url);
    }
    let doc = await loadDoc(data ? { data } : { url });
    if (seq !== openSeq) return void destroyDoc(doc);

    let info = null, metadata = null;
    try {
      ({ info, metadata } = await doc.getMetadata());
    } catch {}

    // 本工具保存过的 PDF：把里面的注释取出来变回可编辑的，并从页面上去掉，避免重复显示
    let embedded = null;
    if (hasEmbeddedMark(info)) {
      els.loadingText.textContent = '正在读取文件里保存的注释…';
      try {
        embedded = await extractEmbedded(await doc.getData());
      } catch (e) {
        console.warn('[PDF 注释器] 读取文件内注释失败', e);
      }
      if (embedded) {
        const old = doc;
        doc = await loadDoc({ data: embedded.bytes });
        destroyDoc(old);
      }
      if (seq !== openSeq) return void destroyDoc(doc);
    }

    state.loadingTask = null;
    state.pdfDoc = doc;
    state.fingerprint = doc.fingerprints[0];

    let title = state.filename.replace(/\.pdf$/i, '');
    const t = (metadata && metadata.get('dc:title')) || (info && info.Title);
    if (t && t.trim().length > 2 && !/^(untitled|microsoft word)/i.test(t.trim())) title = t.trim();
    state.title = title;
    document.title = `${title} - PDF 注释器`;

    let sourceKey = null;
    if (url && /^https?:/i.test(url)) {
      try {
        const u = new URL(url);
        sourceKey = u.origin + u.pathname;
      } catch {}
    }
    await store.open(state.fingerprint, { title, source: url || filename }, sourceKey);
    state.restorePage = store.meta.lastPage || 1;

    if (embedded) {
      // 浏览器里的记录比文件新（上次改完没保存到文件），就用浏览器里的；否则以文件为准
      const browserNewer = (store.meta.annUpdated || 0) > embedded.savedAt;
      if (!browserNewer) {
        store.load(embedded.annotations, embedded.notes);
        store.meta.annUpdated = embedded.savedAt;
      }
      state.fileDirty = browserNewer;
    } else {
      if (store.migratedCount) {
        store.setMeta({}); // 写入新指纹下
        toast(`这个网址的文件内容有变化，已恢复上次的 ${store.migratedCount} 条注释和笔记（位置可能略有偏差）`, { duration: 6000 });
      }
      state.fileDirty = store.list.length > 0 || store.notes.length > 0; // 文件里还没有这些注释
    }

    state.targetKey = isFileSource() ? 'file:' + url : 'fp:' + state.fingerprint;
    if (!state.fileHandle) state.savedHandle = await fileHandles.get(state.targetKey);
    updateSaveButton();

    overlay.reset();
    updateUndoButtons();
    pdfViewer.setDocument(doc);
    linkService.setDocument(doc, null);
    showState('viewer');
    applySidebar();
    renderList();
    renderOutline(doc);
    docText.build(doc, title).then(() => docText.renderNotes(store.list, store.notes));
    notesPane.reset();
    if (state.settings.notesOpen && !notesPane.isOpen) notesPane.setOpen(true);
  } catch (err) {
    if (seq !== openSeq) return;
    console.error(err);
    state.loadingTask = null;
    let msg;
    if (err.fileAccess || err.code === 'FILE_ACCESS') {
      msg = '没有读取本地文件的权限。请打开 chrome://extensions，找到「PDF 注释器」→「详细信息」，开启「允许访问文件网址」；或者点击下方按钮手动选择这个文件。';
    } else if (err.name === 'PasswordException' || state.passwordCancelled) {
      msg = '已取消输入密码。';
    } else if (err.name === 'InvalidPDFException') {
      msg = '文件不是有效的 PDF，或者已经损坏。';
    } else if (err.name === 'ResponseException' || err.name === 'UnexpectedResponseException' || err.code === 'HTTP') {
      msg = `服务器返回了错误（${err.status || '网络错误'}）。这个文件可能需要登录，或者链接已失效。`;
    } else if (err.code === 'NOT_PDF') {
      msg = '这个地址返回的不是 PDF 文件。可能需要先在网站上登录，或者链接已失效。';
    } else if (!platform.inExtension && !platform.connected && err instanceof TypeError) {
      msg = '没有连接到 PDF 注释器扩展，网页版无法下载这个 PDF。请确认扩展已安装并启用，或者手动选择文件。';
    } else {
      msg = err.message || String(err);
    }
    els.errorText.textContent = msg;
    els.errorOriginal.hidden = !isWebSource();
    els.errorExt.hidden = platform.inExtension || !platform.connected || !url;
    showState('error');
  }
}

eventBus.on('pagesinit', () => {
  pdfViewer.currentScaleValue = state.settings.zoom || 'auto';
  els.pageCount.textContent = `/ ${pdfViewer.pagesCount}`;
  els.pageInput.value = pdfViewer.currentPageNumber;
  const hash = location.hash.slice(1);
  const last = state.restorePage;
  if (hash) linkService.setHash(hash);
  else if (last > 1 && last <= pdfViewer.pagesCount) pdfViewer.currentPageNumber = last;
  els.container.focus({ preventScroll: true });
});

eventBus.on('pagesloaded', () => {
  $('btnNext').disabled = pdfViewer.currentPageNumber >= pdfViewer.pagesCount;
});

// ---------------------------------------------------------------- 快捷键

document.addEventListener('keydown', (e) => {
  const key = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  const inField = !!e.target.closest('input, textarea, select, [contenteditable="true"]');

  if (mod && !e.altKey) {
    if (key === 'f') { e.preventDefault(); els.findInput.focus(); els.findInput.select(); return; }
    if (key === 's') { e.preventDefault(); saveToFile({ saveAs: e.shiftKey }); return; }
    if (key === 'o') { e.preventDefault(); pickAndOpen(); return; }
    if (key === 'p' && state.pdfDoc) { e.preventDefault(); printAnnotated(); return; }
    if (key === '=' || key === '+') { e.preventDefault(); pdfViewer.increaseScale(); return; }
    if (key === '-') { e.preventDefault(); pdfViewer.decreaseScale(); return; }
    if (key === '0') { e.preventDefault(); pdfViewer.currentScaleValue = 'auto'; return; }
  }

  if (inField) {
    if (e.key === 'Escape' && e.target.tagName === 'TEXTAREA') {
      closePopover();
      els.container.focus({ preventScroll: true });
    }
    return;
  }

  if (mod && key === 'z') { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
  if (mod && key === 'y') { e.preventDefault(); doRedo(); return; }
  if (mod || e.altKey) return;

  if (e.key === 'Escape') {
    if (state.popover) closePopover();
    else if (!els.selbar.hidden) hideSelbar();
    else if (!els.exportMenu.hidden) els.exportMenu.hidden = true;
    else setTool('select');
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.popover) {
    e.preventDefault();
    deleteAnnotation(state.popover.id);
    return;
  }
  const t = TOOL_KEYS[key];
  if (t && state.pdfDoc) {
    e.preventDefault();
    setTool(t);
  }
});

// 离开页面前把没保存完的写进去
window.addEventListener('pagehide', () => {
  notesPane.saveNow();
  store.flush();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    notesPane.saveNow();
    store.flush();
  }
});

// ---------------------------------------------------------------- 提示

let toastTimer;
function toast(msg, { type = 'info', duration = 2600 } = {}) {
  els.toast.textContent = msg;
  els.toast.classList.toggle('error', type === 'error');
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  if (duration) toastTimer = setTimeout(() => (els.toast.hidden = true), duration);
}

// ---------------------------------------------------------------- 启动

function getFileParam() {
  const m = location.search.match(/[?&]file=([^#]*)/);
  if (!m || !m[1]) return null;
  let v = m[1];
  if (/^(https?|file)%3A/i.test(v)) {
    try {
      v = decodeURIComponent(v);
    } catch {}
  }
  return v;
}

(async function init() {
  applyIcons();
  document.body.classList.toggle('web-mode', !platform.inExtension);
  await platform.init();
  if (!platform.inExtension && !platform.connected) {
    toast('没有连接到 PDF 注释器扩展：注释只会保存在这个网页里，网上的 PDF 也可能打不开。请确认扩展已安装并启用。', {
      type: 'error',
      duration: 9000,
    });
  }
  await loadSettings();
  if (state.settings.notesWidth) $('notesPane').style.width = state.settings.notesWidth + 'px';
  setTool('select');
  renderToolColors();
  updateUndoButtons();
  applySidebar();
  const file = getFileParam();
  if (file) {
    await openPdf({ url: file });
  } else {
    showState('empty');
  }
})();

// 方便调试
globalThis.__pdfAnnotator = { pdfViewer, store, overlay, state, eventBus, setTool, platform };
