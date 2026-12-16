// 在 PDF.js 每一页上叠加两层 SVG 来显示和绘制注释：
//   .ann-hl   —— 高亮（正片叠底，文字仍然清晰）
//   .ann-top  —— 下划线、笔迹、矩形框、便签，以及绘制时的预览
//
// SVG 内部直接使用 PDF 坐标（viewBox + 页面变换矩阵），缩放时由浏览器自动拉伸，
// 不需要重新计算坐标。

import { bbox, normRect, round2, uid, cleanText, HIGHLIGHT_OPACITY, NOTE_SIZE } from './util.js';
import { underlineGeom, svgPathFromPoints, mergeLineRects, luminance } from './geometry.js';

const NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(NS, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}

const INK_MERGE_MS = 1500;

export class Overlay extends EventTarget {
  constructor({ pdfViewer, eventBus, store, container, viewerEl, getToolState }) {
    super();
    this.pdfViewer = pdfViewer;
    this.store = store;
    this.container = container;
    this.viewerEl = viewerEl;
    this.getToolState = getToolState;
    this.layers = new Map();
    this.selectedId = null;
    this.flashId = null;
    this.drag = null;
    this.lastInk = null;

    eventBus.on('pagerender', (e) => this.attach(e.pageNumber - 1));
    eventBus.on('pagerendered', (e) => this.attach(e.pageNumber - 1));
    store.addEventListener('change', (e) => this.render(e.detail.pages));

    container.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    container.addEventListener('pointermove', (e) => this.onPointerMove(e));
    container.addEventListener('pointerup', (e) => this.onPointerUp(e, false));
    container.addEventListener('pointercancel', (e) => this.onPointerUp(e, true));
  }

  reset() {
    for (const L of this.layers.values()) {
      L.svgHl.remove();
      L.svgTop.remove();
    }
    this.layers.clear();
    this.selectedId = null;
    this.drag = null;
    this.lastInk = null;
  }

  // ---------- 图层 ----------

  attach(pageIndex) {
    const pv = this.pdfViewer.getPageView(pageIndex);
    if (!pv || !pv.pdfPage || !pv.div) return;
    let L = this.layers.get(pageIndex);
    if (!L) {
      L = this._createLayer(pageIndex);
      this.layers.set(pageIndex, L);
    }
    const vp = pv.viewport.clone({ scale: 1 });
    const key = `${vp.width}|${vp.height}|${vp.rotation}`;
    if (L.key !== key) {
      L.key = key;
      const viewBox = `0 0 ${vp.width} ${vp.height}`;
      const matrix = `matrix(${vp.transform.join(' ')})`;
      L.svgHl.setAttribute('viewBox', viewBox);
      L.svgTop.setAttribute('viewBox', viewBox);
      L.gHl.setAttribute('transform', matrix);
      L.gTop.setAttribute('transform', matrix);
    }
    // PDF.js 在缩放/回收页面时会清空页面 div 的子元素，这里重新挂回去（内容保留）
    if (L.svgHl.parentNode !== pv.div) pv.div.append(L.svgHl);
    if (L.svgTop.parentNode !== pv.div) pv.div.append(L.svgTop);
    if (!L.rendered) this.renderPage(pageIndex);
  }

  _createLayer(pageIndex) {
    const make = (cls) => {
      const svg = svgEl('svg', { class: `ann-layer ${cls}`, preserveAspectRatio: 'none' });
      svg.dataset.page = String(pageIndex);
      const g = svgEl('g');
      svg.append(g);
      return [svg, g];
    };
    const [svgHl, gHl] = make('ann-hl');
    const [svgTop, gTop] = make('ann-top');
    return { pageIndex, svgHl, gHl, svgTop, gTop, key: null, rendered: false };
  }

  render(pages) {
    const targets = pages || [...this.layers.keys()];
    for (const p of targets) if (this.layers.has(p)) this.renderPage(p);
  }

  renderPage(pageIndex) {
    const L = this.layers.get(pageIndex);
    if (!L) return;
    L.rendered = true;
    const keepPreview = this.drag && this.drag.L === L ? this.drag.el : null;
    L.gHl.replaceChildren();
    L.gTop.replaceChildren();
    for (const a of this.store.onPage(pageIndex)) this._draw(L, a);
    const sel = this.selectedId && this.store.get(this.selectedId);
    if (sel && sel.page === pageIndex) this._drawSelection(L, sel);
    if (keepPreview) L.gTop.append(keepPreview);
  }

