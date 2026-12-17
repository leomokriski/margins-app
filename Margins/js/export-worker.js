// Builds the exported PDF off the main thread: ink is drawn as vector paths into each page,
// side pages are folded in directly after the page they branch from, and the user's contents
// and bookmarks become the PDF outline (so Edge and other readers show them).
/* global PDFLib */
importScripts('../vendor/pdf-lib.min.js');
const L = PDFLib;
const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
let paperGuides;
let ink;   // the same stroke geometry the screen uses
const r2 = v => Math.round(v * 100) / 100;

// Drops outline points that a straight edge already covers to within 0.04 pt (about 0.015 mm).
function thin(c) {
  const out = [c[0], c[1]];
  let a = 0;
  for (let b = 4; b < c.length; b += 2) {
    const dx = c[b] - c[a], dy = c[b + 1] - c[a + 1], len = Math.hypot(dx, dy) || 1e-9;
    for (let m = a + 2; m < b; m += 2) {
      const along = ((c[m] - c[a]) * dx + (c[m + 1] - c[a + 1]) * dy) / (len * len);
      if (b - a > 40 || along < 0 || along > 1 || Math.abs((c[m] - c[a]) * dy - (c[m + 1] - c[a + 1]) * dx) / len > 0.04) {
        a = b - 2; out.push(c[a], c[a + 1]); break;
      }
    }
  }
  out.push(c[c.length - 2], c[c.length - 1]);
  return out;
}

// Written straight to a compressed content stream: one object per drawing command would exhaust
// memory on a heavily annotated textbook.
function drawInk(page, strokes, matrix) {
  const parts = [`q ${matrix.map(v => +v.toFixed(6)).join(' ')} cm 1 J 1 j`];
  const colour = (hex, op) => `${rgb(hex).map(v => +v.toFixed(3)).join(' ')} ${op}`;
  const path = (pts, step) => {
    let d = `${r2(pts[0])} ${r2(pts[1])} m`;
    for (let i = step; i < pts.length; i += step) d += ` ${r2(pts[i])} ${r2(pts[i + 1])} l`;
    return d;
  };
  const ctx=page.doc.context, highlights=strokes.filter(s=>s.t==='hl');
  if(highlights.length){
    // Composite opaque ink within an isolated group, then apply transparency once.
    const commands=['1 J 1 j'];
    for(const s of highlights){
      const {pts}=ink.smooth(s.p);
      commands.push(colour(s.c,'RG')+' '+r2(s.w)+' w '+path(pts,3)+(pts.length===3?' '+r2(pts[0]+.01)+' '+r2(pts[1])+' l':'')+' S');
    }
    const bb=ink.unionBox(highlights.map(s=>ink.makeStroke(s.t,s.c,s.w,s.p)));
    const form=ctx.flateStream(commands.join('\n'),{Type:'XObject',Subtype:'Form',BBox:bb,Resources:{},Group:{S:'Transparency',I:true,CS:'DeviceRGB'}});
    const name=page.node.newXObject('Highlight',ctx.register(form));
    const opacity=page.node.newExtGState('HighlightOpacity',ctx.obj({Type:'ExtGState',ca:ink.HL_ALPHA,CA:ink.HL_ALPHA,BM:'Multiply'}));
    parts.push('q '+opacity.asString()+' gs '+name.asString()+' Do Q');
  }
  for(const s of strokes.filter(s=>s.t!=='hl')){
    parts.push(colour(s.c,'rg')+' '+ink.outline(s).map(c=>path(thin(c),2)+' h').join(' ')+' f');
  }
  parts.push('Q\n');
  const context = page.doc.context;
  page.node.addContentStream(context.register(context.flateStream(parts.join('\n'))));
}

function paper(page, kind, w, h) {
  if (kind === 'blank') return;
  const grey = L.rgb(0.84, 0.87, 0.9);
  const line = (x0, y0, x1, y1) => page.drawLine({ start: { x: x0, y: h - y0 }, end: { x: x1, y: h - y1 }, thickness: 0.6, color: grey });
  if (kind === 'lined') for (const y of paperGuides(h,17)) line(0, y, w, y);
  if (kind === 'grid') {
    for (const y of paperGuides(h,18)) line(0, y, w, y);
    for (const x of paperGuides(w,18)) line(x, 0, x, h);
  }
  if (kind === 'dots') {
    const ops = [L.pushGraphicsState(), L.setFillingColor(L.rgb(0.76, 0.79, 0.83))];
    for (const y of paperGuides(h,18)) for (const x of paperGuides(w,18)) ops.push(L.rectangle(x - 0.75, y - 0.75, 1.5, 1.5));
    ops.push(L.fill(), L.popGraphicsState());
    page.pushOperators(...ops);
  }
}

