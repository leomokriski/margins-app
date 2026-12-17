// Stroke geometry. A stroke is {t:'pen'|'hl', c:'#rrggbb', w:width_pt, p:Float32Array[x,y,pressure,...], bb:[x0,y0,x1,y1]}
// Coordinates are in PDF points from the top-left of the page as displayed. Strokes are never mutated.
export const HL_ALPHA = 0.63;
export const radius = (w, pr) => (w / 2) * (0.55 + 0.9 * pr);

export function makeStroke(t, c, w, pts) {
  const p = Float32Array.from(pts);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]);
    y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]);
  }
  const m = t === 'hl' ? w / 2 : w * 0.85;
  return { t, c, w, p, bb: [x0 - m, y0 - m, x1 + m, y1 + m] };
}

export const translate = (s, dx, dy) => {
  const p = Array.from(s.p);
  for (let i = 0; i < p.length; i += 3) { p[i] += dx; p[i + 1] += dy; }
  return makeStroke(s.t, s.c, s.w, p);
};

// A smooth centre line through the recorded points: quadratic curves between segment midpoints,
// passing exactly through real corners. Returns flat [x, y, pressure] samples, marking corners.
const SPACING = 0.7;
// One light averaging pass takes out digitiser wobble. Real corners and widely spaced points stay put.
function settle(p) {
  const q = Float32Array.from(p);
  for (let j = 3; j + 3 < p.length; j += 3) {
    const ax = p[j] - p[j - 3], ay = p[j + 1] - p[j - 2], bx = p[j + 3] - p[j], by = p[j + 4] - p[j + 1];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la > 4 || lb > 4 || (ax * bx + ay * by) < 0.2 * la * lb) continue;
    for (let c = 0; c < 3; c++) q[j + c] = (p[j - 3 + c] + 2 * p[j + c] + p[j + 3 + c]) / 4;
  }
  return q;
}
export function smooth(raw) {
  const p = settle(raw), n = p.length / 3, out = [], corners = new Set();
  const add = (x, y, pr) => {
    const m = out.length;
    if (m && Math.abs(x - out[m - 3]) < 0.02 && Math.abs(y - out[m - 2]) < 0.02) return;
    out.push(x, y, pr);
  };
  const quad = (ax, ay, ar, cx, cy, cr, bx, by, br) => {
    const k = Math.max(1, Math.min(24, Math.ceil((Math.hypot(cx - ax, cy - ay) + Math.hypot(bx - cx, by - cy)) / SPACING)));
    for (let i = 1; i <= k; i++) {
      const t = i / k, u = 1 - t;
      add(u * u * ax + 2 * u * t * cx + t * t * bx, u * u * ay + 2 * u * t * cy + t * t * by, u * u * ar + 2 * u * t * cr + t * t * br);
    }
  };
  const line = (ax, ay, ar, bx, by, br) => quad(ax, ay, ar, (ax + bx) / 2, (ay + by) / 2, (ar + br) / 2, bx, by, br);
  add(p[0], p[1], p[2]);
  let sx = p[0], sy = p[1], sr = p[2];
  for (let i = 1; i < n - 1; i++) {
    const j = i * 3, x = p[j], y = p[j + 1], r = p[j + 2], nx = p[j + 3], ny = p[j + 4], nr = p[j + 5];
    const ax = x - p[j - 3], ay = y - p[j - 2], bx = nx - x, by = ny - y, l = Math.hypot(ax, ay) * Math.hypot(bx, by);
    if (l > 1e-6 && (ax * bx + ay * by) / l < 0.3) {
      line(sx, sy, sr, x, y, r);
      corners.add(out.length / 3 - 1);
      sx = x; sy = y; sr = r;
    } else {
      const mx = (x + nx) / 2, my = (y + ny) / 2, mr = (r + nr) / 2;
      quad(sx, sy, sr, x, y, r, mx, my, mr);
      sx = mx; sy = my; sr = mr;
    }
  }
  if (n > 1) line(sx, sy, sr, p[p.length - 3], p[p.length - 2], p[p.length - 1]);
  return { pts: out, corners };
}

function arc(c, x, y, r, from, sweep) {
  const k = Math.max(6, Math.min(32, Math.ceil(Math.abs(sweep) * Math.sqrt(r) * 4)));
  for (let i = 0; i <= k; i++) {
    const a = from + sweep * i / k;
    c.push(x + r * Math.cos(a), y + r * Math.sin(a));
  }
}

