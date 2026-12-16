// 笔记栏：像 Zotero 一样，每份 PDF 可以写多条自由笔记。
// 支持粗体、斜体、标题、列表、引用；可以把注释拖进来，或在注释/选中文字上点「加入笔记」，
// 会插入带页码的引用，点页码能跳回 PDF 对应位置。

import { escapeHtml, cleanText, TYPE_LABELS } from './util.js';

// ---------------------------------------------------------------- HTML 清洗
// 笔记内容可能来自导入的备份或别人保存的 PDF，显示前一律清洗，只保留排版用的标签。

const ALLOWED_TAGS = new Set([
  'P', 'DIV', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'H1', 'H2', 'H3',
  'UL', 'OL', 'LI', 'BLOCKQUOTE', 'CODE', 'PRE', 'SPAN', 'HR',
]);
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE', 'SVG', 'MATH', 'LINK', 'META', 'FORM', 'INPUT', 'TEXTAREA', 'BUTTON', 'SELECT', 'IMG', 'VIDEO', 'AUDIO', 'CANVAS']);

function cleanNode(node) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (child.nodeType !== Node.ELEMENT_NODE) {
      child.remove();
      continue;
    }
    const tag = child.tagName.toUpperCase();
    if (DROP_TAGS.has(tag)) {
      child.remove();
      continue;
    }
    cleanNode(child);
    if (!ALLOWED_TAGS.has(tag)) {
      child.replaceWith(...child.childNodes);
      continue;
    }
    const isCite = tag === 'SPAN' && child.classList.contains('note-cite');
    for (const attr of [...child.attributes]) {
      const n = attr.name.toLowerCase();
      const keep =
        (isCite && n === 'class') ||
        (isCite && n === 'contenteditable') ||
        ((isCite || tag === 'BLOCKQUOTE') && n === 'data-page' && /^\d{1,5}$/.test(attr.value)) ||
        ((isCite || tag === 'BLOCKQUOTE') && n === 'data-ann' && /^[a-z0-9]{1,40}$/i.test(attr.value));
      if (!keep) child.removeAttribute(attr.name);
    }
    if (isCite) {
      child.className = 'note-cite';
      child.setAttribute('contenteditable', 'false');
    } else if (tag === 'SPAN' && !child.attributes.length) {
      child.replaceWith(...child.childNodes);
    }
  }
}

// <template> 里的内容是“惰性”的：不会加载图片、不会触发任何事件处理代码
function inertFragment(html) {
  const t = document.createElement('template');
  t.innerHTML = html || '';
  return t.content;
}

export function sanitizeNoteHtml(html) {
  const frag = inertFragment(html);
  cleanNode(frag);
  const box = document.createElement('div');
  box.append(frag);
  return box.innerHTML;
}

// ---------------------------------------------------------------- 转换

const parse = (html) => {
  const box = document.createElement('div');
  box.append(inertFragment(sanitizeNoteHtml(html)));
  return box;
};

/** 笔记 HTML → Markdown（导出、发给 AI 都用它） */
export function noteToMarkdown(html) {
  const inline = (node) => {
    let out = '';
    for (const c of node.childNodes) {
      if (c.nodeType === Node.TEXT_NODE) {
        out += c.textContent.replace(/\s+/g, ' ');
        continue;
      }
      if (c.nodeType !== Node.ELEMENT_NODE) continue;
      const t = c.tagName;
      const inner = inline(c);
      if (t === 'BR') out += '  \n';
      else if (t === 'B' || t === 'STRONG') out += inner.trim() ? `**${inner.trim()}**` : '';
      else if (t === 'I' || t === 'EM') out += inner.trim() ? `*${inner.trim()}*` : '';
      else if (t === 'S' || t === 'STRIKE') out += inner.trim() ? `~~${inner.trim()}~~` : '';
      else if (t === 'CODE') out += '`' + c.textContent + '`';
      else if (t === 'SPAN' && c.classList.contains('note-cite')) out += `（${c.textContent.trim()}）`;
      else if (isBlock(t)) out += '\n' + block(c, '') + '\n';
      else out += inner;
    }
    return out;
  };
  const isBlock = (t) => ['P', 'DIV', 'H1', 'H2', 'H3', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'HR'].includes(t);
  const block = (node, indent) => {
    const t = node.tagName;
    if (t === 'H1') return `# ${inline(node).trim()}`;
    if (t === 'H2') return `## ${inline(node).trim()}`;
    if (t === 'H3') return `### ${inline(node).trim()}`;
    if (t === 'HR') return '---';
    if (t === 'PRE') return '```\n' + node.textContent.replace(/\n$/, '') + '\n```';
    if (t === 'BLOCKQUOTE') {
      const body = children(node, '').trim();
      return body.split('\n').map((l) => '> ' + l).join('\n');
    }
    if (t === 'UL' || t === 'OL') {
      let i = 0;
      return [...node.children]
        .filter((li) => li.tagName === 'LI')
        .map((li) => {
          i++;
          const bullet = t === 'OL' ? `${i}. ` : '- ';
          const text = children(li, indent + '   ').trim().replace(/\n/g, '\n' + indent + '   ');
          return indent + bullet + text;
        })
        .join('\n');
    }
    return children(node, indent).trim();
  };
  const children = (node, indent) => {
    const parts = [];
    let buf = '';
    for (const c of node.childNodes) {
      if (c.nodeType === Node.ELEMENT_NODE && isBlock(c.tagName)) {
        if (buf.trim()) parts.push(buf.trim());
        buf = '';
        parts.push(block(c, indent));
      } else {
        const wrap = document.createElement('span');
        wrap.append(c.cloneNode(true));
        buf += inline(wrap);
      }
    }
    if (buf.trim()) parts.push(buf.trim());
    return parts.filter(Boolean).join('\n\n');
  };
  return children(parse(html), '').replace(/\n{3,}/g, '\n\n').trim();
}

