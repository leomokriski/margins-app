// Text search. Page text is extracted once per book, cached, and matched in a normalised form
// (case, ligatures and runs of whitespace ignored).
import { db } from './db.js';

export function flatten(tc, withMap) {
  let text = ''; const map = [];
  const push = (ch, item, i) => {
    if (/\s/.test(ch)) { if (!text || text.endsWith(' ')) return; ch = ' '; }
    text += ch; if (withMap) map.push([item, i]);
  };
  let n = 0;
  for (const it of tc.items) {
    if (it.str === undefined) continue;
    let i = 0;
    for (const raw of it.str) {
      for (const ch of raw.normalize('NFKC').toLowerCase()) for (let u = 0; u < ch.length; u++) push(ch[u], n, i);
      i += raw.length;
    }
    if (it.hasEOL) push(' ', n, i);
    n++;
  }
  return { text, map };
}
export const normalize = q => q.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

export class Search {
  constructor(pdf, docId) { this.pdf = pdf; this.docId = docId; this.pages = null; this.token = 0; }
  async run(query, onUpdate) {
    const token = ++this.token, q = normalize(query), hits = [];
    if (!q) return onUpdate({ hits, done: true, q });
    this.pages ||= (await db.get('text', this.docId)) || [];
    const n = this.pdf.numPages;
    let fresh = false, any = false, t = performance.now();
    for (let row = 0; row < n; row++) {
      if (this.pages[row] === undefined) {
        const page = await this.pdf.getPage(row + 1);
        this.pages[row] = flatten(await page.getTextContent()).text; fresh = true;
      }
      if (token !== this.token) break;
      const text = this.pages[row]; if (text) any = true;
      for (let i = text.indexOf(q), nth = 0; i >= 0; i = text.indexOf(q, i + q.length), nth++) {
        hits.push({ row, nth, before: text.slice(Math.max(0, i - 32), i), match: text.slice(i, i + q.length), after: text.slice(i + q.length, i + q.length + 40) });
      }
      if (performance.now() - t > 120) {
        t = performance.now(); onUpdate({ hits, done: false, q, at: row + 1, n });
        await new Promise(r => setTimeout(r));
        if (token !== this.token) break;
      }
    }
    if (fresh) await db.put('text', this.docId, this.pages);
    if (token === this.token) onUpdate({ hits, done: true, q, noText: !any });
  }
  cancel() { this.token++; }

  // Highlight rectangles on one page, in page points from the top left.
  async rects(row, q, current) {
    const page = await this.pdf.getPage(row + 1), vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const { text, map } = flatten(tc, true);
    const items = tc.items.filter(i => i.str !== undefined);
    const ctx = (this.measure ||= document.createElement('canvas').getContext('2d'));
    ctx.font = '100px serif';
    const out = [];
    for (let i = text.indexOf(q), nth = 0; i >= 0; i = text.indexOf(q, i + q.length), nth++) {
      const spans = new Map();
      for (let j = i; j < i + q.length; j++) {
        const [it, c] = map[j], s = spans.get(it);
        if (!s) spans.set(it, [c, c + 1]); else s[1] = Math.max(s[1], c + 1);
      }
      for (const [idx, [a, b]] of spans) {
        const it = items[idx]; if (!it.width) continue;
        const total = ctx.measureText(it.str).width || 1;
        const f0 = ctx.measureText(it.str.slice(0, a)).width / total, f1 = ctx.measureText(it.str.slice(0, b)).width / total;
        const [ta, tb, tcx, td, e, f] = it.transform;
        const len = Math.hypot(ta, tb) || 1, ux = ta / len, uy = tb / len;
        const hgt = Math.hypot(tcx, td), vx = hgt ? tcx / hgt : 0, vy = hgt ? td / hgt : 1;
        const pts = [];
        for (const u of [f0 * it.width, f1 * it.width]) for (const v of [-0.22 * hgt, 0.86 * hgt])
          pts.push(vp.convertToViewportPoint(e + ux * u + vx * v, f + uy * u + vy * v));
        const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
        const x = Math.min(...xs), y = Math.min(...ys);
        out.push({ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y, current: current?.row === row && current.nth === nth });
      }
    }
    return out;
  }
}