// The filled shape of a pen stroke as closed polygons (flat [x, y, ...]). Each run between corners is
// ONE clean outline. Overlapping many small shapes instead would stack up their soft edge pixels and look jagged.
export function outline(s) {
  const nib=(p,angle=0)=>s.t==="italic"?s.w*(.22+.53*Math.abs(Math.sin(angle-.72)))*(.7+.6*p):s.t==="roller"?s.w*(.40+.20*p):s.t==="graphite"?s.w*(.10+.59*p**1.45):s.t==="pencil"?s.w*(.14+.5*p):radius(s.w,p);
  const { pts, corners } = smooth(s.p), n = pts.length / 3, contours = [];
  if (n === 1) { const c = []; arc(c, pts[0], pts[1], nib(pts[2]), 0, Math.PI * 2); return [c]; }
  let start = 0;
  for (let end = 1; end < n; end++) {
    if (end < n - 1 && !corners.has(end)) continue;
    const left = [], right = [];
    let first = 0, last = 0;
    for (let i = start; i <= end; i++) {
      const a = Math.max(start, i - 1) * 3, b = Math.min(end, i + 1) * 3, j = i * 3;
      const dx = pts[b] - pts[a], dy = pts[b + 1] - pts[a + 1], len = Math.hypot(dx, dy) || 1;
      const ang = Math.atan2(dy, dx), nx = -dy / len, ny = dx / len, r = nib(pts[j + 2],ang);
      let rl = r, rr = r;
      if (i > start && i < end) {
        // On a bend tighter than the nib, pull the inner edge in so the outline can't fold over itself.
        const ux = pts[j] - pts[a], uy = pts[j + 1] - pts[a + 1], vx = pts[b] - pts[j], vy = pts[b + 1] - pts[j + 1];
        const turn = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
        if (Math.abs(turn) > 1e-3) {
          const bend = (Math.hypot(ux, uy) + Math.hypot(vx, vy)) / 2 / Math.abs(turn);
          if (turn > 0) rl = Math.min(r, bend); else rr = Math.min(r, bend);
        }
      }
      left.push(pts[j] + nx * rl, pts[j + 1] + ny * rl);
      right.push(pts[j] - nx * rr, pts[j + 1] - ny * rr);
      if (i === start) first = ang;
      if (i === end) last = ang;
    }
    const c = left;
    arc(c, pts[end * 3], pts[end * 3 + 1], nib(pts[end * 3 + 2],last), last + Math.PI / 2, -Math.PI);
    for (let i = right.length - 2; i >= 0; i -= 2) c.push(right[i], right[i + 1]);
    arc(c, pts[start * 3], pts[start * 3 + 1], nib(pts[start * 3 + 2],first), first - Math.PI / 2, -Math.PI);
    contours.push(c);
    start = end;
  }
  return contours;
}

const cache = new WeakMap();
function pathFor(s) {
  let path = cache.get(s);
  if (path) return path;
  path = new Path2D();
  if (s.t === 'hl') {
    const { pts } = smooth(s.p);
    path.moveTo(pts[0], pts[1]);
    for (let i = 3; i < pts.length; i += 3) path.lineTo(pts[i], pts[i + 1]);
    if (pts.length === 3) path.lineTo(pts[0] + 0.01, pts[1]);
  } else {
    for (const c of outline(s)) {
      path.moveTo(c[0], c[1]);
      for (let i = 2; i < c.length; i += 2) path.lineTo(c[i], c[i + 1]);
      path.closePath();
    }
  }
  cache.set(s, path);
  return path;
}

export function drawStroke(ctx, s, highlightAlpha=HL_ALPHA) {
  if (s.t === 'hl') {
    ctx.globalAlpha = highlightAlpha;
    ctx.strokeStyle = s.c; ctx.lineWidth = s.w;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.stroke(pathFor(s));
    ctx.globalAlpha = 1;
  } else {
    ctx.fillStyle = s.c;
    ctx.fill(pathFor(s));
  }
}

function segDist2(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2;
}
const cross = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

// Does the eraser's path from a to b (radius r) touch stroke s?
export function hits(s, ax, ay, bx, by, r) {
  const [x0, y0, x1, y1] = s.bb;
  if (Math.max(ax, bx) < x0 - r || Math.min(ax, bx) > x1 + r || Math.max(ay, by) < y0 - r || Math.min(ay, by) > y1 + r) return false;
  const p = s.p, reach = (r + s.w / 2) ** 2;
  for (let i = 0; i < p.length; i += 3) {
    const j = i + 3 < p.length ? i + 3 : i;
    const cx = p[i], cy = p[i + 1], dx = p[j], dy = p[j + 1];
    if (cross(ax, ay, bx, by, cx, cy) * cross(ax, ay, bx, by, dx, dy) < 0 &&
        cross(cx, cy, dx, dy, ax, ay) * cross(cx, cy, dx, dy, bx, by) < 0) return true;
    if (segDist2(bx, by, cx, cy, dx, dy) <= reach || segDist2(ax, ay, cx, cy, dx, dy) <= reach ||
        segDist2(cx, cy, ax, ay, bx, by) <= reach) return true;
  }
  return false;
}

function inPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// A stroke is lassoed when at least half of its samples (including segment midpoints) fall inside.
export function lassoed(s, poly) {
  const p = s.p; let total = 0, inside = 0;
  for (let i = 0; i < p.length; i += 3) {
    total++; if (inPoly(p[i], p[i + 1], poly)) inside++;
    if (i + 3 < p.length) { total++; if (inPoly((p[i] + p[i + 3]) / 2, (p[i + 1] + p[i + 4]) / 2, poly)) inside++; }
  }
  return inside * 2 >= total;
}
export function unionBox(strokes) {
  return strokes.reduce((b, s) => [Math.min(b[0], s.bb[0]), Math.min(b[1], s.bb[1]), Math.max(b[2], s.bb[2]), Math.max(b[3], s.bb[3])],
    [Infinity, Infinity, -Infinity, -Infinity]);
}