function writeOutline(doc, tree) {
  const ctx = doc.context;
  const rootRef = ctx.nextRef();
  const build = (nodes, parentRef) => {
    const refs = nodes.map(() => ctx.nextRef());
    let visible = 0;
    nodes.forEach((node, i) => {
      const d = ctx.obj({ Title: L.PDFHexString.fromText(node.title), Parent: parentRef, Dest: [node.ref, 'XYZ', null, null, null] });
      if (i) d.set(L.PDFName.of('Prev'), refs[i - 1]);
      if (i < nodes.length - 1) d.set(L.PDFName.of('Next'), refs[i + 1]);
      visible++;
      if (node.children.length) {
        const sub = build(node.children, refs[i]);
        d.set(L.PDFName.of('First'), sub.first); d.set(L.PDFName.of('Last'), sub.last);
        d.set(L.PDFName.of('Count'), L.PDFNumber.of(-node.children.length));
      }
      ctx.assign(refs[i], d);
    });
    return { first: refs[0], last: refs[refs.length - 1], count: visible };
  };
  const top = build(tree, rootRef);
  ctx.assign(rootRef, ctx.obj({ Type: 'Outlines', First: top.first, Last: top.last, Count: top.count }));
  doc.catalog.set(L.PDFName.of('Outlines'), rootRef);
}

onmessage = async ({ data }) => {
  try {
    const { bytes, password, mainInk, rows, removed, toc, bookmarks } = data;
    ink = await import('./ink.js');
    ({paperGuides}=await import("./geometry.js"));
    postMessage({ status: 'Reading the original PDF…' });
    const doc = await L.PDFDocument.load(bytes, { updateMetadata: false, password: password || '' });
    const originals = doc.getPages();
    postMessage({ status: 'Adding your ink…' });
    for (const { row, matrix, strokes } of mainInk) drawInk(originals[row], strokes, matrix);

    // Destinations are captured as page references before any pages move. A target on a removed page
    // points at the next page that is still there.
    const gone = new Set(removed);
    const refs = originals.map(p => p.ref);
    const target = row => {
      for (let i = row; i < refs.length; i++) if (!gone.has(i)) return refs[i];
      for (let i = row; i >= 0; i--) if (!gone.has(i)) return refs[i];
    };
    const sideRefs = {};
    const changed = [...new Set([...Object.keys(rows).map(Number), ...removed])].sort((a, b) => b - a);  // back to front keeps indices valid
    for (const row of changed) {
      if (gone.has(row)) { doc.removePage(row); continue; }
      const { w, h, pages } = rows[row];
      sideRefs[row] = [];for(const [i,pg] of pages.entries()){
        const page = doc.insertPage(row + 1 + i, [w, h]);
        paper(page, pg.paper, w, h);
        for(const c of [pg.clip,...(pg.clips||[])].filter(Boolean)){const img=await doc.embedPng(c.src);page.drawImage(img,{x:c.x??20,y:h-(c.y??20)-c.h,width:c.w,height:c.h})}
        if (pg.strokes.length) drawInk(page, pg.strokes, [1, 0, 0, -1, 0, h]);
        sideRefs[row].push(page.ref);
      }
    }
    // Original page labels would shift onto the wrong pages once pages are added or removed.
    if (changed.length) doc.catalog.delete(L.PDFName.of('PageLabels'));

    const tree = [], stack = [];
    for (const e of toc) {
      const node = { title: e.title || 'Untitled', ref: target(e.row), children: [] };
      const level = Math.min(e.level, stack.length);
      stack.length = level;
      (level ? stack[level - 1].children : tree).push(node);
      stack.push(node);
    }
    if (bookmarks.length) {
      const kids = bookmarks.map(b => ({ title: b.title, ref: b.k ? sideRefs[b.row][b.k - 1] : refs[b.row], children: [] }));
      tree.push({ title: 'Bookmarks', ref: kids[0].ref, children: kids });
    }
    if (tree.length) writeOutline(doc, tree);

    postMessage({ status: 'Saving…' });
    const out = await doc.save({ updateFieldAppearances: false });
    postMessage({ out }, [out.buffer]);
  } catch (e) {
    postMessage({ error: String(e?.message || e) });
  }
};