export function noteTitle(html) {
  const first = noteToMarkdown(html)
    .split('\n')
    .map((l) =>
      l
        .replace(/^\s*(#+|>|[-*]|\d+\.)\s*/, '')
        .replace(/\*\*|~~|`/g, '')
        .replace(/（第 \d+ 页）/g, '')
        .trim()
    )
    .find(Boolean);
  return (first || '').slice(0, 60) || '无标题笔记';
}

export function notePreview(html) {
  return parse(html).textContent.replace(/\s+/g, ' ').trim().slice(0, 160);
}

const cite = (page, annId) =>
  `<span class="note-cite" contenteditable="false" data-page="${page}"${annId ? ` data-ann="${escapeHtml(annId)}"` : ''}>第 ${page} 页</span>`;

/** 一条注释 → 插入笔记的 HTML */
export function annotationToNoteHtml(a) {
  const page = a.page + 1;
  let html;
  if (a.text) {
    html = `<blockquote data-page="${page}" data-ann="${escapeHtml(a.id)}">“${escapeHtml(a.text)}” ${cite(page, a.id)}</blockquote>`;
  } else {
    html = `<p>${escapeHtml(TYPE_LABELS[a.type] || '注释')} ${cite(page, a.id)}</p>`;
  }
  if (a.comment && a.comment.trim()) html += `<p>${escapeHtml(a.comment.trim()).replace(/\n/g, '<br>')}</p>`;
  return html + '<p><br></p>';
}

/** 选中的文字（不建注释）→ 插入笔记的 HTML */
export function quoteToNoteHtml(text, page) {
  return `<blockquote data-page="${page}">“${escapeHtml(text)}” ${cite(page)}</blockquote><p><br></p>`;
}

/** 粘贴/拖入的纯文本：PDF 里折行的段落接回去，空行当作分段 */
function textToHtml(text) {
  const paras = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  return paras
    .map((p) => {
      const lines = p.split('\n');
      const avg = lines.reduce((s, l) => s + l.length, 0) / lines.length;
      const joined = lines.length > 1 && avg >= 40 ? cleanText(p) : null;
      return `<p>${joined != null ? escapeHtml(joined) : lines.map(escapeHtml).join('<br>')}</p>`;
    })
    .join('');
}

const fmtTime = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

// ---------------------------------------------------------------- 笔记栏

export class NotesPane {
  /**
   * @param onJump(annId, page) 点击笔记里的页码时调用
   * @param onVisibility(open)  笔记栏打开/关闭时调用（用于保存设置、调整布局）
   */
  constructor({ store, onJump, onVisibility, toast }) {
    this.store = store;
    this.onJump = onJump;
    this.onVisibility = onVisibility;
    this.toast = toast;
    this.currentId = null;
    this.lastRange = null;
    this.saveTimer = 0;
    const $ = (id) => document.getElementById(id);
    this.el = {
      pane: $('notesPane'),
      title: $('notesTitle'),
      back: $('notesBack'),
      add: $('notesNew'),
      close: $('notesClose'),
      list: $('notesList'),
      wrap: $('notesEditorWrap'),
      editor: $('notesEditor'),
      format: $('notesFormat'),
      saved: $('notesSaved'),
      resizer: $('notesResizer'),
    };
    this._bind();
    store.addEventListener('notes', () => this._onStoreNotes());
  }

  get isOpen() {
    return !this.el.pane.hidden;
  }

  setOpen(open) {
    if (!open) this._leaveNote();
    this.el.pane.hidden = !open;
    if (open) this.render();
    this.onVisibility(open);
  }

  toggle() {
    this.setOpen(!this.isOpen);
  }

  /** 立即保存正在编辑的笔记 */
  saveNow() {
    this._saveNow();
  }

  /** 关闭当前文件前调用：保存并离开当前笔记 */
  flush() {
    this._leaveNote();
  }

  /** 换了一份 PDF */
  reset() {
    this.currentId = null;
    this.lastRange = null;
    clearTimeout(this.saveTimer);
    if (this.isOpen) this.render();
  }

  render() {
    const note = this.currentId && this.store.notes.find((n) => n.id === this.currentId);
    if (!note) this.currentId = null;
    this.el.back.hidden = !note;
    this.el.wrap.hidden = !note;
    this.el.list.hidden = !!note;
    this.el.title.textContent = note ? noteTitle(note.html) : `笔记（${this.store.notes.length}）`;
    if (note) {
      if (this.el.editor.dataset.noteId !== note.id) {
        // 空笔记先放一个空段落，输入的文字就会落在 <p> 里
        this.el.editor.innerHTML = sanitizeNoteHtml(note.html) || '<p><br></p>';
        this.el.editor.dataset.noteId = note.id;
      }
      this.el.saved.textContent = '修改于 ' + fmtTime(note.modified);
      this._updateEmpty();
    } else {
      this.el.editor.dataset.noteId = '';
      this._renderList();
    }
  }

  _renderList() {
    const notes = [...this.store.notes].sort((a, b) => b.modified - a.modified);
    if (!notes.length) {
      this.el.list.innerHTML = `<div class="empty">还没有笔记。<br>点「新建」开始写，<br>或者把左侧注释列表里的注释拖到这里。</div>`;
      return;
    }
    this.el.list.innerHTML = notes
      .map(
        (n) => `<div class="note-card" data-id="${escapeHtml(n.id)}" tabindex="0">
          <div class="note-card-title">${escapeHtml(noteTitle(n.html))}</div>
          <div class="note-card-preview">${escapeHtml(notePreview(n.html))}</div>
          <div class="note-card-time">${fmtTime(n.modified)}</div>
        </div>`
      )
      .join('');
  }

  openNote(id) {
    this._leaveNote();
    this.currentId = id;
    if (!this.isOpen) this.setOpen(true);
    else this.render();
  }

  newNote(html = '') {
    this._leaveNote();
    const n = this.store.addNote(html);
    this.currentId = n.id;
    if (!this.isOpen) this.setOpen(true);
    else this.render();
    this._focusEnd();
    return n;
  }

  /** 在当前笔记的光标处插入内容；没有打开的笔记就打开最近一条（没有则新建） */
  insertHtml(html) {
    if (!this.isOpen) this.setOpen(true);
    if (!this.currentId) {
      const recent = [...this.store.notes].sort((a, b) => b.modified - a.modified)[0];
      if (recent) this.openNote(recent.id);
      else this.newNote('');
    }
    const ed = this.el.editor;
    ed.focus();
    const sel = window.getSelection();
    if (this.lastRange && ed.contains(this.lastRange.commonAncestorContainer)) {
      sel.removeAllRanges();
      sel.addRange(this.lastRange);
    } else {
      this._focusEnd();
    }
    document.execCommand('insertHTML', false, html);
    this._updateEmpty();
    this._saveSoon(0);
  }

  insertAnnotation(a) {
    this.insertHtml(annotationToNoteHtml(a));
    this.toast('已加入笔记');
  }

  insertQuote(text, page) {
    this.insertHtml(quoteToNoteHtml(text, page));
    this.toast('已加入笔记');
  }

  /** 离开当前笔记：保存；空笔记直接删掉 */
  _leaveNote() {
    if (!this.currentId) return;
    this._saveNow();
    const n = this.store.notes.find((x) => x.id === this.currentId);
    if (n && !parse(n.html).textContent.trim()) this.store.removeNote(n.id);
    this.currentId = null;
  }

  _updateEmpty() {
    const ed = this.el.editor;
    ed.classList.toggle('is-empty', !ed.textContent.trim() && !ed.querySelector('li, blockquote, hr, .note-cite'));
  }

  _focusEnd() {
    const ed = this.el.editor;
    ed.focus();
    const r = document.createRange();
    const last = ed.lastElementChild;
    // 光标放进最后一个空段落里（而不是段落后面），保证新输入的文字有段落包着
    if (last && last.tagName === 'P' && !last.textContent.trim()) r.setStart(last, 0);
    else {
      r.selectNodeContents(ed);
      r.collapse(false);
    }
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }

  _saveSoon(delay = 500) {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._saveNow(), delay);
  }

  _saveNow() {
    clearTimeout(this.saveTimer);
    if (!this.currentId || this.el.editor.dataset.noteId !== this.currentId) return;
    const html = sanitizeNoteHtml(this.el.editor.innerHTML);
    const n = this.store.notes.find((x) => x.id === this.currentId);
    if (!n || n.html === html) return;
    this._selfUpdate = true;
    this.store.updateNote(this.currentId, html);
    this._selfUpdate = false;
    this.el.title.textContent = noteTitle(html);
    this.el.saved.textContent = '已保存 ' + fmtTime(Date.now());
  }

  _onStoreNotes() {
    if (this._selfUpdate || !this.isOpen) return;
    // 外部改动（撤销、导入、换文件）：编辑器没在输入时才刷新
    if (this.currentId && document.activeElement === this.el.editor) return;
    this.el.editor.dataset.noteId = '';
    this.render();
  }

  _format(cmd) {
    const ed = this.el.editor;
    if (document.activeElement !== ed) {
      ed.focus();
      if (this.lastRange) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(this.lastRange);
      }
    }
    if (cmd === 'h2' || cmd === 'blockquote') {
      const cur = (document.queryCommandValue('formatBlock') || '').toLowerCase();
      document.execCommand('formatBlock', false, cur === cmd ? 'p' : cmd);
    } else {
      document.execCommand(cmd, false, null);
    }
    this._saveSoon(0);
  }

  _bind() {
    const { el } = this;
    el.add.addEventListener('click', () => this.newNote(''));
    el.back.addEventListener('click', () => {
      this._leaveNote();
      this.render();
    });
    el.close.addEventListener('click', () => this.setOpen(false));
    el.list.addEventListener('click', (e) => {
      const card = e.target.closest('.note-card');
      if (card) this.openNote(card.dataset.id);
    });
    el.list.addEventListener('keydown', (e) => {
      const card = e.target.closest('.note-card');
      if (card && e.key === 'Enter') this.openNote(card.dataset.id);
    });

    el.format.addEventListener('mousedown', (e) => e.preventDefault()); // 不让按钮抢走编辑器的选区
    el.format.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.cmd) this._format(b.dataset.cmd);
      else if (b.dataset.act === 'delete') {
        const n = this.store.notes.find((x) => x.id === this.currentId);
        if (!n) return;
        const empty = !parse(n.html).textContent.trim();
        if (!empty && !confirm(`删除笔记「${noteTitle(n.html)}」？删除后不能恢复。`)) return;
        clearTimeout(this.saveTimer);
        this.store.removeNote(n.id);
        this.currentId = null;
        this.render();
      }
    });

    const ed = el.editor;
    try {
      document.execCommand('defaultParagraphSeparator', false, 'p');
    } catch {}
    ed.addEventListener('input', () => {
      this._updateEmpty();
      this._saveSoon();
    });
    ed.addEventListener('blur', () => this._saveNow());
    document.addEventListener('selectionchange', () => {
      const sel = window.getSelection();
      if (sel.rangeCount && ed.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        this.lastRange = sel.getRangeAt(0).cloneRange();
      }
    });
    ed.addEventListener('click', (e) => {
      const c = e.target.closest('.note-cite');
      if (c) this.onJump(c.dataset.ann || null, Number(c.dataset.page));
    });
    ed.addEventListener('paste', (e) => {
      e.preventDefault();
      const text = e.clipboardData.getData('text/plain');
      if (text) document.execCommand('insertHTML', false, textToHtml(text));
    });
    ed.addEventListener('dragover', (e) => {
      const types = [...e.dataTransfer.types];
      if (types.includes('application/x-pdfa-ann') || types.includes('text/plain')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    });
    ed.addEventListener('drop', (e) => {
      const annId = e.dataTransfer.getData('application/x-pdfa-ann');
      const text = e.dataTransfer.getData('text/plain');
      if (!annId && !text) return;
      e.preventDefault();
      const r = document.caretRangeFromPoint && document.caretRangeFromPoint(e.clientX, e.clientY);
      ed.focus();
      if (r && ed.contains(r.startContainer)) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      } else this._focusEnd();
      const a = annId && this.store.get(annId);
      document.execCommand('insertHTML', false, a ? annotationToNoteHtml(a) : textToHtml(text));
      this._saveSoon(0);
    });

    // 拖动左边缘调整宽度
    el.resizer.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.resizer.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startW = el.pane.getBoundingClientRect().width;
      const move = (ev) => {
        const w = Math.max(260, Math.min(720, startW + (startX - ev.clientX)));
        el.pane.style.width = w + 'px';
      };
      const up = () => {
        el.resizer.removeEventListener('pointermove', move);
        el.resizer.removeEventListener('pointerup', up);
        this.onVisibility(true, el.pane.getBoundingClientRect().width);
      };
      el.resizer.addEventListener('pointermove', move);
      el.resizer.addEventListener('pointerup', up);
    });
  }
}

