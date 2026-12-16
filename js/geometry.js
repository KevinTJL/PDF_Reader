// 与渲染/导出共用的几何计算，保证屏幕上看到的和导出到 PDF 里的一致

import { round2 } from './util.js';

/** 下划线相对于文字框的位置：返回 [y, 厚度]（PDF 坐标，y 向上） */
export function underlineGeom([, y1, , y2]) {
  const h = y2 - y1;
  const t = Math.max(0.6, h * 0.07);
  return [y1 + h * 0.08, t];
}

/**
 * 把手写笔迹点列平滑成曲线：每两个采样点之间取中点，用二次贝塞尔连接。
 * 返回 [{ op: 'M'|'Q'|'L', pts: [...] }]，渲染成 SVG 和写入 PDF 都用它。
 */
export function smoothSegments(points) {
  const segs = [];
  if (!points.length) return segs;
  const [x0, y0] = points[0];
  segs.push({ op: 'M', pts: [x0, y0] });
  if (points.length === 1) {
    segs.push({ op: 'L', pts: [x0 + 0.01, y0] });
    return segs;
  }
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [nx, ny] = points[i + 1];
    segs.push({ op: 'Q', pts: [x, y, round2((x + nx) / 2), round2((y + ny) / 2)] });
  }
  const [lx, ly] = points[points.length - 1];
  segs.push({ op: 'L', pts: [lx, ly] });
  return segs;
}

export function svgPathFromPoints(points) {
  return smoothSegments(points)
    .map((s) => s.op + s.pts.join(' '))
    .join('');
}

/** 同一行相邻的选区矩形合并成一条，避免半透明高亮叠加变深。矩形格式 {l,t,r,b}（屏幕坐标，y 向下） */
export function mergeLineRects(rects) {
  const sorted = [...rects].sort((a, b) => a.t - b.t || a.l - b.l);
  const segs = [];
  for (const r of sorted) {
    const h = r.b - r.t;
    let target = null;
    for (const s of segs) {
      const sh = s.b - s.t;
      const vOverlap = Math.min(r.b, s.b) - Math.max(r.t, s.t);
      if (vOverlap < 0.5 * Math.min(h, sh)) continue;
      const gap = Math.max(r.l, s.l) - Math.min(r.r, s.r);
      if (gap > Math.max(h, sh) * 1.2) continue;
      target = s;
      break;
    }
    if (target) {
      target.l = Math.min(target.l, r.l);
      target.t = Math.min(target.t, r.t);
      target.r = Math.max(target.r, r.r);
      target.b = Math.max(target.b, r.b);
    } else {
      segs.push({ ...r });
    }
  }
  return segs;
}

export function luminance(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}
