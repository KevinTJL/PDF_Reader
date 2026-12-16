// 把页面上框选的区域（连同自己的注释）渲染成一张清晰的 PNG，方便粘贴给 Gemini 等 AI 助手

import { HIGHLIGHT_OPACITY, NOTE_SIZE } from './util.js';
import { underlineGeom, svgPathFromPoints, luminance } from './geometry.js';

const MAX_SIDE = 2400; // 输出图片长边的上限（像素）

/**
 * @param pdfPage  PDF.js 的页面对象
 * @param rotation 页面当前的显示旋转角度
 * @param rect     PDF 坐标中的区域 [x1, y1, x2, y2]
 * @param annotations 这一页上的注释
 * @returns Promise<Blob> PNG
 */
export async function renderRegion(pdfPage, rotation, rect, annotations) {
  const base = pdfPage.getViewport({ scale: 1, rotation });
  const [ax, ay] = base.convertToViewportPoint(rect[0], rect[1]);
  const [bx, by] = base.convertToViewportPoint(rect[2], rect[3]);
  const x0 = Math.min(ax, bx), y0 = Math.min(ay, by);
  const w = Math.abs(bx - ax), h = Math.abs(by - ay);
  // 小区域放大渲染，保证公式、小字也清楚
  const m = Math.max(w, h, 1);
  const scale = Math.min(Math.max(1800 / m, 2), 4, MAX_SIDE / m);
  const viewport = pdfPage.getViewport({ scale, rotation, offsetX: -x0 * scale, offsetY: -y0 * scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(w * scale));
  canvas.height = Math.max(1, Math.ceil(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await pdfPage.render({ canvasContext: ctx, viewport }).promise;

  ctx.save();
  ctx.setTransform(...viewport.transform);
  for (const a of annotations) drawAnnotation(ctx, a);
  ctx.restore();

  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('无法生成图片'))), 'image/png')
  );
}

function drawAnnotation(ctx, a) {
  ctx.save();
  switch (a.type) {
    case 'highlight': {
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = HIGHLIGHT_OPACITY;
      ctx.fillStyle = a.color;
      ctx.beginPath();
      for (const [x1, y1, x2, y2] of a.rects) ctx.rect(x1, y1, x2 - x1, y2 - y1);
      ctx.fill('nonzero');
      break;
    }
    case 'underline': {
      ctx.fillStyle = a.color;
      for (const r of a.rects) {
        const [uy, t] = underlineGeom(r);
        ctx.fillRect(r[0], uy, r[2] - r[0], t);
      }
      break;
    }
    case 'ink': {
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const p of a.paths) ctx.stroke(new Path2D(svgPathFromPoints(p)));
      break;
    }
    case 'rect': {
      const [x1, y1, x2, y2] = a.rect;
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.width;
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      break;
    }
    case 'note': {
      const [x, top] = a.pos;
      const s = NOTE_SIZE;
      ctx.fillStyle = a.color;
      ctx.strokeStyle = 'rgba(0,0,0,0.35)';
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.rect(x + 0.5, top - s + 0.5, s - 1, s - 1);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = luminance(a.color) < 0.45 ? '#ffffff' : 'rgba(0,0,0,0.55)';
      ctx.lineWidth = 1.3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (const [dy, end] of [[6.5, s - 4.5], [9.5, s - 4.5], [12.5, s - 7.5]]) {
        ctx.moveTo(x + 4.5, top - dy);
        ctx.lineTo(x + end, top - dy);
      }
      ctx.stroke();
      break;
    }
  }
  ctx.restore();
}

/** 把一页的文字层整理成适合发给 AI 的纯文本 */
export async function pageTextForAI(pdfPage) {
  const tc = await pdfPage.getTextContent();
  let out = '';
  for (const it of tc.items) {
    if (!('str' in it)) continue;
    out += it.str;
    if (it.hasEOL) out += '\n';
  }
  out = out
    .replace(/­/g, '')
    .replace(/([A-Za-z])-\n([a-z])/g, '$1$2')
    .replace(/[ \t]+\n/g, '\n');
  // 中文排版的换行只是折行：较长的行与下一行直接相连；短行（多半是标题）保留换行
  const CJK = /[⺀-鿿＀-￯　-〿]/;
  const lines = out.split('\n');
  let merged = lines[0] || '';
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1], cur = lines[i];
    const wrapJoin = prev.length >= 20 && CJK.test(prev.slice(-1)) && CJK.test(cur.charAt(0) || '');
    merged += (wrapJoin ? '' : '\n') + cur;
  }
  return merged.replace(/\n{3,}/g, '\n\n').trim();
}
