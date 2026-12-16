// 把整份 PDF 的文字（和你的注释）放进页面里。
// PDF.js 只渲染屏幕附近的几页，Gemini 等读取网页内容的助手平时只能看到这几页；
// 这里额外放一份完整的纯文本，让它们能读到全文。平时视觉上隐藏，侧栏「全文」页里可以直接看到。

import { pageTextForAI } from './snapshot.js';
import { sortAnnotations, TYPE_LABELS } from './util.js';
import { noteToMarkdown } from './notes.js';

const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};

export class DocText {
  constructor(root) {
    this.root = root;
    this.token = 0;
    this.pagesEl = null;
    this.notesEl = null;
  }

  clear() {
    this.token++;
    this.root.replaceChildren();
  }

  async build(doc, title) {
    const token = ++this.token;
    this.root.replaceChildren();
    this.root.append(el('h1', title));
    const status = el('p', `正在提取全文（共 ${doc.numPages} 页）…`, 'doc-text-status');
    this.notesEl = el('section', null, 'doc-notes');
    this.pagesEl = el('div');
    this.root.append(status, this.notesEl, this.pagesEl);
    for (let i = 1; i <= doc.numPages; i++) {
      let text = '';
      try {
        text = await pageTextForAI(await doc.getPage(i));
      } catch {}
      if (token !== this.token) return;
      const art = el('article');
      art.dataset.page = String(i);
      art.append(el('h2', `第 ${i} 页`), el('div', text || '（这一页没有可提取的文字）', 'page-text'));
      this.pagesEl.append(art);
      if (i % 5 === 0) await new Promise((r) => setTimeout(r, 0)); // 让出主线程
    }
    if (token === this.token) status.textContent = `全文共 ${doc.numPages} 页。`;
  }

  renderNotes(list, notes = []) {
    if (!this.notesEl) return;
    this.notesEl.replaceChildren();
    if (notes.length) {
      this.notesEl.append(el('h2', `我的笔记（${notes.length} 条）`));
      for (const n of [...notes].sort((a, b) => a.created - b.created)) {
        this.notesEl.append(el('div', noteToMarkdown(n.html), 'page-text'));
      }
    }
    if (!list.length) return;
    this.notesEl.append(el('h2', `我的注释（${list.length} 条）`));
    const ul = el('ul');
    for (const a of sortAnnotations(list)) {
      let line = `第 ${a.page + 1} 页 · ${TYPE_LABELS[a.type] || a.type}`;
      if (a.text) line += `：“${a.text}”`;
      if (a.comment) line += ` —— 批注：${a.comment}`;
      ul.append(el('li', line));
    }
    this.notesEl.append(ul);
  }
}
