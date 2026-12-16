// 导出：带注释的 PDF（标准 PDF 注释对象，Acrobat / 预览 / Chrome 都能看到和继续编辑）、
// Markdown 笔记、JSON 备份。

import { PDFDocument, PDFHexString, PDFString, PDFName, PDFDict, PDFRef } from '../lib/pdf-lib.esm.min.js';
import {
  bbox, hexToRgb01, sortAnnotations, colorEmoji, formatTime, TYPE_LABELS, COLORS,
  HIGHLIGHT_OPACITY, NOTE_SIZE,
} from './util.js';
import { underlineGeom, smoothSegments, luminance } from './geometry.js';
import { noteToMarkdown, sanitizeNoteHtml } from './notes.js';

export class EncryptedPdfError extends Error {}

// 本工具写入的每条注释都带一份 JSON 数据（自定义键），文档信息里也做个标记。
// 这样保存后的 PDF 再用本工具打开时，能把这些注释还原成可编辑的，而不是“烙”在页面上重复显示。
const DATA_KEY = 'PDFAnnotatorData';
const INFO_MARK = 'PDFAnnotator';
const INFO_SAVED = 'PDFAnnotatorSaved';
const INFO_NOTES = 'PDFAnnotatorNotes';

/** 只保留结构正确的笔记，并清洗 HTML */
export function cleanNotes(notes) {
  if (!Array.isArray(notes)) return [];
  return notes
    .filter((n) => n && typeof n.id === 'string' && /^[a-z0-9]{1,40}$/i.test(n.id) && typeof n.html === 'string')
    .map((n) => ({
      id: n.id,
      html: sanitizeNoteHtml(n.html),
      created: Number(n.created) || Date.now(),
      modified: Number(n.modified) || Date.now(),
    }));
}

const textOf = (obj) => (obj && typeof obj.decodeText === 'function' ? obj.decodeText() : null);

/** 判断 PDF.js 读到的文档信息里有没有本工具的标记 */
export function hasEmbeddedMark(info) {
  const c = info && info.Custom;
  if (!c) return false;
  return c instanceof Map ? c.has(INFO_MARK) : INFO_MARK in c;
}

/** 从 pdf-lib 文档里摘掉本工具以前写入的注释，返回它们的数据 */
function stripOwnAnnotations(doc) {
  const ctx = doc.context;
  const found = [];
  doc.getPages().forEach((page, pageIndex) => {
    const annots = page.node.Annots();
    if (!annots) return;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const raw = annots.get(i);
      const dict = raw instanceof PDFRef ? ctx.lookup(raw) : raw;
      if (!(dict instanceof PDFDict)) continue;
      const data = textOf(dict.lookup(PDFName.of(DATA_KEY)));
      if (data == null) continue;
      try {
        const a = JSON.parse(data);
        a.page = pageIndex;
        if (typeof a.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(a.color)) a.color = '#ffd400';
        // 批注文字以 PDF 里的 /Contents 为准（可能在 Acrobat 里改过）
        a.comment = textOf(dict.lookup(PDFName.of('Contents'))) || '';
        if (typeof a.id === 'string' && VALID_TYPES.has(a.type)) found.push(a);
      } catch {}
      annots.remove(i);
      // 连同外观流一起删掉，避免反复保存后文件越来越大
      const ap = dict.lookup(PDFName.of('AP'));
      if (ap instanceof PDFDict) {
        const n = ap.get(PDFName.of('N'));
        if (n instanceof PDFRef) ctx.delete(n);
      }
      if (raw instanceof PDFRef) ctx.delete(raw);
    }
  });
  const info = doc.getInfoDict();
  const savedAt = Number(textOf(info.lookup(PDFName.of(INFO_SAVED)))) || 0;
  let notes = [];
  try {
    notes = cleanNotes(JSON.parse(textOf(info.lookup(PDFName.of(INFO_NOTES))) || '[]'));
  } catch {}
  info.delete(PDFName.of(INFO_MARK));
  info.delete(PDFName.of(INFO_SAVED));
  info.delete(PDFName.of(INFO_NOTES));
  return { annotations: found.reverse(), notes, savedAt };
}

/** 打开本工具保存过的 PDF 时调用：取出注释数据，并返回去掉这些注释后的 PDF 字节 */
export async function extractEmbedded(bytes) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  if (doc.isEncrypted) return null;
  const { annotations, notes, savedAt } = stripOwnAnnotations(doc);
  return { bytes: await doc.save(), annotations, notes, savedAt };
}

const f = (n) => {
  const v = Math.round(n * 1000) / 1000;
  return Object.is(v, -0) ? '0' : String(v);
};
const rgbStr = (rgb) => rgb.map(f).join(' ');
const pad = ([x1, y1, x2, y2], p) => [x1 - p, y1 - p, x2 + p, y2 + p].map((v) => Math.round(v * 100) / 100);