  _draw(L, a) {
    const g = svgEl('g', { class: `ann-item ann-${a.type}`, 'data-id': a.id });
    if (a.comment) {
      const t = svgEl('title');
      t.textContent = a.comment;
      g.append(t);
    }
    switch (a.type) {
      case 'highlight': {
        // 所有行合成一条路径（同向绕行 = 取并集），相邻行重叠处不会叠深
        const d = a.rects.map(([x1, y1, x2, y2]) => `M${x1} ${y1}H${x2}V${y2}H${x1}Z`).join('');
        g.append(svgEl('path', { d, fill: a.color, 'fill-opacity': HIGHLIGHT_OPACITY, 'fill-rule': 'nonzero' }));
        L.gHl.append(g);
        return;
      }
      case 'underline': {
        for (const r of a.rects) {
          const [x1, y1, x2, y2] = r;
          const [uy, t] = underlineGeom(r);
          g.append(svgEl('rect', { class: 'ann-hit-area', x: x1, y: y1 - 1, width: x2 - x1, height: (y2 - y1) * 0.35 + 1 }));
          g.append(svgEl('rect', { x: x1, y: uy, width: x2 - x1, height: t, fill: a.color }));
        }
        break;
      }
      case 'ink': {
        const d = a.paths.map(svgPathFromPoints).join('');
        g.append(svgEl('path', { class: 'ann-hit', d, 'stroke-width': Math.max(a.width, 7), 'stroke-linecap': 'round' }));
        g.append(svgEl('path', {
          d, fill: 'none', stroke: a.color, 'stroke-width': a.width,
          'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }));
        break;
      }
      case 'rect': {
        const [x1, y1, x2, y2] = a.rect;
        const geo = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
        g.append(svgEl('rect', { ...geo, class: 'ann-hit', 'stroke-width': Math.max(a.width, 7) }));
        g.append(svgEl('rect', { ...geo, fill: 'none', stroke: a.color, 'stroke-width': a.width }));
        break;
      }
      case 'note': {
        const [x, y] = a.pos;
        const s = NOTE_SIZE;
        const lineColor = luminance(a.color) < 0.45 ? '#ffffff' : 'rgba(0,0,0,0.55)';
        const n = svgEl('g', { transform: `translate(${x} ${y}) scale(1 -1)` });
        n.append(svgEl('rect', {
          x: 0.5, y: 0.5, width: s - 1, height: s - 1, rx: 2.5,
          fill: a.color, stroke: 'rgba(0,0,0,0.35)', 'stroke-width': 0.8,
        }));
        n.append(svgEl('path', {
          d: `M4.5 6.5H${s - 4.5}M4.5 9.5H${s - 4.5}M4.5 12.5H${s - 7.5}`,
          stroke: lineColor, 'stroke-width': 1.3, 'stroke-linecap': 'round', fill: 'none',
        }));
        g.append(n);
        break;
      }
    }
    L.gTop.append(g);
  }

  _drawSelection(L, a) {
    const [x1, y1, x2, y2] = bbox(a);
    const pad = 2.5;
    const cls = 'ann-sel-box' + (this.flashId === a.id ? ' flash' : '');
    L.gTop.append(svgEl('rect', {
      class: cls, x: x1 - pad, y: y1 - pad, width: x2 - x1 + pad * 2, height: y2 - y1 + pad * 2, rx: 2,
    }));
  }

  // ---------- 选中 / 定位 ----------

  select(id, { flash = false } = {}) {
    const prev = this.selectedId && this.store.get(this.selectedId);
    this.selectedId = id;
    this.flashId = flash ? id : null;
    const cur = id && this.store.get(id);
    const pages = new Set();
    if (prev) pages.add(prev.page);
    if (cur) pages.add(cur.page);
    this.render([...pages]);
  }

  /** 注释在屏幕上的位置（client 坐标）。页面还没渲染也能算。 */
  clientRect(a) {
    const pv = this.pdfViewer.getPageView(a.page);
    if (!pv || !pv.div) return null;
    const [x1, y1, x2, y2] = bbox(a);
    const vp = pv.viewport;
    const [ax, ay] = vp.convertToViewportPoint(x1, y1);
    const [bx, by] = vp.convertToViewportPoint(x2, y2);
    const r = pv.div.getBoundingClientRect();
    const ox = r.left + pv.div.clientLeft;
    const oy = r.top + pv.div.clientTop;
    return {
      left: ox + Math.min(ax, bx), top: oy + Math.min(ay, by),
      right: ox + Math.max(ax, bx), bottom: oy + Math.max(ay, by),
    };
  }

  jumpTo(a) {
    const [x1, , , y2] = bbox(a);
    this.pdfViewer.scrollPageIntoView({
      pageNumber: a.page + 1,
      destArray: [null, { name: 'XYZ' }, Math.max(0, x1 - 40), y2 + 48, null],
    });
  }

  // ---------- 指针交互 ----------

  _layerFromEvent(e) {
    const svg = e.target.closest && e.target.closest('svg.ann-top');
    return svg ? this.layers.get(+svg.dataset.page) : null;
  }

  _toPdf(L, clientX, clientY) {
    const m = L.gTop.getScreenCTM();
    if (!m) return null;
    const pt = L.svgTop.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const p = pt.matrixTransform(m.inverse());
    return [round2(p.x), round2(p.y)];
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  onPointerDown(e) {
    if (e.button !== 0) return;
    const { tool, color, width } = this.getToolState();
    const item = e.target.closest && e.target.closest('.ann-item');

    if (tool === 'select') {
      if (item) {
        e.preventDefault();
        this._emit('activate', { id: item.dataset.id });
      } else if (this.selectedId) {
        this._emit('deactivate', {});
      }
      return;
    }

    if (tool === 'eraser') {
      e.preventDefault();
      this.drag = { type: 'erase', first: true };
      this._eraseAt(e.clientX, e.clientY);
      return;
    }

    const L = this._layerFromEvent(e);
    if (!L) return;

    if (tool === 'note') {
      e.preventDefault();
      if (item && this.store.get(item.dataset.id)?.type === 'note') {
        this._emit('activate', { id: item.dataset.id });
        return;
      }
      const p = this._toPdf(L, e.clientX, e.clientY);
      const a = this.store.add({
        id: uid(), type: 'note', page: L.pageIndex, color,
        pos: [round2(p[0] - NOTE_SIZE / 2), round2(p[1] + NOTE_SIZE / 2)],
      });
      this._emit('created', { id: a.id, type: 'note' });
      return;
    }

    if (tool === 'ink' || tool === 'rect' || tool === 'capture') {
      e.preventDefault();
      const p = this._toPdf(L, e.clientX, e.clientY);
      if (!p) return;
      try { L.svgTop.setPointerCapture(e.pointerId); } catch {}
      if (tool === 'ink') {
        const el = svgEl('path', {
          class: 'ann-preview', fill: 'none', stroke: color, 'stroke-width': width,
          'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        });
        L.gTop.append(el);
        this.drag = { type: 'ink', L, el, color, width, points: [p], startTime: performance.now() };
      } else if (tool === 'rect') {
        const el = svgEl('rect', { class: 'ann-preview', fill: 'none', stroke: color, 'stroke-width': width });
        L.gTop.append(el);
        this.drag = { type: 'rect', L, el, color, width, start: p, end: p };
      } else {
        const el = svgEl('rect', { class: 'ann-preview ann-capture-box' });
        L.gTop.append(el);
        this.drag = { type: 'capture', L, el, start: p, end: p };
      }
    }
  }

  onPointerMove(e) {
    const d = this.drag;
    if (!d) return;
    if (d.type === 'erase') {
      this._eraseAt(e.clientX, e.clientY);
      return;
    }
    if (d.type === 'ink') {
      const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ev of events.length ? events : [e]) {
        const p = this._toPdf(d.L, ev.clientX, ev.clientY);
        if (!p) continue;
        const last = d.points[d.points.length - 1];
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 0.35) d.points.push(p);
      }
      d.el.setAttribute('d', svgPathFromPoints(d.points));
    } else if (d.type === 'rect' || d.type === 'capture') {
      const p = this._toPdf(d.L, e.clientX, e.clientY);
      if (!p) return;
      d.end = p;
      const [x1, y1, x2, y2] = normRect(d.start[0], d.start[1], p[0], p[1]);
      d.el.setAttribute('x', x1);
      d.el.setAttribute('y', y1);
      d.el.setAttribute('width', x2 - x1);
      d.el.setAttribute('height', y2 - y1);
    }
  }

  onPointerUp(e, cancelled) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (d.type === 'erase') return;
    d.el.remove();
    if (cancelled) return;

    if (d.type === 'ink') {
      const page = d.L.pageIndex;
      const prev = this.lastInk && this.store.get(this.lastInk.id);
      // 连续书写的笔画（间隔小于 1.5 秒、同色同粗细）合并成一条注释，写字时不会变成一堆碎片
      if (prev && prev.page === page && prev.color === d.color && prev.width === d.width &&
          d.startTime - this.lastInk.time < INK_MERGE_MS) {
        this.store.update(prev.id, { paths: [...prev.paths, d.points] });
      } else {
        const a = this.store.add({ id: uid(), type: 'ink', page, color: d.color, width: d.width, paths: [d.points] });
        this.lastInk = { id: a.id };
      }
      this.lastInk.time = performance.now();
    } else if (d.type === 'capture') {
      const r = normRect(d.start[0], d.start[1], d.end[0], d.end[1]);
      if (r[2] - r[0] < 4 || r[3] - r[1] < 4) return;
      this._emit('capture', { page: d.L.pageIndex, rect: r });
    } else if (d.type === 'rect') {
      const r = normRect(d.start[0], d.start[1], d.end[0], d.end[1]);
      if (r[2] - r[0] < 3 || r[3] - r[1] < 3) return;
      this.store.add({ id: uid(), type: 'rect', page: d.L.pageIndex, color: d.color, width: d.width, rect: r });
    }
  }

  _eraseAt(x, y) {
    for (const el of document.elementsFromPoint(x, y)) {
      const item = el.closest && el.closest('.ann-item');
      if (item && this.store.get(item.dataset.id)) {
        this.store.remove(item.dataset.id, { checkpoint: this.drag.first });
        this.drag.first = false;
        if (this.selectedId === item.dataset.id) this._emit('deactivate', {});
        return;
      }
    }
  }

  // ---------- 由选中文字生成高亮 / 下划线 ----------

  /** 当前选区是否在 PDF 页面里 */
  selectionInViewer() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!this.viewerEl.contains(range.commonAncestorContainer)) return null;
    if (!sel.toString().trim()) return null;
    return range;
  }

  createFromSelection(type, color) {
    const range = this.selectionInViewer();
    if (!range) return [];
    const sel = window.getSelection();

    const layers = [...this.layers.values()]
      .filter((L) => L.svgTop.isConnected)
      .map((L) => [L, L.svgTop.getBoundingClientRect()]);

    const byPage = new Map();
    for (const cr of range.getClientRects()) {
      if (cr.width < 0.5 || cr.height < 0.5) continue;
      const cx = cr.left + cr.width / 2;
      const cy = cr.top + cr.height / 2;
      const hit = layers.find(([, b]) => cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom);
      if (!hit) continue;
      const [L, b] = hit;
      if (cr.height > b.height * 0.2) continue; // 跳过整块的大矩形（文本层的占位元素）
      if (!byPage.has(L)) byPage.set(L, []);
      byPage.get(L).push({ l: cr.left, t: cr.top, r: cr.right, b: cr.bottom });
    }

    const entries = [...byPage].sort((a, b) => a[0].pageIndex - b[0].pageIndex);
    const created = [];
    for (const [L, rects] of entries) {
      const merged = mergeLineRects(rects).map((m) => {
        const p1 = this._toPdf(L, m.l, m.t);
        const p2 = this._toPdf(L, m.r, m.b);
        return normRect(p1[0], p1[1], p2[0], p2[1]);
      });
      if (!merged.length) continue;
      const text = entries.length > 1 ? this._pageText(range, L.pageIndex) : cleanText(sel.toString());
      created.push({ id: uid(), type, page: L.pageIndex, color, rects: merged, text });
    }
    sel.removeAllRanges();
    created.forEach((a, i) => this.store.add(a, { checkpoint: i === 0 }));
    return created;
  }

  /** 跨页选择时，取出某一页范围内被选中的文字 */
  _pageText(range, pageIndex) {
    const pv = this.pdfViewer.getPageView(pageIndex);
    const tl = pv && pv.div.querySelector('.textLayer');
    if (!tl || !range.intersectsNode(tl)) return '';
    const r = range.cloneRange();
    if (!tl.contains(r.startContainer)) r.setStart(tl, 0);
    if (!tl.contains(r.endContainer)) r.setEnd(tl, tl.childNodes.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    const text = cleanText(sel.toString());
    sel.removeAllRanges();
    sel.addRange(range);
    return text;
  }
}
