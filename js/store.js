// 注释数据：增删改、撤销/重做、自动保存
//
// 每份 PDF 用 PDF.js 计算的文件指纹（fingerprint）作为键保存，
// 所以同一份文件不管从哪个网址或本地路径打开，注释都能找回来。
//
// 注释对象（坐标均为 PDF 用户空间，单位 pt，y 轴向上）：
//   { id, type: 'highlight'|'underline'|'ink'|'rect'|'note', page (从 0 开始), color,
//     rects:[[x1,y1,x2,y2]...], text           // highlight / underline
//     paths:[[[x,y]...]...], width             // ink
//     rect:[x1,y1,x2,y2], width                // rect
//     pos:[x, yTop]                            // note（图标左上角）
//     comment, created, modified }

import { storage } from './util.js';

const MAX_HISTORY = 200;

export class AnnotationStore extends EventTarget {
  constructor() {
    super();
    this.list = [];
    this.past = [];
    this.future = [];
    this.key = null;
    this.meta = {};
    this._saveTimer = null;
    this._dirty = false;
  }

  /**
   * @param sourceKey 网址（不含查询参数）。如果这份文件是第一次打开，但同一网址以前存过注释
   *                  （网站每次下载都会改动文件，导致指纹变化），就把以前的注释接过来。
   */
  async open(fingerprint, meta = {}, sourceKey = null) {
    await this.flush();
    this.key = 'doc:' + fingerprint;
    this.migratedCount = 0;
    let rec = await storage.get(this.key);
    if (sourceKey) {
      const srcKey = 'src:' + sourceKey;
      const prevFp = await storage.get(srcKey);
      if (!rec && prevFp && prevFp !== fingerprint) {
        const prev = await storage.get('doc:' + prevFp);
        if (prev && Array.isArray(prev.annotations) && prev.annotations.length) {
          rec = { annotations: prev.annotations, meta: prev.meta };
          this.migratedCount = prev.annotations.length;
        }
      }
      if (prevFp !== fingerprint) storage.set(srcKey, fingerprint);
    }
    this.list = Array.isArray(rec?.annotations) ? rec.annotations : [];
    this.meta = { ...(rec?.meta || {}), ...meta };
    this.past = [];
    this.future = [];
    this._emit(null, false);
    return rec;
  }

  get(id) {
    return this.list.find((a) => a.id === id) || null;
  }

  onPage(page) {
    return this.list.filter((a) => a.page === page);
  }

  /** 在修改前调用，记录一个撤销点 */
  checkpoint() {
    this.past.push(JSON.stringify(this.list));
    if (this.past.length > MAX_HISTORY) this.past.shift();
    this.future = [];
  }

  /** 撤回到上一个撤销点，且不进入“重做”栈（用于放弃一个空便签） */
  rollback() {
    if (!this.past.length) return;
    this.list = JSON.parse(this.past.pop());
    this._emit(null);
  }

  add(a, { checkpoint = true } = {}) {
    if (checkpoint) this.checkpoint();
    const now = Date.now();
    a.created ??= now;
    a.modified = now;
    a.comment ??= '';
    this.list.push(a);
    this._emit([a.page]);
    return a;
  }

  update(id, patch, { checkpoint = true } = {}) {
    const a = this.get(id);
    if (!a) return null;
    if (checkpoint) this.checkpoint();
    Object.assign(a, patch, { modified: Date.now() });
    this._emit([a.page]);
    return a;
  }

  remove(id, { checkpoint = true } = {}) {
    const i = this.list.findIndex((a) => a.id === id);
    if (i < 0) return null;
    if (checkpoint) this.checkpoint();
    const [a] = this.list.splice(i, 1);
    this._emit([a.page]);
    return a;
  }

  /** 直接替换全部注释（打开文件时用，不产生撤销点） */
  load(list) {
    this.list = list;
    this.past = [];
    this.future = [];
    this._emit(null);
  }

  replaceAll(list) {
    this.checkpoint();
    this.list = list;
    this._emit(null);
  }

  get canUndo() {
    return this.past.length > 0;
  }
  get canRedo() {
    return this.future.length > 0;
  }

  undo() {
    if (!this.past.length) return false;
    this.future.push(JSON.stringify(this.list));
    this.list = JSON.parse(this.past.pop());
    this._emit(null);
    return true;
  }

  redo() {
    if (!this.future.length) return false;
    this.past.push(JSON.stringify(this.list));
    this.list = JSON.parse(this.future.pop());
    this._emit(null);
    return true;
  }

  /** 保存阅读位置等元数据（不算一次“编辑”） */
  setMeta(patch) {
    Object.assign(this.meta, patch);
    this._scheduleSave(1500);
  }

  _emit(pages, save = true) {
    this.dispatchEvent(new CustomEvent('change', { detail: { pages } }));
    if (save) {
      this.meta.annUpdated = Date.now();
      this._dirty = true;
      this.dispatchEvent(new CustomEvent('status', { detail: 'saving' }));
      this._scheduleSave(400);
    }
  }

  _scheduleSave(delay) {
    if (!this.key) return;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.flush(), delay);
  }

  async flush() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    if (!this.key) return;
    try {
      await storage.set(this.key, {
        annotations: this.list,
        meta: { ...this.meta, updated: Date.now() },
      });
      if (this._dirty) {
        this._dirty = false;
        this.dispatchEvent(new CustomEvent('status', { detail: 'saved' }));
      }
    } catch (e) {
      console.error('[PDF 注释器] 保存失败', e);
      this.dispatchEvent(new CustomEvent('status', { detail: 'error' }));
    }
  }
}