function pathOps(points) {
  let out = '';
  let cx = 0, cy = 0;
  for (const s of smoothSegments(points)) {
    if (s.op === 'M') {
      [cx, cy] = s.pts;
      out += `${f(cx)} ${f(cy)} m `;
    } else if (s.op === 'L') {
      [cx, cy] = s.pts;
      out += `${f(cx)} ${f(cy)} l `;
    } else {
      // 二次贝塞尔转三次
      const [qx, qy, ex, ey] = s.pts;
      const c1x = cx + (2 / 3) * (qx - cx), c1y = cy + (2 / 3) * (qy - cy);
      const c2x = ex + (2 / 3) * (qx - ex), c2y = ey + (2 / 3) * (qy - ey);
      out += `${f(c1x)} ${f(c1y)} ${f(c2x)} ${f(c2y)} ${f(ex)} ${f(ey)} c `;
      cx = ex;
      cy = ey;
    }
  }
  return out + 'S\n';
}

function annotSpec(a) {
  const rgb = hexToRgb01(a.color);
  switch (a.type) {
    case 'highlight': {
      let ap = `/GS0 gs ${rgbStr(rgb)} rg\n`;
      for (const [x1, y1, x2, y2] of a.rects) ap += `${f(x1)} ${f(y1)} ${f(x2 - x1)} ${f(y2 - y1)} re\n`;
      ap += 'f\n';
      return {
        subtype: 'Highlight',
        rect: pad(bbox(a), 0.5),
        ap,
        resources: { ExtGState: { GS0: { Type: 'ExtGState', BM: 'Multiply', ca: HIGHLIGHT_OPACITY, CA: HIGHLIGHT_OPACITY } } },
        extra: { QuadPoints: a.rects.flatMap(([x1, y1, x2, y2]) => [x1, y2, x2, y2, x1, y1, x2, y1]) },
      };
    }
    case 'underline': {
      let ap = `${rgbStr(rgb)} rg\n`;
      for (const r of a.rects) {
        const [uy, t] = underlineGeom(r);
        ap += `${f(r[0])} ${f(uy)} ${f(r[2] - r[0])} ${f(t)} re\n`;
      }
      ap += 'f\n';
      return {
        subtype: 'Underline',
        rect: pad(bbox(a), 0.5),
        ap,
        extra: { QuadPoints: a.rects.flatMap(([x1, y1, x2, y2]) => [x1, y2, x2, y2, x1, y1, x2, y1]) },
      };
    }
    case 'ink': {
      let ap = `${f(a.width)} w 1 J 1 j ${rgbStr(rgb)} RG\n`;
      for (const p of a.paths) ap += pathOps(p);
      return {
        subtype: 'Ink',
        rect: pad(bbox(a), 1),
        ap,
        extra: {
          InkList: a.paths.map((p) => p.flatMap(([x, y]) => [x, y])),
          BS: { Type: 'Border', W: a.width, S: 'S' },
        },
      };
    }
    case 'rect': {
      const [x1, y1, x2, y2] = a.rect;
      return {
        subtype: 'Square',
        rect: bbox(a),
        ap: `${f(a.width)} w ${rgbStr(rgb)} RG ${f(x1)} ${f(y1)} ${f(x2 - x1)} ${f(y2 - y1)} re S\n`,
        extra: { BS: { Type: 'Border', W: a.width, S: 'S' } },
      };
    }
    case 'note': {
      const [x, top] = a.pos;
      const s = NOTE_SIZE;
      const border = rgb.map((c) => c * 0.6);
      const line = luminance(a.color) < 0.45 ? [1, 1, 1] : [0.3, 0.3, 0.3];
      const b = top - s;
      const ap =
        `${rgbStr(rgb)} rg ${rgbStr(border)} RG 0.8 w ${f(x + 0.5)} ${f(b + 0.5)} ${f(s - 1)} ${f(s - 1)} re B\n` +
        `${rgbStr(line)} RG 1.3 w 1 J ` +
        `${f(x + 4.5)} ${f(top - 6.5)} m ${f(x + s - 4.5)} ${f(top - 6.5)} l ` +
        `${f(x + 4.5)} ${f(top - 9.5)} m ${f(x + s - 4.5)} ${f(top - 9.5)} l ` +
        `${f(x + 4.5)} ${f(top - 12.5)} m ${f(x + s - 7.5)} ${f(top - 12.5)} l S\n`;
      return {
        subtype: 'Text',
        rect: [x, b, x + s, top],
        ap,
        extra: { Name: 'Comment', Open: false },
      };
    }
  }
  return null;
}

/**
 * 把注释写入 PDF，返回新的 PDF 字节。
 * 会先去掉本工具以前写入的注释（不会重复叠加），并保证文档有 /ID，
 * 让 PDF.js 算出的文件指纹在保存前后保持一致。
 */
export async function buildAnnotatedPdf(bytes, annotations, { fingerprint = null, savedAt = Date.now(), notes = [] } = {}) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  if (doc.isEncrypted) throw new EncryptedPdfError('PDF is encrypted');
  const ctx = doc.context;
  stripOwnAnnotations(doc);
  if (fingerprint && /^[0-9a-f]{32}$/i.test(fingerprint) && !ctx.trailerInfo.ID) {
    const h = PDFHexString.of(fingerprint);
    ctx.trailerInfo.ID = ctx.obj([h, h]);
  }
  const pages = doc.getPages();
  const date = PDFString.fromDate(new Date(savedAt));

  for (const a of sortAnnotations(annotations)) {
    const page = pages[a.page];
    if (!page) continue;
    const spec = annotSpec(a);
    if (!spec) continue;
    const formDict = { Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: spec.rect };
    if (spec.resources) formDict.Resources = spec.resources;
    const apRef = ctx.register(ctx.flateStream(spec.ap, formDict));

    const { comment, ...data } = a;
    const entries = {
      Type: 'Annot',
      Subtype: spec.subtype,
      Rect: spec.rect,
      C: rgbRound(hexToRgb01(a.color)),
      F: 4, // 可打印
      NM: PDFHexString.fromText(a.id),
      M: date,
      CreationDate: date,
      P: page.ref,
      AP: { N: apRef },
      [DATA_KEY]: PDFHexString.fromText(JSON.stringify(data)),
      ...spec.extra,
    };
    const contents = (comment || '').trim();
    if (contents) entries.Contents = PDFHexString.fromText(contents);
    page.node.addAnnot(ctx.register(ctx.obj(entries)));
  }
  const info = doc.getInfoDict();
  info.set(PDFName.of(INFO_MARK), PDFString.of('1'));
  info.set(PDFName.of(INFO_SAVED), PDFString.of(String(savedAt)));
  // 自由笔记存在文档信息里（PDF 阅读器不显示，本工具打开时会还原）
  if (notes.length) info.set(PDFName.of(INFO_NOTES), PDFHexString.fromText(JSON.stringify(notes)));
  return doc.save();
}

const rgbRound = (rgb) => rgb.map((c) => Math.round(c * 1000) / 1000);

/** Markdown 读书笔记 */
export function buildMarkdown(annotations, { title, source, notes = [] }) {
  const out = [`# ${title}`, ''];
  if (source) out.push(`> 来源：${source}  `);
  out.push(`> 导出时间：${formatTime()} · 共 ${annotations.length} 条注释${notes.length ? ` · ${notes.length} 条笔记` : ''}`, '');
  if (notes.length) {
    out.push('## 我的笔记', '');
    [...notes]
      .sort((a, b) => a.created - b.created)
      .forEach((n, i) => {
        if (i) out.push('---', '');
        out.push(noteToMarkdown(n.html), '');
      });
    if (annotations.length) out.push('## 注释', '');
  }
  const indent = (s) => s.replace(/\n/g, '\n    ');
  let page = -1;
  for (const a of sortAnnotations(annotations)) {
    if (a.page !== page) {
      page = a.page;
      out.push(`## 第 ${page + 1} 页`, '');
    }
    const comment = (a.comment || '').trim();
    const colorName = (COLORS.find((c) => c.hex === a.color) || {}).name || '';
    if (a.type === 'highlight' || a.type === 'underline') {
      const label = a.type === 'underline' ? '下划线' : '高亮';
      out.push(`- ${colorEmoji(a.color)} **${label}**：“${a.text || '（无文字）'}”`);
      if (comment) out.push(`  - 💬 ${indent(comment)}`);
    } else if (a.type === 'note') {
      out.push(`- 📝 **便签**：${indent(comment || '（空）')}`);
    } else {
      out.push(`- ${a.type === 'ink' ? '✏️' : '▭'} **${TYPE_LABELS[a.type]}**${colorName ? `（${colorName}）` : ''}`);
      if (comment) out.push(`  - 💬 ${indent(comment)}`);
    }
  }
  out.push('');
  return out.join('\n');
}

export function buildBackup({ fingerprint, title, source, annotations, notes = [] }) {
  return JSON.stringify(
    { format: 'pdf-annotator-backup', version: 1, fingerprint, title, source, exported: new Date().toISOString(), annotations, notes },
    null,
    2
  );
}

const VALID_TYPES = new Set(['highlight', 'underline', 'ink', 'rect', 'note']);

export function parseBackup(text) {
  const data = JSON.parse(text);
  if (!data || data.format !== 'pdf-annotator-backup' || !Array.isArray(data.annotations)) {
    throw new Error('这不是 PDF 注释器导出的备份文件');
  }
  data.annotations = data.annotations.filter(
    (a) =>
      a && typeof a.id === 'string' && VALID_TYPES.has(a.type) && Number.isInteger(a.page) &&
      typeof a.color === 'string' && /^#[0-9a-f]{6}$/i.test(a.color)
  );
  data.notes = cleanNotes(data.notes);
  return data;
}
