import {textRuns,selectionStrokes,toggleText,cutStroke,filterPoint} from './annotation.js';
import {shape,paperGuides} from './geometry.js';
// The reading surface: a virtualised column of PDF pages, each of which can branch sideways into extra pages.
// We drive scrolling and zoom ourselves so that the pen always writes, fingers always pan,
// and every row can slide horizontally on its own.
import * as pdfjs from '../vendor/pdf.min.mjs';
import { db, uid } from './db.js';
import { makeStroke, translate, drawStroke, hits, lassoed, unionBox } from './ink.js';

const GAP = 16, HGAP = 22;               // space between rows / side pages, in PDF points
const MIN_Z = 0.25, MAX_Z = 5;
const MAX_PIXELS = 12e6;                 // per canvas
const KEEP_VIEWS = 6;                    // off-screen page views kept alive for instant scroll-back
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const el = (tag, cls, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; parent?.appendChild(e); return e; };

export class Viewer {
  constructor(root, meta, pdf, hooks) {
    this.root = root; this.meta = meta; this.pdf = pdf; this.hooks = hooks;
    this.y = 0; this.z = 1; this.panX = 0;
    this.off = new Map();                 // row -> horizontal branch offset (points)
    this.views = new Map();               // pageId -> mounted or recently used page view
    this.ink = new Map();                 // pageId -> stroke array (lazy loaded)
    this.loading = new Map();
    this.dirty = new Set();
    this.undoStack = []; this.redoStack = [];
    this.sel = null; this.clipboard = null;this.pendingClip=meta.pendingClip||null;
    this.tool = 'pen';
    this.style = { italic:{c:'#242527',w:2.4},pencil:{c:'#58585a',w:1},pen: { c: '#1f1f1f', w: 1.4 }, hl: { c: '#ffde00', w: 12 } };
    this.touches = new Map();
    this.penSeen = 0; this.action = null;
    this.searchMarks = null;
    this.linkCache = new Map();
    this.lastType = 'pen';
    meta.removed ||= [];
    this.removed = new Set(meta.removed);
    this.abort = new AbortController();

    root.innerHTML = '';
    this.pagesEl = el('div', 'pages', root);
    this.wet = el('canvas', 'wet', root);
    this.wctx = this.wet.getContext('2d');
    this.selBox = el('div', 'selbox', root); this.selBox.hidden = true;
    this.selMenu = el('div', 'selmenu ui', root); this.selMenu.hidden = true;
    this.track = el('div', 'scrubber ui', root);
    this.ticks = el('div', 'ticks', this.track);
    this.thumb = el('div', 'thumb', this.track);
    this.bubble = el('div', 'bubble', this.track);
    this.closeMargins=el('button','close-margins ui',root);
    this.closeMargins.hidden=true;this.closeMargins.textContent='×';
    this.closeMargins.title='Return to two-page reading';this.closeMargins.setAttribute('aria-label',this.closeMargins.title);
    this.closeMargins.onclick=()=>{this.endPull();this.showSpread(this.marginRow)};
    this.eraserPointer=el('span','eraser-pointer',root);this.eraserPointer.hidden=true;
    this.eraserPointer.innerHTML='<svg viewBox="0 0 24 24"><path d="m3 15 11-12 7 6-11 12H8zM8 10l7 6"/></svg>';
    this.divider=el('div','pane-divider ui',root);this.divider.hidden=true;this.divider.title='Resize PDF and Margin';this.divider.setAttribute('role','separator');
    this.divider.onpointerdown=e=>{e.preventDefault();this.divider.setPointerCapture(e.pointerId)};
    this.divider.onpointermove=e=>{if(!this.divider.hasPointerCapture(e.pointerId))return;
      this.meta.splitRatio=clamp((e.clientX-this.root.getBoundingClientRect().left)/this.vw,.15,.85);
      if(this.fitMode)this.z=this.fitZoom(this.fitMode);if(this.rightFit)this.rightZ=this.fitFor(this.marginRow,this.rightFit);
      this.marginY=clamp(this.marginY,0,this.marginLimit());this.invalidate(true);this.hooks.saveMeta()};
    this.bind();
  }

  get divide(){return this.vw*(this.spread ? .5 : (this.meta.splitRatio||.5))}
  async init() {
    await db.inkKeys(this.meta.id).then(keys => { this.inked = new Set(keys.map(k => k.split('/')[1])); });
    await this.cleanOrphans();
    this.layout();
    this.resize();
    this.fitWidth();
    this.updateCursor();
    const last = this.meta.last;
    if (last) this.goTo(last.row, 0, last.frac);
    this.ro = new ResizeObserver(() => { this.resize(); this.invalidate(true); });
    this.ro.observe(this.root);
    this.invalidate(true);
  }

  // Ink belonging to side pages deleted in an earlier session (kept until now so undo works).
  async cleanOrphans() {
    const live = new Set(this.meta.sizes.map((_, i) => 'p' + i));
    for(const t of this.meta.deletedMargins||[])live.add(t.page.id);
    for (const list of Object.values(this.meta.branches)) for (const b of list) live.add(b.id);
    for (const id of this.inked) if (!live.has(id)) { await db.del('ink', this.meta.id + '/' + id); this.inked.delete(id); }
  }

  destroy() {
    this.savePosition();
    this.flush();
    this.dead = true;
    clearTimeout(this.wheelT);clearTimeout(this.rightT);clearTimeout(this.shapeT); this.abort.abort(); this.ro?.disconnect();
    cancelAnimationFrame(this.raf); cancelAnimationFrame(this.anim); cancelAnimationFrame(this.fling);
    clearTimeout(this.settleT); clearTimeout(this.holdT);
    for (const v of this.views.values()) this.disposeView(v);
    this.views.clear();
    this.root.innerHTML = '';
  }

  /* ---------- geometry ---------- */
  layout() {
    const s = this.meta.sizes;
    this.top = new Float64Array(s.length + 1);
    let y = GAP, mw = 0;
    for (let i = 0; i < s.length; i++) {
      this.top[i] = y;
      if (!this.removed.has(i)) { y += s[i][1] + GAP; mw = Math.max(mw, s[i][0]); }
    }
    this.top[s.length] = y; this.height = y; this.maxW = mw;
  }
  branch(row) { return this.meta.branches[row] || []; }
  pageId(row, k) { return k === 0 ? 'p' + row : this.branch(row)[k - 1].id; }
  locate(id) {
    if (/^p\d+$/.test(id)) return this.removed.has(+id.slice(1)) ? null : { row: +id.slice(1), k: 0 };
    for (const [row, list] of Object.entries(this.meta.branches)) {
      const i = list.findIndex(b => b.id === id);
      if (i >= 0) return this.removed.has(+row) ? null : { row: +row, k: i + 1 };
    }
    return null;
  }
  label(id) {
    const l = this.locate(id); if (!l) return '';
    return this.hooks.pageLabel(l.row) + (l.k ? ` · Margin ${l.k}` : '');
  }
  stride(row) { return this.meta.sizes[row][0] + HGAP; }
  rect(row, k) {                          // screen rect in CSS px, snapped to whole device pixels
    const [w, h] = this.meta.sizes[row], z = this.z, d = this.dpr || 1;
    if(this.spread){
      const i=this.spreadIndex.get(row),pair=this.spreadRows.slice(i&~1,(i&~1)+2);
      const width=this.spreadSize(pair).w;
      const offset=i%2?this.meta.sizes[pair[0]][0]+16:0;
      return {x:this.vw/2-this.spreadX+(offset-width/2)*z,y:this.spreadTops[i>>1]-this.spreadY,w:w*z,h:h*z};
    }
    if(this.split && k){const scale=this.rightZ||z;return {x:(this.vw+this.divide)/2-w*scale/2-(this.rightX||0),y:this.marginTop(k)-(this.marginY||0)-(this.pullRow===row?this.pullDirection*Math.min(this.pullPx*.48,120):0),w:w*scale,h:h*scale}}
    if(this.split)return {x:this.divide/2-w*z/2-this.panX*z,y:(this.top[row]-this.y)*z,w:w*z,h:h*z};
    const x = this.vw / 2 + (-w / 2 - this.panX + k * this.stride(row) - (this.off.get(row) || 0)) * z;
    const snap = v => Math.round(v * d) / d;
    return { x: snap(x-(this.pullRow===row?Math.min(this.pullPx*.48,120):0)), y: snap((this.top[row] - this.y) * z), w: snap(w * z), h: snap(h * z) };
  }
  rowAt(docY) {
    let lo = 0, hi = this.meta.sizes.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (this.top[m] - GAP / 2 <= docY) lo = m; else hi = m - 1; }
    return this.liveRow(lo);
  }
  liveRow(row) {                          // the nearest page that hasn't been removed, looking forward first
    const n = this.meta.sizes.length;
    for (let i = row; i < n; i++) if (!this.removed.has(i)) return i;
    for (let i = row - 1; i >= 0; i--) if (!this.removed.has(i)) return i;
    return row;
  }
  removedBeside(row) {                    // removed pages directly before and after this one
    const out = [], n = this.meta.sizes.length;
    for (let i = row - 1; i >= 0 && this.removed.has(i); i--) out.push(i);
    for (let i = row + 1; i < n && this.removed.has(i); i++) out.push(i);
    return out;
  }
  setRemoved(rows, value) {
    for (const r of rows) value ? this.removed.add(r) : this.removed.delete(r);
    this.meta.removed = [...this.removed].sort((a, b) => a - b);
    this.clearSelection();
    this.layout(); this.clampY(); this.drawTicks();
    this.hooks.saveMeta(); this.hooks.onPages(); this.invalidate(true);
  }
  removePage(row) {
    if (this.meta.sizes.length - this.removed.size <= 1) return false;
    this.setRemoved([row], true);
    this.push({ removal: { rows: [row], value: true } });
    this.goTo(row);
    return true;
  }
  restorePages(rows) {
    if (!rows.length) return;
    this.setRemoved(rows, false);
    this.push({ removal: { rows, value: false } });
    this.goTo(Math.min(...rows));
  }
  current() {
    if(this.spread){const row=this.pair[this.rightActive?1:0]??this.pair[0];return {row,k:0,id:this.pageId(row,0)}}
    const row = this.rowAt(this.y + this.vh * 0.4 / this.z);
    if(this.split&&this.usingMargin&&this.pin){const loc=this.locate(this.pin);if(loc)return {...loc,id:this.pin}}
    const k = clamp(Math.round((this.off.get(row) || 0) / this.stride(row)), 0, this.branch(row).length);
    return { row, k, id: this.pageId(row, k) };
  }
  headingRow(){
    if(this.spread || (this.split && this.usingMargin))return this.current().row;
    let best=this.current().row,visible=0;
    const first=this.rowAt(this.y),last=this.rowAt(this.y+this.vh/this.z);
    for(let row=first;row<=last;row++){
      if(this.removed.has(row))continue;
      const r=this.rect(row,0),height=Math.min(this.vh,r.y+r.h)-Math.max(0,r.y);
      if(height>visible){best=row;visible=height}
    }
    return best;
  }
  pageAt(sx, sy) {
    if(this.spread){
      const i=this.spreadAt(this.spreadY+sy)*2;
      for(const row of this.spreadRows.slice(i,i+2)){
        const r=this.rect(row,0);
        if(sx>=r.x&&sx<=r.x+r.w&&sy>=r.y&&sy<=r.y+r.h)return {row,k:0,id:this.pageId(row,0),r};
      }
      return null;
    }
    if(this.split&&sx>=this.divide){
      const row=this.marginRow;
      if(row==null)return null;
      const k=this.marginIndex(this.marginY+sy);
      if(k>this.branch(row).length)return null;
      const r=this.rect(row,k);
      return sx>=r.x && sx<=r.x+r.w && sy>=r.y && sy<=r.y+r.h?{row,k,r,id:this.pageId(row,k)}:null;
    }
    const row = this.rowAt(this.y + sy / this.z);
    if (this.removed.has(row)) return null;
    for (let k = 0; k <= (this.split?0:this.branch(row).length); k++) {
      const r = this.rect(row, k);
      if (sx >= r.x && sx <= r.x + r.w && sy >= r.y && sy <= r.y + r.h) return { row, k, id: this.pageId(row, k), r };
    }
    return null;
  }
  toggleSplit(){
    const {row}=this.current();
    this.stopMotion();this.endPull();this.off.clear();
    clearTimeout(this.rightT);clearTimeout(this.wheelT);this.wheelX=null;this.wheelGesture=null;
    if(!this.split){this.split=true;this.showSpread(row,true);return}
    this.split=this.spread=this.rightActive=this.usingMargin=false;
    this.goTo(row);this.fitWidth();
  }
  spreadSize(pair){
    const [left,right]=pair.map(row=>this.meta.sizes[row]);
    return {w:left[0]+(right?16+right[0]:0),h:Math.max(left[1],right?.[1]||0)};
  }
  fitSpread(mode){
    const {w,h}=this.spreadSize(this.pair),width=(this.vw-24)/w;
    return Math.max(.01,mode==='width'?width:Math.min(width,(this.vh-24)/h));
  }
  panSpread(x){
    const room=Math.max(0,(this.spreadMaxWidth*this.z-this.vw+24)/2);
    this.spreadX=clamp(x,-room,room);
  }
  showSpread(row,reset=false){
    const live=this.meta.sizes.map((_,i)=>i).filter(i=>!this.removed.has(i));
    this.spreadRows=live;this.spreadIndex=new Map(live.map((r,i)=>[r,i]));
    const index=Math.max(0,live.indexOf(row)),start=index-index%2;
    this.pair=live.slice(start,start+2);this.spread=true;this.pin=null;
    this.rightActive=index%2===1;this.usingMargin=false;
    this.spreadX=0;this.panX=0;
    if(reset)this.fitMode='page';
    if(this.fitMode)this.z=this.fitSpread(this.fitMode);
    this.rightZ=this.z;
    this.layoutSpreads();this.spreadY=Math.max(0,this.spreadTops[start/2]-12);this.syncSpread();
    this.invalidate(true);
  }
  layoutSpreads(){
    this.spreadTops=[];this.spreadMaxWidth=0;let y=12;
    for(let i=0;i<this.spreadRows.length;i+=2){
      this.spreadTops.push(y);
      const {w,h}=this.spreadSize(this.spreadRows.slice(i,i+2));
      this.spreadMaxWidth=Math.max(this.spreadMaxWidth,w);y+=h*this.z+16;
    }
    this.spreadLimit=Math.max(0,y-this.vh);
  }
  spreadAt(y){
    let lo=0,hi=this.spreadTops.length-1;
    while(lo<hi){const mid=(lo+hi+1)>>1;if(this.spreadTops[mid]<=y)lo=mid;else hi=mid-1}
    return lo;
  }
  syncSpread(){
    this.spreadY=clamp(this.spreadY,0,this.spreadLimit);
    const i=this.spreadAt(this.spreadY+this.vh*.45)*2;
    this.pair=this.spreadRows.slice(i,i+2);
    this.y=this.top[this.pair[0]];
  }
  marginTop(k){return 12+(k-1)*(this.meta.sizes[this.marginRow][1]*this.rightZ+16)}
  marginIndex(y){return clamp(1+Math.floor((y-12)/(this.meta.sizes[this.marginRow][1]*this.rightZ+16)),1,this.branch(this.marginRow).length||1)}
  marginLimit(){return Math.max(0,this.marginTop(this.branch(this.marginRow).length+1)-this.vh)}
  turnSpread(dir){
    const edge=dir>0?this.pair.at(-1):this.pair[0];
    for(let row=edge+dir;row>=0&&row<this.meta.sizes.length;row+=dir){
      if(!this.removed.has(row)){this.showSpread(row);return}
    }
  }
  openMargins(row,k=1){
    const page=this.branch(row)[k-1];if(!page)return;
    const entering=this.spread||!this.pin;
    if(entering){this.spread=false;this.y=this.top[row]-12/this.z;this.clampY();this.rightFit='page';this.rightZ=this.fitFor(row,'page')}
    this.marginRow=row;this.pin=page.id;this.marginY=clamp(this.marginTop(k)-Math.max(12,(this.vh-this.meta.sizes[row][1]*this.rightZ)/2),0,this.marginLimit());this.rightX=0;
    this.rightActive=this.usingMargin=true;this.invalidate(true);
  }
  fitFor(row,mode){
    const [w,h]=this.meta.sizes[row],width=((this.split?(this.vw-this.divide):this.vw)-24)/w;
    return Math.max(.01,mode==='width'?width:Math.min(width,(this.vh-24)/h));
  }
  activeZoom(){return this.split&&this.rightActive?this.rightZ:this.z}
  fitActive(){
    if(this.spread){
      const mode=this.fitMode==='page'?'width':'page',row=this.current().row;
      this.fitMode=mode;this.showSpread(row);return;
    }
    if(!this.split)return this.fitWidth(this.fitMode==='page'?'width':'page');
    const right=this.rightActive,mode=(right?this.rightFit:this.fitMode)==='page'?'width':'page';
    this.zoomActive(right?this.fitFor(this.marginRow,mode):this.fitZoom(mode));
    if(right)this.rightFit=mode;else this.fitMode=mode;
  }
  zoomActive(z){this.zoomAt(z,(this.split&&!this.spread?(this.rightActive?(this.vw+this.divide)/2:this.divide/2):this.vw/2),this.vh/2)}
  scrollPane(dx,dy,right,gesture){
    this.rightActive=right;
    if(this.spread){
      this.panSpread(this.spreadX+dx);
      this.spreadY+=dy;this.syncSpread();
    }else if(right){
      this.usingMargin=true;
      const [w,h]=this.meta.sizes[this.marginRow],room=Math.max(0,(w*this.rightZ-(this.vw-this.divide)+24)/2);
      this.rightX=clamp((this.rightX||0)+dx,-room,room);
      const old=this.marginY;this.marginY=clamp(old+dy,0,this.marginLimit());
      gesture.travel=(gesture.travel||0)+dy-(this.marginY-old);
      this.pin=this.branch(this.marginRow)[this.marginIndex(this.marginY+this.vh*.45)-1]?.id;
      if(this.marginY!==old){gesture.travel=0;this.clearPull()}
      else if(dy && !gesture.inertia)this.showPull(this.marginRow,Math.abs(gesture.travel),dy<0?0:this.branch(this.marginRow).length);
    }else{this.usingMargin=false;this.scrollBy(dx,dy)}
    this.invalidate();
  }
  splitTarget(delta) {
    const row = this.marginRow;
    const pages = this.branch(row);
    const index = pages.findIndex(page => page.id === this.pin);
    const next = index + Math.sign(delta);
    return {row, pages, next, exists: next >= 0 && next < pages.length};
  }
  clearPull(){
    this.pullPx=0;this.pullRow=null;this.invalidate();
    this.pullStart=null;
    if(this.hint)this.hint.hidden=true;
  }
  endPull(){
    const done=!!this.gestureDone;
    this.gestureDone=false;
    this.clearPull();
    return done;
  }
  showPull(row,distance,k){
    if(!this.settings?.gesture || this.gestureDone)return;
    this.pullRow=row;this.pullDirection=k===0&&this.split?-1:1;this.pullPx=distance;this.invalidate();
    if(distance<30){if(this.hint)this.hint.hidden=true;return}
    const now=performance.now();
    this.pullStart??=now;
    this.pullPx=distance;
    this.hint??=el('div','hint-margin',this.root);
    this.hint.hidden=false;
    this.hint.textContent='+';
    this.hint.style.top=this.split?(this.pullDirection<0?'20px':'calc(100% - 52px)'):'45%';
    this.hint.style.right=this.split?(this.vw-this.divide)/2-16+'px':'18px';
    const progress=Math.min(1,distance/175,Math.max((now-this.pullStart)/220,distance/260));
    this.hint.style.setProperty('--progress',progress*360+'deg');
    if(progress>=1){
      this.gestureDone=true;
      this.clearPull();
      this.addSidePage(this.hooks.paper(),{row,k});
    }
  }
  pull(row,dx){this.showPull(row,Math.max(0,(this.pullPx||0)+dx),this.branch(row).length)}
  panLimit(row) { return Math.max(0, (this.meta.sizes[row][0] * this.z - this.vw + 40) / (2 * this.z)); }
  maxOff(row) { return this.branch(row).length * this.stride(row); }
  maxY() { return Math.max(0, this.height - (this.vh - 60) / this.z); }
  clampY() { this.y = clamp(this.y, 0, this.maxY()); }

  // Horizontal movement first pans a zoomed page, then slides along the row's side pages.
  moveX(row, d) {
    if(this.split){
      const room=Math.max(0,(this.meta.sizes[row][0]-this.divide/this.z)/2);
      this.panX=clamp(this.panX+d,-room,room);
      return;
    }
    if(this.gestureDone)return;
    if(this.pullPx && d<0)this.clearPull();
    const lim = this.panLimit(row);
    let off = this.off.get(row) || 0;
    this.panX = clamp(this.panX, -lim, lim);
    if (d > 0) {
      const a = off > 0 ? 0 : Math.min(d, lim - this.panX); this.panX += a; d -= a;
      const extra=Math.max(0,off+d-this.maxOff(row));
      if(extra&&this.dragPull){this.pull(row,extra*this.z);if(this.gestureDone)return}
      off=Math.min(this.maxOff(row),off+d);
    } else {
      const a = Math.max(d, -off); off += a; d -= a;
      this.panX = Math.max(-lim, this.panX + d);
    }
    if (off) this.off.set(row, off); else this.off.delete(row);
  }
  scrollBy(dx, dy, row) {
    if(dy)this.usingMargin=false;
    this.y += dy / this.z; this.clampY();
    if (dx) this.moveX(row ?? this.current().row, dx / this.z);
    this.invalidate();
  }
  zoomAt(z, sx = this.vw / 2, sy = this.vh / 2, fromX=sx, fromY=sy) {
    if(this.spread){
      const index=this.spreadAt(this.spreadY+fromY),old=this.z;
      const pageY=(this.spreadY+fromY-this.spreadTops[index])/old;
      const pageX=(this.spreadX+fromX-this.vw/2)/old;
      this.z=clamp(z,Math.min(MIN_Z,this.fitSpread('page')),Math.max(MAX_Z,this.fitSpread('width')));
      this.rightZ=this.z;this.fitMode=null;this.layoutSpreads();
      this.panSpread(pageX*this.z-sx+this.vw/2);
      this.spreadY=this.spreadTops[index]+pageY*this.z-sy;this.syncSpread();
      this.invalidate(true);return;
    }
    if(this.split){
      const right=sx>=this.divide;
      this.rightActive=right;this.usingMargin=!this.spread&&right;
      if(right){
        const row=this.marginRow;
        if(row==null)return;
        const old=this.rightZ,[w]=this.meta.sizes[row],r=this.rect(row,1);
        z=clamp(z,MIN_Z,Math.max(MAX_Z,this.fitFor(row,'width')));
        const room=Math.max(0,(w*z-(this.vw-this.divide)+24)/2);
        const x=clamp((right?(this.vw+this.divide)/2:this.divide/2)-w*z/2+(sx-r.x)*z/old-sx,-room,room);
        const sheet=this.marginIndex(this.marginY+sy),anchor=this.marginTop(sheet)-this.marginY;
        this.rightX=x;this.usingMargin=true;this.rightZ=z;this.rightFit=null;
        this.marginY=clamp(this.marginTop(sheet)+(sy-anchor)*z/old-sy,0,this.marginLimit());
        this.invalidate(true);return;
      }
    }
    this.fitMode=null;
    z = clamp(z, MIN_Z, Math.max(MAX_Z,this.fitZoom("width")));
    const row = this.rowAt(this.y + sy / this.z);
    const center=this.split?this.divide/2:this.vw/2;
    const docX = (sx - center) / this.z + this.panX;
    const docY = this.y + sy / this.z;
    this.z = z;
    this.y = docY - sy / z; this.clampY();
    const lim = this.panLimit(row);
    this.panX = clamp(docX - (sx - center) / z, -lim, lim);
    this.invalidate(true);
  }
  fitZoom(mode='page') {
    const [w,h]=this.meta.sizes[this.vh?this.current().row:0];
    const width=((this.split?this.divide:this.vw)-24)/w;
    return Math.max(.01,mode==='width'?width:Math.min(width,(this.vh-24)/h));
  }
  fitWidth(mode='page') {
    const {row,k}=this.current();
    const originalRow=this.rowAt(this.y+this.vh*.4/this.z);
    this.fitMode=mode;
    this.z=this.fitZoom(mode);
    this.panX=0;
    if(mode==='page'){
      this.y=this.top[this.split?originalRow:row]-12/this.z;
      this.clampY();
    }else this.clampY();
    if(!this.split)this.slideTo(row,k,false);
    this.invalidate(true);
  }

  tween(set, from, to, ms = 155) {
    cancelAnimationFrame(this.anim);
    const t0 = performance.now();
    const step = now => {
      const t = Math.min(1, (now - t0) / ms), e = 1 - (1 - t) ** 3;
      set(from + (to - from) * e); this.invalidate();
      if (t < 1) this.anim = requestAnimationFrame(step); else this.sliding = null;
    };
    this.anim = requestAnimationFrame(step);
  }
  slideTo(row, k, animate = true) {
    k = clamp(k, 0, this.branch(row).length);
    if(this.split){
      if(k)this.openMargins(row,k);
      else if(this.spread||!this.branch(this.marginRow).length)this.showSpread(row);
      else if(row===this.marginRow)this.openMargins(row,1);
      return;
    }
    const to = k * this.stride(row), from = this.off.get(row) || 0;
    this.panX=0;
    const set = v => { if (v > 0.01) this.off.set(row, v); else this.off.delete(row); };
    this.cancelSlide();
    if (animate) { this.sliding = { row, k }; this.tween(set, from, to); } else { cancelAnimationFrame(this.anim); set(to); this.invalidate(); }
  }
  goTo(row, k = 0, frac = 0) {
    row = this.liveRow(clamp(row, 0, this.meta.sizes.length - 1));
    this.stopMotion();
    if(this.split){
      if(k){this.openMargins(row,k);return}
      if(this.spread){this.showSpread(row);return}
      this.rightActive=this.usingMargin=false;
      this.y=this.top[row]-12/this.z+frac*this.meta.sizes[row][1];this.clampY();this.invalidate(true);return;
    }
    this.y = this.top[row] - GAP / 2 + frac * this.meta.sizes[row][1];
    this.clampY();
    // A short last page may not reach the top; the viewport centre test still has to land on it.
    this.slideTo(row, k, false);
    this.invalidate(true);
  }
  goToId(id) { const l = this.locate(id); if (l) this.goTo(l.row, l.k); }
  // Repeated presses count from where the current slide is heading, not from where it is mid-way.
  step(dir) { if(this.spread)return this.turnSpread(dir);if(this.split){const t=this.splitTarget(dir);if(t.exists)this.slideTo(t.row,t.next+1);return}const c = this.current(); this.slideTo(c.row, (this.sliding?.row === c.row ? this.sliding.k : c.k) + dir); }
  cancelSlide() { this.sliding = null; }
  stopMotion() { cancelAnimationFrame(this.fling); cancelAnimationFrame(this.anim); this.cancelSlide(); }
  snapRow(row, from, vx = 0) {            // settle on a whole page when the page fits the window
    if (!this.branch(row).length) return;
    const s = this.stride(row), pos = (this.off.get(row) || 0) / s;
    let k = Math.round(pos);
    if (Math.abs(vx) > 0.35) k = vx > 0 ? Math.ceil(pos) : Math.floor(pos);
    else if (from != null && Math.abs(pos - from) > 0.10 && k === from) k = from + Math.sign(pos - from);
    this.slideTo(row, k);
  }

  /* ---------- drawing the DOM ---------- */
  resize() {
    const changed=this.vw!==this.root.clientWidth||this.vh!==this.root.clientHeight;
    this.vw = this.root.clientWidth; this.vh = this.root.clientHeight;
    if(changed && this.vw && this.vh){
      if(this.spread){const row=this.current().row,i=this.spreadIndex.get(row)>>1,offset=this.spreadY-this.spreadTops[i];this.showSpread(row);this.spreadY=this.spreadTops[i]+offset;this.syncSpread()}
      else if(this.fitMode)this.fitWidth(this.fitMode);
      if(this.split&&!this.spread&&this.rightFit)this.rightZ=this.fitFor(this.marginRow,this.rightFit);
    }
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.wet.width = Math.round(this.vw * this.dpr); this.wet.height = Math.round(this.vh * this.dpr);
  }
  invalidate(settle) {
    if (this.dead) return;
    this.raf ||= requestAnimationFrame(() => { this.raf = 0; this.update(); });
    clearTimeout(this.settleT);
    this.settleT = setTimeout(() => { this.update(); this.sharpen(); this.savePosition(); }, settle ? 60 : 140);
  }
  update() {
    if (this.dead || !this.vw) return;
    const first = this.rowAt(this.y - 300 / this.z), last = this.rowAt(this.y + (this.vh + 300) / this.z);
    const want = new Set();
    this.root.classList.toggle('view-split',!!this.split&&!this.spread);
    this.divider.hidden=this.closeMargins.hidden=!this.split||this.spread;
    this.root.style.setProperty('--divide',this.divide+'px');
    const rows=this.spread?this.spreadRows.slice(this.spreadAt(this.spreadY-200)*2,(1+this.spreadAt(this.spreadY+this.vh+200))*2):Array.from({length:last-first+1},(_,i)=>first+i);
    let pin=this.split&&this.pin&&this.locate(this.pin);
    if(this.split&&!this.spread&&!pin){this.pin=this.branch(this.marginRow)[0]?.id;pin=this.pin&&this.locate(this.pin)}
    if(pin&&!rows.includes(pin.row))rows.push(pin.row);
    for (const row of rows) {
      if (this.removed.has(row)) continue;
      const n = this.branch(row).length;
      for (let k = 0; k <= n; k++) {
        if(this.spread&&k)continue;
        if(this.split&&!this.spread&&(k?row!==this.marginRow:row<first||row>last))continue;
        const r = this.rect(row, k);
        if (r.y>this.vh+220 || r.y+r.h< -220 || r.x > this.vw + 200 || r.x + r.w < -200) continue;
        const id = this.pageId(row, k);
        want.add(id);
        let v = this.views.get(id);
        if (!v) v = this.makeView(id, row, k);
        v.row = row; v.k = k; v.used = performance.now();
        if (!v.el.isConnected) this.pagesEl.appendChild(v.el);
        const st = v.el.style;
        const right=this.spread?this.spreadIndex.get(row)%2===1:!!k;
        st.clipPath=this.split&&!this.spread?'inset(0 '+(right?0:Math.max(0,r.x+r.w-this.divide))+'px 0 '+(right?Math.max(0,this.divide-r.x):0)+'px)':'';
        st.transform = `translate(${r.x}px,${r.y}px)`; st.width = r.w + 'px'; st.height = r.h + 'px';
        v.text?.style.setProperty('--scale-factor', r.w / this.meta.sizes[row][0]);
        v.ribbon.hidden = !this.hooks.isBookmarked(id);
        if(v.branchTab){
          v.branchTab.hidden=!(this.spread&&n);
          if(!v.branchTab.hidden){if(v.branchTab.parentNode!==this.pagesEl)this.pagesEl.appendChild(v.branchTab);v.branchTab.style.left=(right?r.x-27:r.x+r.w)+'px';v.branchTab.style.top=r.y+24+'px'}
        }
        if(v.trash)v.trash.hidden=!this.emptyMargin(v);
        if (v.drawnZ == null) this.renderView(v);
      }
    }
    const idle = [];
    for (const [id, v] of this.views) if (!want.has(id)) { v.branchTab?.remove();v.el.remove(); idle.push([id, v]); }
    idle.sort((a, b) => b[1].used - a[1].used);
    for (const [id, v] of idle.slice(KEEP_VIEWS)) { this.disposeView(v); this.views.delete(id); }
    const maxY = Math.max(1, this.maxY());
    const trackHeight=this.spread?this.spreadLimit+this.vh:this.height*this.z;
    const th=clamp(this.vh*this.vh/trackHeight,36,this.vh);
    const progress=this.spread?this.spreadY/Math.max(1,this.spreadLimit):this.y/maxY;
    this.thumb.style.height = th + 'px';
    this.thumb.style.transform = `translateY(${progress * (this.vh - th)}px)`;
    this.drawSelection();
    this.hooks.onView(this.current());
  }
  drawTicks() {
    this.ticks.innerHTML = '';
    for(const row of this.searchRows||[]){const tick=el('i','search-tick',this.ticks);tick.style.top=(this.spread?this.spreadTops[this.spreadIndex.get(row)>>1]/(this.spreadLimit+this.vh):this.top[row]/this.height)*100+'%'}
    for (const b of this.meta.bookmarks) {
      const l = this.locate(b.pageId); if (!l) continue;
      el('i', '', this.ticks).style.top = (this.top[l.row] / this.height * 100) + '%';
    }
  }

  makeView(id, row, k) {
    const v = { id, row, k, drawnZ: null };
    v.el = el('div', 'page' + (k ? ' side' : ''));
    v.surface=el('div','paper-surface',v.el);
    v.base=el('canvas','base',v.surface);
    v.gold=el('canvas','gold',v.el);
    v.hl = el('canvas', 'hl', v.surface);
    v.marks = el('div', 'marks', v.surface);
    v.pen = el('canvas', 'ink', v.surface);
    v.ribbon = el('div', 'ribbon', v.el);
    if(!k){
      v.branchTab=el('button','branch-tab ui',v.el);v.branchTab.innerHTML='<svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6zM14 3v5h4"/></svg>';v.branchTab.title='Open Margins';v.branchTab.setAttribute('aria-label','Open Margins');v.branchTab.hidden=true;
      v.branchTab.onclick=()=>this.openMargins(row);
    }
    if(k){
      v.trash=el('button','margin-trash icon ui',v.el);
      v.trash.hidden=true;
      v.trash.title='Delete empty Margin';
      v.trash.setAttribute('aria-label',v.trash.title);
      v.trash.innerHTML='<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M7 7l1 14h8l1-14M10 10v7m4-7v7"/></svg>';
      v.trash.onclick=()=>{if(this.emptyMargin(v))this.deleteSidePage(v.row,v.k)};
    }
    this.views.set(id, v);
    this.loadInk(id).then(() => { if (this.views.get(id) === v) this.redrawInk(v); });
    return v;
  }
  emptyMargin(v) {
    const page=this.branch(v.row)[v.k-1];
    return page?.id===v.id && !page.clip && !page.clips?.length && this.ink.get(v.id)?.length===0
      && !(this.action?.id===v.id && this.action.type==='draw');
  }
  disposeView(v) {
    v.task?.cancel(); v.textTask?.cancel(); v.gone = true;
    for (const c of [v.base, v.hl,v.gold,v.pen]) { c.width = c.height = 0; }
    v.branchTab?.remove();v.el.remove();
  }
  pageZoom(row,k){return this.split&&(this.spread?this.spreadIndex.get(row)%2===1:k>0)?this.rightZ:this.z}
  pixelScale(row,k) {
    const [w, h] = this.meta.sizes[row];
    return Math.min(this.pageZoom(row,k) * this.dpr, Math.sqrt(MAX_PIXELS / (w * h)));
  }
  sharpen() {                              // re-rasterise after zoom changes
    for (const v of this.views.values()) {
      if (!v.el.isConnected) continue;
      if (v.drawnZ != null && Math.abs(this.pixelScale(v.row,v.k) / v.drawnZ - 1) > 0.02) { this.renderView(v); this.redrawInk(v); }
      if (this.searchMarks && v.markKey !== this.searchMarks.key) this.drawMarks(v);
      if (!v.text && !v.k) this.makeTextLayer(v);        // lets the mouse select text
    }
  }
  paintPaper(ctx, w, h, s, paper) {
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w * s, h * s);
    ctx.save(); ctx.scale(s, s);
    ctx.strokeStyle = '#d8dee6'; ctx.fillStyle = '#c3cad3'; ctx.lineWidth = 0.6; ctx.beginPath();
    if (paper === 'lined') for (const y of paperGuides(h,17)) { ctx.moveTo(0, y); ctx.lineTo(w, y); }
    if (paper === 'grid') {
      for (const y of paperGuides(h,18)) { ctx.moveTo(0, y); ctx.lineTo(w, y); }
      for (const x of paperGuides(w,18)) { ctx.moveTo(x, 0); ctx.lineTo(x, h); }
    }
    ctx.stroke();
    if (paper === 'dots') for (const y of paperGuides(h,18)) for (const x of paperGuides(w,18)) ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
    ctx.restore();
  }
  async drawClips(ctx,page,s,valid=()=>true){
    for(const clip of [page.clip,...(page.clips||[])].filter(Boolean)){
      const image=new Image();image.src=clip.src;await image.decode();if(!valid())return;
      ctx.drawImage(image,(clip.x??20)*s,(clip.y??20)*s,clip.w*s,clip.h*s);
    }
  }
  renderView(v) {
    const s = this.pixelScale(v.row,v.k), [w, h] = this.meta.sizes[v.row];
    v.drawnZ = s;
    if (v.k) {
      v.base.width = Math.round(w * s); v.base.height = Math.round(h * s);
      this.paintPaper(v.base.getContext('2d'), w, h, s, this.branch(v.row)[v.k - 1].paper);
      const page=this.branch(v.row)[v.k-1], ticket=v.paperTicket=(v.paperTicket||0)+1;
      this.drawClips(v.base.getContext('2d'),page,s,()=>!v.gone&&ticket===v.paperTicket).catch(console.warn);
      return;
    }
    this.queue ||= new Set();
    this.queue.add(v);
    this.pump();
  }
  async pump() {                            // one PDF page at a time, nearest to the middle of the screen first
    if (this.pumping) return;
    this.pumping = true;
    while (this.queue.size && !this.dead) {
      const mid = this.rowAt(this.y + this.vh / 2 / this.z);
      let v = null;
      for (const c of this.queue) if (!v || Math.abs(c.row - mid) < Math.abs(v.row - mid)) v = c;
      this.queue.delete(v);
      if (v.gone || !v.el.isConnected) { v.drawnZ = null; continue; }
      try {
        const page = await this.pdf.getPage(v.row + 1);
        const s = v.drawnZ, viewport = page.getViewport({ scale: s });
        const c = document.createElement('canvas');   // draw off-screen so the old image stays up meanwhile
        c.width = Math.round(viewport.width); c.height = Math.round(viewport.height);
        v.task = page.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport });
        await v.task.promise;
        if (!v.gone) {
          v.base.width = c.width; v.base.height = c.height;
          v.base.getContext('2d').drawImage(c, 0, 0);
        }
        c.width = c.height = 0;
      } catch (e) {
        if (e?.name !== 'RenderingCancelledException') console.error(e);
        v.drawnZ = null;
      }
    }
    this.pumping = false;
  }

  /* ---------- ink storage ---------- */
  loadInk(id) {
    if (this.ink.has(id)) return Promise.resolve(this.ink.get(id));
    if (!this.loading.has(id)) {
      const p = (this.inked.has(id) ? db.get('ink', this.meta.id + '/' + id) : Promise.resolve([]))
        .then(list => { if (!this.ink.has(id)) this.ink.set(id, list || []); this.loading.delete(id); return this.ink.get(id); });
      this.loading.set(id, p);
    }
    return this.loading.get(id);
  }
  markDirty(id) {
    this.dirty.add(id); this.inked.add(id);
    clearTimeout(this.saveT);
    this.saveT = setTimeout(() => this.flush(), 350);
  }
  flush() {
    clearTimeout(this.saveT);
    const jobs = [...this.dirty].map(id => db.put('ink', this.meta.id + '/' + id, this.ink.get(id))
      .catch(e => { this.dirty.add(id); this.hooks.error('Could not save your ink. Check free disk space.', e); }));
    this.dirty.clear();
    return Promise.all(jobs);
  }
  savePosition() {
    if (this.dead || !this.vh) return;
    const row = this.spread?this.current().row:this.rowAt(this.y + GAP);
    this.meta.last = { row, frac: clamp((this.y - this.top[row] + GAP / 2) / this.meta.sizes[row][1], 0, 1) };
    this.hooks.saveMeta();
  }

  sizeLayer(c, v) {
    const s = this.pixelScale(v.row,v.k), [w, h] = this.meta.sizes[v.row];
    c.width = Math.round(w * s); c.height = Math.round(h * s);
    const ctx = c.getContext('2d'); ctx.setTransform(c.width / w, 0, 0, c.height / h, 0, 0);
    return ctx;
  }
  inkLayer(s){
    if(s.t!=='hl')return 'pen';
    return document.documentElement.dataset.dim==='on' && /^#(?:ffde00|ffd93d|ffff00)$/i.test(s.c)?'gold':'hl';
  }
  redrawInk(v, hidden = this.action?.hidden || null) {
    const list = this.ink.get(v.id); if (!list || v.gone) return;
    if(v.trash)v.trash.hidden=!this.emptyMargin(v);
    for (const [canvas, type] of [[v.hl,'hl'],[v.gold,'gold'],[v.pen,'pen']]) {
      const mine = list.filter(s => this.inkLayer(s) === type && !hidden?.has(s));
      if (!mine.length) { canvas.width = canvas.height = 0; continue; }
      const ctx = this.sizeLayer(canvas, v);
      for (const s of mine) drawStroke(ctx, s, 1);
    }
  }
  // After erasing, repaint just the damaged patch instead of every stroke on a dense page.
  repair(v, gone) {
    const list = this.ink.get(v.id); if (!list || v.gone || !gone.length) return;
    const box = unionBox(gone);
    for (const [canvas, type] of [[v.hl,'hl'],[v.gold,'gold'],[v.pen,'pen']]) {
      if (!canvas.width || !gone.some(s => this.inkLayer(s) === type)) continue;
      const ctx = canvas.getContext('2d'), { a: k, d: j } = ctx.getTransform();
      const x0 = Math.floor(box[0] * k) - 2, y0 = Math.floor(box[1] * j) - 2;
      const x1 = Math.ceil(box[2] * k) + 2, y1 = Math.ceil(box[3] * j) + 2;
      ctx.save();
      ctx.beginPath(); ctx.rect(x0 / k, y0 / j, (x1 - x0) / k, (y1 - y0) / j); ctx.clip();
      ctx.clearRect(x0 / k, y0 / j, (x1 - x0) / k, (y1 - y0) / j);
      for (const s of list) {
        const b = s.bb;
        if (this.inkLayer(s) === type && b[2] * k >= x0 && b[0] * k <= x1 && b[3] * j >= y0 && b[1] * j <= y1) drawStroke(ctx, s, 1);
      }
      ctx.restore();
    }
  }
  appendInk(id, s) {                       // cheap path for a freshly finished stroke
    const v = this.views.get(id); if (!v) return;
    const c=v[this.inkLayer(s)];
    if (!c.width) return this.redrawInk(v);
    drawStroke(c.getContext('2d'), s, 1);
  }

  /* ---------- edits and undo ---------- */
  // change = {id, add:[strokes], remove:[strokes]}
  apply(changes, record = true) {
    const done = [];
    for (const ch of changes) {
      const list = this.ink.get(ch.id);
      const gone = new Set(ch.remove || []);
      const removedAt = [];
      list.forEach((s, i) => { if (gone.has(s)) removedAt.push([i, s]); });
      let next = gone.size ? list.filter(s => !gone.has(s)) : list;
      if (ch.insertAt) { next = next.slice(); for (const [i, s] of ch.insertAt) next.splice(i, 0, s); }
      if (ch.add) next.push(...ch.add);
      this.ink.set(ch.id, next); this.markDirty(ch.id);
      done.push({ id: ch.id, add: [...(ch.add || []), ...(ch.insertAt || []).map(a => a[1])], removedAt });
    }
    if (record) this.push({ ink: done });
    return done;
  }
  push(op) { this.undoStack.push(op); if (this.undoStack.length > 300) this.undoStack.shift(); this.redoStack.length = 0; this.hooks.onHistory(); }
  async replay(from, to) {
    const op = from.pop(); if (!op) return;
    this.clearSelection();
    if (op.removal) {
      const { rows, value } = op.removal;
      this.setRemoved(rows, !value);
      to.push({ removal: { rows, value: !value } });
      this.goTo(Math.min(...rows));
    } else if (op.pages) {
      const { row, before, after, k } = op.pages;
      this.setBranch(row, before);
      to.push({ pages: { row, before: after, after: before, k } });
      this.goTo(row, Math.min(k, before.length));
    } else {
      for (const c of op.ink) await this.loadInk(c.id);
      const inverse = this.apply(op.ink.map(c => ({ id: c.id, remove: c.add, insertAt: c.removedAt })), false);
      to.push({ ink: inverse });
      for (const c of inverse) { const v = this.views.get(c.id); if (v) this.redrawInk(v); }
      const l = this.locate(op.ink[0].id);   // bring the change into view if it is off screen
      if (l && !this.views.get(op.ink[0].id)?.el.isConnected) this.goTo(l.row, l.k);
    }
    this.hooks.onHistory();
  }
  undo() { return this.replay(this.undoStack, this.redoStack); }
  redo() { return this.replay(this.redoStack, this.undoStack); }

  /* ---------- side pages ---------- */
  setBranch(row, list) {
    const deleted=this.meta.deletedMargins||=[],previous=this.branch(row);
    for(const [index,page] of previous.entries())if(!list.some(p=>p.id===page.id)&&!deleted.some(t=>t.page.id===page.id))deleted.push({row,index,page});
    this.meta.deletedMargins=deleted.filter(t=>!list.some(p=>p.id===t.page.id));
    if (list.length) this.meta.branches[row] = list; else delete this.meta.branches[row];
    for (const b of list) { const v = this.views.get(b.id); if (v) v.drawnZ = null; }
    this.hooks.saveMeta(); this.hooks.onPages(); this.invalidate(true);
  }
  startClip(row){
    const view=this.views.get('p'+row);if(!view?.base.width||!view.el.isConnected){this.hooks.toast('Open the source page to clip it.');return}
    this.hooks.toast('Drag to capture a clip. Escape cancels.',3200);
    if(this.clipping||!this.settings.clip)return;
    this.root.classList.add("clipping");this.clipping=true;const box=el('div','clip-box',this.root);box.hidden=true;const ac=new AbortController(),opt={capture:true,signal:ac.signal};
    const cancel=()=>{ac.abort();box.remove();this.root.classList.remove("clipping");this.clipping=false};this.abort.signal.addEventListener('abort',cancel,{once:true,signal:ac.signal});
    window.addEventListener('keydown',e=>{if(e.key==='Escape')cancel()},opt);let start,pid,end;
    const point=e=>{const r=view.el.getBoundingClientRect();return [clamp((e.clientX-r.left)/r.width,0,1),clamp((e.clientY-r.top)/r.height,0,1)]};
    this.root.addEventListener('pointerdown',e=>{if(pid!=null)return;e.stopImmediatePropagation();e.preventDefault();pid=e.pointerId;this.root.setPointerCapture(pid);start=end=point(e)},opt);
    this.root.addEventListener('pointermove',e=>{if(e.pointerId!==pid)return;e.stopImmediatePropagation();end=point(e);const r=view.el.getBoundingClientRect(),b=this.root.getBoundingClientRect();Object.assign(box.style,{left:r.left-b.left+Math.min(start[0],end[0])*r.width+'px',top:r.top-b.top+Math.min(start[1],end[1])*r.height+'px',width:Math.abs(start[0]-end[0])*r.width+'px',height:Math.abs(start[1]-end[1])*r.height+'px'});box.hidden=false},opt);
    this.root.addEventListener('pointercancel',cancel,opt);
    this.root.addEventListener('pointerup',e=>{if(e.pointerId!==pid)return;e.stopImmediatePropagation();end=point(e);cancel();const [w,h]=this.meta.sizes[row],dx=Math.abs(end[0]-start[0]),dy=Math.abs(end[1]-start[1]);if(dx*w<4||dy*h<4)return;const c=document.createElement('canvas'),b=view.base;c.width=Math.max(1,Math.round(dx*b.width));c.height=Math.max(1,Math.round(dy*b.height));c.getContext('2d').drawImage(b,Math.min(start[0],end[0])*b.width,Math.min(start[1],end[1])*b.height,c.width,c.height,0,0,c.width,c.height);const scale=Math.min(1,(w-40)/(dx*w),(h-40)/(dy*h));this.meta.pendingClip=this.pendingClip={src:c.toDataURL('image/png'),w:dx*w*scale,h:dy*h*scale};this.hooks.saveMeta();this.hooks.toast('Clip ready. Tap a Margin with the pen to place it, or use Paste clip.')},opt)
  }
  placeClip(hit,sx,sy){
    if(!this.pendingClip||!hit?.k||!this.settings.clip)return false;
    const {row,k}=hit,page=this.branch(row)[k-1],r=this.rect(row,k),[w,h]=this.meta.sizes[row];
    const clip={...this.pendingClip},scale=Math.min(1,w/clip.w,h/clip.h);
    clip.w*=scale;clip.h*=scale;
    clip.x=clamp(sx==null?(w-clip.w)/2:(sx-r.x)*w/r.w,0,w-clip.w);
    clip.y=clamp(sy==null?(h-clip.h)/2:(sy-r.y)*h/r.h,0,h-clip.h);
    const before=this.branch(row),after=before.map(p=>p===page?{...p,clips:[...(p.clips||[]),clip]}:p);
    this.setBranch(row,after);this.push({pages:{row,before,after,k}});
    delete this.meta.pendingClip;this.pendingClip=null;this.hooks.saveMeta();return true;
  }
  addSidePage(paper, at = this.current()) {
    const { row, k } = at;
    const before = this.branch(row), after = before.slice();
    after.splice(k, 0, { id: uid(), paper });
    this.clearSelection();
    this.setBranch(row, after);
    this.push({ pages: { row, before, after, k } });
    if(!this.split){this.y=this.top[row]+this.meta.sizes[row][1]/2-this.vh/(2*this.z);this.clampY()}
    else{this.rightFit='page';this.rightZ=this.fitFor(row,'page')}
    this.slideTo(row,k+1,true);
    return after[k];
  }
  deleteSidePage(row, k) {
    if (!k) return;
    const before = this.branch(row), after = before.filter((_, i) => i !== k - 1);
    this.clearSelection();
    this.setBranch(row, after);
    this.push({ pages: { row, before, after, k } });
    this.slideTo(row, k - 1);
  }
  setPaper(paper, row, k) {
    if (!k) return;
    const before = this.branch(row), after = before.map((b, i) => i === k - 1 ? { ...b, paper } : b);
    this.setBranch(row, after);
    this.push({ pages: { row, before, after, k } });
  }

  /* ---------- selection ---------- */
  select(pageId, strokes) {
    this.sel = strokes.length ? { id: pageId, strokes, box: unionBox(strokes) } : null;
    this.drawSelection(); this.showSelMenu();
  }
  clearSelection() { this.sel = null; this.selBox.hidden = true; this.selMenu.hidden = true; }
  selRect(dx = 0, dy = 0) {
    if (!this.sel) return null;
    const l = this.locate(this.sel.id); if (!l) return null;
    const r = this.rect(l.row, l.k), [x0, y0, x1, y1] = this.sel.box, z = this.pageZoom(l.row,l.k);
    return { x: r.x + (x0 + dx) * z, y: r.y + (y0 + dy) * z, w: (x1 - x0) * z, h: (y1 - y0) * z };
  }
  drawSelection() {
    if (this.action?.type === 'move') return;
    const s = this.selRect();
    if (!s) { this.selBox.hidden = true; if (!this.pasteAt) this.selMenu.hidden = true; return; }
    this.selBox.hidden = false;
    Object.assign(this.selBox.style, { left: s.x + 'px', top: s.y + 'px', width: s.w + 'px', height: s.h + 'px' });
    if (!this.selMenu.hidden) this.placeMenu(s.x + s.w / 2, s.y, s.y + s.h);
  }
  placeMenu(cx, top, bottom) {
    const m = this.selMenu, w = m.offsetWidth, h = m.offsetHeight;
    let y = top - h - 10; if (y < 8) y = bottom + 10;
    m.style.left = clamp(cx - w / 2, 8, this.vw - w - 8) + 'px';
    m.style.top = clamp(y, 8, this.vh - h - 8) + 'px';
  }
  menu(items) {
    this.selMenu.innerHTML = '';
    for (const [text, fn] of items) { const b = el('button', '', this.selMenu); b.textContent = text; b.onclick = fn; }
    this.selMenu.hidden = false;
  }
  showSelMenu() {
    this.pasteAt = null;
    if (!this.sel) { this.selMenu.hidden = true; return; }
    this.menu([
      ['Copy', () => { this.copy(); this.hooks.toast('Copied. Tap the side button on empty space to paste.'); this.clearSelection(); }],
      ['Duplicate', () => this.duplicate()],
      ['Delete', () => this.deleteSelection()],
    ]);
    this.drawSelection();
  }
  showPasteMenu(sx, sy) {
    if (!this.clipboard) return;
    this.pasteAt = { sx, sy };
    this.menu([['Paste', () => { this.paste(sx, sy); }]]);
    this.placeMenu(sx, sy, sy);
  }
  copy() { if (this.sel) this.clipboard = { strokes: this.sel.strokes.slice(), box: this.sel.box }; }
  async paste(sx, sy) {
    if (!this.clipboard) return;
    this.pasteAt = null; this.selMenu.hidden = true;
    if (sx == null) { sx = this.vw / 2; sy = this.vh / 2; }
    let hit = this.pageAt(sx, sy);
    if (!hit) { const c = this.current(); hit = { ...c, r: this.rect(c.row, c.k) }; sx = hit.r.x + hit.r.w / 2; sy = hit.r.y + hit.r.h / 2; }
    await this.loadInk(hit.id);
    const [x0, y0, x1, y1] = this.clipboard.box, [w, h] = this.meta.sizes[hit.row];
    const px = clamp((sx - hit.r.x) / this.pageZoom(hit.row,hit.k) - (x1 - x0) / 2, 0, Math.max(0, w - (x1 - x0)));
    const py = clamp((sy - hit.r.y) / this.pageZoom(hit.row,hit.k) - (y1 - y0) / 2, 0, Math.max(0, h - (y1 - y0)));
    const add = this.clipboard.strokes.map(s => translate(s, px - x0, py - y0));
    this.apply([{ id: hit.id, add }]);
    const v = this.views.get(hit.id); if (v) this.redrawInk(v);
    this.select(hit.id, add);
  }
  duplicate() {
    if (!this.sel) return;
    const add = this.sel.strokes.map(s => translate(s, 14, 14)), id = this.sel.id;
    this.apply([{ id, add }]);
    const v = this.views.get(id); if (v) this.redrawInk(v);
    this.select(id, add);
  }
  deleteSelection() {
    if (!this.sel) return;
    const { id, strokes } = this.sel;
    this.apply([{ id, remove: strokes }]);
    this.clearSelection();
    const v = this.views.get(id); if (v) this.redrawInk(v);
  }

  /* ---------- input ---------- */
  setTool(t) {
    this.tool = t;
    this.root.dataset.tool = t;
    if (t !== 'lasso') this.clearSelection();
    this.updateCursor();
  }
  // The pen gets a small dot in the current ink colour; the mouse keeps ordinary cursors.
  updateCursor() {
    const dark = document.documentElement.dataset.dim === 'on';
    let fill = dark ? '%23ddd' : '%23333', ring = false, r = 2.5;
    if (this.style[this.tool]) {
      const c = this.style[this.tool].c;
      fill = dark && c === '#1f1f1f' ? '%23e6e6e6' : c.replace('#', '%23');
      if (this.tool === 'hl') r = 4;
    } else if (this.tool === 'eraser') { ring = true; r = 6; }
    const halo = dark ? '%23000' : '%23fff', edge = dark ? '%23ccc' : '%23555';
    const dot = this.tool==='hl'?`<ellipse cx='10' cy='10' rx='4.2' ry='7.2' fill='${fill}' fill-opacity='.35' stroke='${edge}' stroke-opacity='.65'/>`:ring
      ? `<circle cx='10' cy='10' r='${r}' fill='none' stroke='${edge}' stroke-width='1.2'/>`
      : `<circle cx='10' cy='10' r='${r + 0.8}' fill='${halo}' fill-opacity='.8'/><circle cx='10' cy='10' r='${r}' fill='${fill}'/>`;
    this.root.style.setProperty('--pen-cursor', `url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'>${dot}</svg>") 10 10, crosshair`);
  }
  showEraser(e,on){
    this.eraserPointer.hidden=!on;
    if(on){const [x,y]=this.local(e);this.eraserPointer.style.transform='translate('+x+'px,'+y+'px)'}
  }
  pointerKind(type) {
    this.lastType = type;
    this.root.classList.toggle('mouse', type === 'mouse');
    if (type !== 'mouse') this.root.classList.remove('link');
  }
  local(e) { const b = this.bounds; return [e.clientX - b.left, e.clientY - b.top]; }
  penIsNear() { return this.action?.pen || performance.now() - this.penSeen < 350; }

  bind() {
    const o = { signal: this.abort.signal }, R = this.root;
    R.addEventListener('pointerdown', e => this.down(e), o);
    R.addEventListener('pointermove', e => this.move(e), o);
    R.addEventListener('pointerup', e => this.up(e), o);
    R.addEventListener('pointercancel', e => this.up(e), o);
    // Right click (mouse or touchpad) opens the page menu. The pen's side button is for selecting ink.
    R.addEventListener('contextmenu', e => {
      e.preventDefault();
      const type = e.pointerType || this.lastType;
      if (type !== 'mouse' || this.penIsNear() || e.target.closest('.ui')) return;
      this.bounds = R.getBoundingClientRect();
      this.openPageMenu(...this.local(e));
    }, o);
    R.addEventListener('pointerover', e => this.pointerKind(e.pointerType), o);
    R.addEventListener('pointerleave',()=>{this.eraserPointer.hidden=true},o);
    R.addEventListener('dragstart', e => e.preventDefault(), o);
    R.addEventListener('wheel', e => {
      if (e.target.closest('.panel')) return;
      e.preventDefault(); this.stopMotion(); this.bounds = R.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 40 : 1, [sx, sy] = this.local(e);
      if (e.ctrlKey) return this.zoomAt((this.split&&sx>=this.divide?this.rightZ:this.z) * Math.exp(-clamp(e.deltaY * unit, -60, 60) * 0.006), sx, sy);
      let dx = e.deltaX * unit, dy = e.deltaY * unit;
      if (e.shiftKey && !dx) { dx = dy; dy = 0; }
      const row = this.rowAt(this.y + sy / this.z);
      const horizontal = Math.abs(dx) > Math.abs(dy);
      if(this.split){
        this.wheelGesture??={};
        this.scrollPane(dx,dy,sx>=this.divide,this.wheelGesture);
        clearTimeout(this.rightT);this.rightT=setTimeout(()=>{this.endPull();this.wheelGesture=null},170);
        return;
      }
      if (horizontal) {
        if (!this.wheelX) this.wheelX = { row, from: Math.round((this.off.get(row) || 0) / this.stride(row)) };
        this.dragPull=true;this.scrollBy(dx, 0, this.wheelX.row);this.dragPull=false;
        clearTimeout(this.wheelT);
        this.wheelT = setTimeout(() => { const w = this.wheelX; this.wheelX = null; if(!this.dead&&!this.endPull(w.row))this.snapRow(w.row, w.from); }, 65);
      } else this.scrollBy(0, dy);
    }, { ...o, passive: false });

    const scrub = e => {
      const b = this.track.getBoundingClientRect(), f = clamp((e.clientY - b.top) / b.height, 0, 1);
      this.y = f * this.maxY();
      if(this.spread){this.spreadY=f*this.spreadLimit;this.syncSpread()}
      this.bubble.textContent = this.hooks.pageLabel(this.current().row);
      this.bubble.style.top = clamp(e.clientY - b.top - 14, 0, b.height - 28) + 'px';
      this.invalidate();
    };
    this.track.addEventListener('pointerdown', e => { this.stopMotion(); this.track.setPointerCapture(e.pointerId); this.track.classList.add('on'); scrub(e); }, o);
    this.track.addEventListener('pointermove', e => { if (this.track.classList.contains('on')) scrub(e); }, o);
    for (const t of ['pointerup', 'pointercancel']) this.track.addEventListener(t, () => this.track.classList.remove('on'), o);
    addEventListener('pagehide', () => { this.savePosition(); this.flush(); }, o);
    document.addEventListener('visibilitychange', () => { if (document.hidden) { this.savePosition(); this.flush(); } }, o);
  }

  openPageMenu(sx, sy) {
    const hit = this.pageAt(sx, sy) || this.current();
    const b = this.root.getBoundingClientRect();
    this.hooks.pageMenu({ row: hit.row, k: hit.k, id: hit.id }, b.left + sx, b.top + sy, { sx, sy });
  }
  down(e) {
    if (e.target.closest('.ui')) return;
    this.pointerKind(e.pointerType);
    this.hooks.closeMenu();
    this.bounds = this.root.getBoundingClientRect();
    const [sx, sy] = this.local(e);
    if(this.split){const hit=this.spread&&this.pageAt(sx,sy);this.rightActive=hit?!!(this.spreadIndex.get(hit.row)%2):sx>=this.divide;this.usingMargin=!this.spread&&this.rightActive;this.invalidate()}
    if (e.pointerType === 'touch') return this.touchDown(e, sx, sy);
    if(this.clipping)return;
    const pen = e.pointerType === 'pen';
    if(!pen && ['hl','eraser'].includes(this.tool) && e.button===0){
      e.preventDefault();getSelection()?.removeAllRanges();this.root.setPointerCapture(e.pointerId);this.begin(e,sx,sy,{eraser:false,side:false,pen:false});return;
    }
    if(pen && e.button===0 && !(e.buttons&34) && this.placeClip(this.pageAt(sx,sy),sx,sy)){e.preventDefault();return}
    if (!pen) {                             // the mouse never writes: it selects text, follows links and pans
      if (e.button === 1) {
        e.preventDefault(); this.root.setPointerCapture(e.pointerId);
        this.action = { type: 'pan', pid: e.pointerId, x: sx, y: sy, row:this.rowAt(this.y+sy/this.z), right:this.split&&sx>=this.divide, travel:0 };
      } else if (e.button === 0) {
        this.clearSelection();
        this.action = { type: 'tap', pid: e.pointerId, x: sx, y: sy };
      }
      return;
    }
    this.penSeen = performance.now(); this.touches.clear(); clearTimeout(this.holdT);
    // A release we never saw must not leave the pen stuck.
    if (this.action && (this.action.type === 'tap' || this.action.pid === e.pointerId)) this.action = null;
    if (this.action) return;
    this.stopMotion();
    const eraser = e.button === 5 || (e.buttons & 32);
    this.root.classList.toggle("tip-eraser",!!eraser);
    this.showEraser(e,!!eraser);
    const side = !eraser && (e.button === 2 || (e.buttons & 2));
    e.preventDefault();
    getSelection()?.removeAllRanges();
    this.root.setPointerCapture(e.pointerId);
    this.root.classList.add('inking');
    // Hovering with the side button held can report "down" before the tip touches. Wait for contact.
    if (side && !(e.buttons & 1) && e.pressure === 0) { this.action = { type: 'armed', pid: e.pointerId, pen, x: sx, y: sy }; return; }
    this.begin(e, sx, sy, { eraser, side, pen });
  }

  begin(e, sx, sy, { eraser, side, pen }) {
    const pid = e.pointerId;
    if (!eraser && this.sel) {
      const s = this.selRect(), pad = 10;
      if (s && sx >= s.x - pad && sx <= s.x + s.w + pad && sy >= s.y - pad && sy <= s.y + s.h + pad) {
        this.action = { type: 'move', pid, pen, x: sx, y: sy, dx: 0, dy: 0, hidden: new Set(this.sel.strokes), side };
        const v = this.views.get(this.sel.id); if (v) this.redrawInk(v);
        this.selMenu.hidden = true; this.paintMove();
        return;
      }
      this.clearSelection();
      if (!side && this.tool !== 'lasso') { this.action = { type: 'none', pid, pen }; return; }  // a tap outside only deselects
    }
    if (!this.selMenu.hidden) { this.selMenu.hidden = true; this.pasteAt = null; }
    const hit = this.pageAt(sx, sy);
    if(this.tool==='cursor'&&!side&&!eraser){this.action={type:'tap',pid,pen,x:sx,y:sy};return}
    const type = eraser || (!side && this.tool === 'eraser') ? 'erase' : side || this.tool === 'lasso' ? 'lasso' : 'draw';
    if (!hit || !this.ink.has(hit.id)) { this.action = { type: 'none', pid, pen, x: sx, y: sy, side }; return; }
    const a = this.action = { type, pid, pen, id: hit.id, row: hit.row, k: hit.k, x: sx, y: sy, side };
    this.rightActive=this.spread?!!(this.spreadIndex.get(hit.row)%2):this.split&&sx>=this.divide;this.usingMargin=!!hit.k;
    if(type==='draw' && hit.k)this.views.get(hit.id).trash.hidden=true;
    if (type === 'draw') {
      const t = this.tool;
      if(t==='hl'&&!hit.k&&(this.settings.textHighlight||this.settings.acrossLines))a.runs=textRuns(this.views.get(hit.id),this.pageZoom(hit.row,hit.k));
      a.t = t === 'pen' ? 'roller' : t === 'pencil' ? 'graphite' : t; a.c = this.style[t].c; a.w = this.style[t].w; a.pts = [];
      this.clearWet();
      this.wet.classList.toggle('hl', t === 'hl');this.wet.classList.toggle('gold',this.inkLayer(a)==='gold');
      this.addPoint(e); this.paintStroke();
    } else if (type === 'erase') {
      a.original=this.ink.get(a.id).slice();a.removed = []; a.last = null; this.erase(e);
    } else {
      a.screen = [[sx, sy]];
    }
  }

  pagePoint(e) {
    const a = this.action, [sx, sy] = this.local(e), r = this.rect(a.row, a.k), [w, h] = this.meta.sizes[a.row];
    return [clamp((sx - r.x) / this.pageZoom(a.row,a.k), 0, w), clamp((sy - r.y) / this.pageZoom(a.row,a.k), 0, h)];
  }
  wetTransform(row, k) {
    const r = this.rect(row, k), d = this.dpr, [w, h] = this.meta.sizes[row];
    this.wctx.setTransform(r.w * d / w, 0, 0, r.h * d / h, r.x * d, r.y * d);
    return r;
  }
  clearWet() { this.wctx.setTransform(1, 0, 0, 1, 0, 0); this.wctx.clearRect(0, 0, this.wet.width, this.wet.height); }
  addPoint(e) {
    const a = this.action, [rawX, rawY] = this.pagePoint(e);
    const pr = clamp(e.pressure || 0.05, 0.05, 1);
    const n = a.pts.length;
    a.tip = [rawX, rawY];
    if (!n) { a.pts.push(rawX, rawY, pr);if(this.settings.euro)filterPoint(a,rawX,rawY,e.timeStamp,this.pageZoom(a.row,a.k));return; }
    // Steady the line: slow, careful movements are filtered more than quick ones, so there is no drag when writing fast.
    const px = a.pts[n - 3], py = a.pts[n - 2];
    const z=this.pageZoom(a.row,a.k);
    if(a.t==='hl'&&n>=6&&Math.abs(rawY-py)<Math.max(2,a.w*.4)){
      const dir=Math.sign(px-a.pts[0]);if(dir&&(rawX-px)*dir<0&&Math.abs(rawY-a.pts[1])<a.w*.6){
        while(a.pts.length>3&&(a.pts.at(-3)-rawX)*dir>0)a.pts.splice(-3);
        a.pts.push(rawX,rawY,pr);return;
      }}
    const pull = clamp(0.5 + Math.hypot(rawX - px, rawY - py) * z / 10, 0.5, 1);
    const [x,y]=this.settings.euro && a.t!=='hl'?filterPoint(a,rawX,rawY,e.timeStamp,z):[px+(rawX-px)*pull,py+(rawY-py)*pull];
    if (Math.hypot(x - px, y - py) * z < 0.4) return;
    a.pts.push(x, y, a.pts[n - 1] * 0.65 + pr * 0.35);
  }
  finishPoints() {                         // end exactly where the pen lifted
    const a = this.action, n = a.pts.length;
    if (a.tip && Math.hypot(a.tip[0] - a.pts[n - 3], a.tip[1] - a.pts[n - 2]) * this.pageZoom(a.row,a.k) > 0.3) a.pts.push(a.tip[0], a.tip[1], a.pts[n - 1]);
  }
  paintStroke() {                          // the whole live stroke is redrawn, exactly as it will be saved
    const a = this.action; if (!a.pts.length) return;
    if(a.t==='hl' && this.ink.get(a.id)?.some(s=>s.t==='hl')){
      const view=this.views.get(a.id),lines=selectionStrokes(a,this.settings);
      if(view){
        const change=lines?toggleText(this.ink.get(a.id),lines,a.runs):{add:[makeStroke(a.t,a.c,a.w,this.straighten(a.pts))]};
        this.redrawInk(view,new Set(change.remove||[]));for(const stroke of change.add){
          const c=view[this.inkLayer(stroke)],ctx=c.width?c.getContext('2d'):this.sizeLayer(c,view);drawStroke(ctx,stroke,1)
        }this.clearWet();return;
      }
    }
    if(a.t==='hl'){
      const lines=selectionStrokes(a,this.settings);
      if(lines){this.clearWet();this.wetTransform(a.row,a.k);for(const s of lines)drawStroke(this.wctx,s);a.fullWet=true;return}
      if(a.fullWet){this.clearWet();a.fullWet=false}
    }
    if(a.t!=='hl'&&!a.shape&&a.pts.length>192){
      // Cache the finished prefix on a separate transparent canvas. Keep a few points
      // of overlap so the nib direction and curve tangent continue across the seam.
      if(!a.prefix){a.prefix=document.createElement('canvas');a.prefix.width=this.wet.width;a.prefix.height=this.wet.height;a.cut=0}
      const ctx=a.prefix.getContext('2d');this.wetTransform(a.row,a.k);ctx.setTransform(this.wctx.getTransform());
      while(a.pts.length-a.cut>192){drawStroke(ctx,makeStroke(a.t,a.c,a.w,a.pts.slice(a.cut,a.cut+153)));a.cut+=147}
      this.clearWet();this.wctx.drawImage(a.prefix,0,0);this.wetTransform(a.row,a.k);drawStroke(this.wctx,makeStroke(a.t,a.c,a.w,a.pts.slice(a.cut)));a.fullWet=true;return;
    }
    if(a.fullWet){this.clearWet();a.fullWet=false}
    const pts = a.shape || (a.t === 'hl' ? this.straighten(a.pts) : a.pts);
    const s = makeStroke(a.t, a.c, a.w, pts), r = this.wetTransform(a.row, a.k), d = this.dpr;
    const scale=this.pageZoom(a.row,a.k);
    const box = [(r.x + s.bb[0] * scale) * d - 4, (r.y + s.bb[1] * scale) * d - 4, (r.x + s.bb[2] * scale) * d + 4, (r.y + s.bb[3] * scale) * d + 4];
    const old = a.box || box;
    this.wctx.save(); this.wctx.setTransform(1, 0, 0, 1, 0, 0);
    this.wctx.clearRect(Math.min(old[0], box[0]), Math.min(old[1], box[1]), Math.max(old[2], box[2]) - Math.min(old[0], box[0]), Math.max(old[3], box[3]) - Math.min(old[1], box[1]));
    this.wctx.restore();
    a.box = box;
    drawStroke(this.wctx, s);
  }
  straighten(pts) {                        // near-horizontal highlighter strokes snap to a clean straight line
    const n = pts.length; if (n < 9) return pts;
    const x0 = pts[0], x1 = pts[n - 3], span = Math.abs(x1 - x0);
    let lo = Infinity, hi = -Infinity, sum = 0, len = 0;
    for (let i = 0; i < n; i += 3) {
      lo = Math.min(lo, pts[i + 1]); hi = Math.max(hi, pts[i + 1]); sum += pts[i + 1];
      if (i) len += Math.hypot(pts[i] - pts[i - 3], pts[i + 1] - pts[i - 2]);
    }
    if (span < 24 || hi - lo > 7 || len > span * 1.15) return pts;
    const y = sum / (n / 3);
    return [x0, y, 0.5, x1, y, 0.5];
  }
  erase(e) {
    const a = this.action, [x, y] = this.pagePoint(e);
    const [ax, ay] = a.last || [x, y]; a.last = [x, y];
    const radius=this.settings.pointErase?this.settings.eraseSize/2:7,r=radius/this.pageZoom(a.row,a.k);
    const dead = this.ink.get(a.id).filter(s => hits(s, ax, ay, x, y, r));
    if (dead.length) {
      const add=this.settings.pointErase?dead.flatMap(s=>cutStroke(s,ax,ay,x,y,r)):[];
      const done = this.apply([{ id: a.id, remove: dead,add }], false)[0];
      a.removed.push(done);
      const v = this.views.get(a.id); if (v) this.repair(v, dead);
    }
    this.clearWet(); this.wctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const [sx, sy] = this.local(e);
    this.wctx.beginPath(); this.wctx.arc(sx, sy, radius, 0, 7); this.wctx.strokeStyle = '#8886'; this.wctx.lineWidth = 1.5; this.wctx.stroke();
  }
  paintLasso() {
    const a = this.action; this.clearWet(); this.wet.classList.remove('hl','gold');
    const c = this.wctx; c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.beginPath(); a.screen.forEach(([x, y], i) => i ? c.lineTo(x, y) : c.moveTo(x, y)); c.closePath();
    c.fillStyle = 'rgba(80,110,190,.08)'; c.fill();
    c.setLineDash([5, 4]); c.strokeStyle = '#5a72b8'; c.lineWidth = 1.2; c.stroke(); c.setLineDash([]);
  }
  paintMove() {
    const a = this.action, l = this.locate(this.sel.id);
    this.clearWet(); this.wet.classList.remove('hl','gold'); this.wetTransform(l.row, l.k);
    this.wctx.translate(a.dx, a.dy);
    for (const s of this.sel.strokes) drawStroke(this.wctx, s);
    const r = this.selRect(a.dx, a.dy);
    Object.assign(this.selBox.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
  }

  move(e) {
    if(this.bounds)this.showEraser(e,e.pointerType==='pen'&&(!!(e.buttons&32)||e.button===5||this.action?.type==='erase'));
    this.root.classList.toggle('tip-eraser',e.pointerType==='pen' && (e.button===5 || !!(e.buttons&32) || this.action?.type==='erase'));
    if (e.pointerType !== this.lastType) this.pointerKind(e.pointerType);
    if (e.pointerType === 'touch') return this.touchMove(e);
    if (e.pointerType === 'mouse' && !e.buttons) return this.hoverLink(e);
    if (e.pointerType === 'pen') this.penSeen = performance.now();
    const a = this.action; if (!a || e.pointerId !== a.pid) return;
    this.bounds ||= this.root.getBoundingClientRect();
    if (a.type === 'armed') {
      if (e.pressure > 0 || (e.buttons & 1)) this.begin(e, a.x, a.y, { side: true, eraser: false, pen: true });
      else return;
    }
    const act = this.action;
    const events = e.getCoalescedEvents?.() || [];
    const list = events.length ? events : [e];
    const [sx, sy] = this.local(e);
    if (act.type === 'draw') {
      const size=act.pts.length,x=act.pts.at(-3),y=act.pts.at(-2);
      for(const event of list)this.addPoint(event);
      if(act.pts.length===size&&act.pts.at(-3)===x&&act.pts.at(-2)===y)return;
      act.shape=null;clearTimeout(this.shapeT);
      if(this.settings.snap&&act.t!=='hl')this.shapeT=setTimeout(()=>{
        if(this.action===act){act.shape=shape(act.pts);if(act.shape)this.paintStroke()}
      },420);
      this.paintStroke();
    }
    else if (act.type === 'erase') for (const c of list) this.erase(c);
    else if (act.type === 'lasso') { for (const c of list) act.screen.push(this.local(c)); this.paintLasso(); }
    else if (act.type === 'move') { act.dx = (sx - act.x) / this.activeZoom(); act.dy = (sy - act.y) / this.activeZoom(); this.paintMove(); }
    else if (act.type === 'pan') {
      if(this.split)this.scrollPane(act.x-sx,act.y-sy,act.right,act)
      else this.scrollBy(act.x-sx,act.y-sy,act.row);
      act.x=sx;act.y=sy;
    }
  }

  up(e) {
    if (e.pointerType === 'touch') return this.touchUp(e);
    const a = this.action; if (!a || e.pointerId !== a.pid) return;
    if(a.type==='pan'){
      this.endPull();
      if(!this.split)this.snapRow(a.row);
    }
    if (a.pen) this.penSeen = performance.now();
    const [sx, sy] = this.local(e);
    this.root.classList.remove('inking','tip-eraser');this.eraserPointer.hidden=true;
    if (a.type === 'draw' && a.pts.length) {
      this.finishPoints();
      clearTimeout(this.shapeT);
      const lines=a.t==='hl'?selectionStrokes(a,this.settings):null;
      const change=lines?toggleText(this.ink.get(a.id),lines,a.runs):{add:[makeStroke(a.t,a.c,a.w,a.shape||(a.t==='hl'?this.straighten(a.pts):a.pts))]};
      if(change.add.length||change.remove?.length){this.apply([{id:a.id,...change}]);const view=this.views.get(a.id);if(view)this.redrawInk(view)}
    } else if (a.type === 'erase') {
      if (a.removed.length) {
        const current=this.ink.get(a.id),survived=new Set(current),original=new Set(a.original);
        const removedAt=a.original.flatMap((s,i)=>survived.has(s)?[]:[[i,s]]);
        this.push({ink:[{id:a.id,add:current.filter(s=>!original.has(s)),removedAt}]});
      }
    } else if (a.type === 'lasso') {
      this.action = null;
      const xs = a.screen.map(p => p[0]), ys = a.screen.map(p => p[1]);
      const tiny = Math.max(...xs) - Math.min(...xs) < 8 && Math.max(...ys) - Math.min(...ys) < 8;
      const r = this.rect(a.row, a.k), list = this.ink.get(a.id);
      if (tiny) {                           // a tap: pick the stroke under it, or offer paste
        const x = (a.x - r.x) / this.z, y = (a.y - r.y) / this.z;
        let found = null;
        for (let i = list.length - 1; i >= 0 && !found; i--) if (hits(list[i], x, y, x, y, 6 / this.z)) found = list[i];
        if (found) this.select(a.id, [found]); else this.showPasteMenu(a.x, a.y);
      } else {
        const poly = a.screen.map(([x, y]) => [(x - r.x) / this.pageZoom(a.row,a.k), (y - r.y) / this.pageZoom(a.row,a.k)]);
        this.select(a.id, list.filter(s => lassoed(s, poly)));
      }
    } else if (a.type === 'move') {
      this.action = null;
      this.finishMove(a, sx, sy);
    } else if (a.type === 'none' && a.side) {
      this.showPasteMenu(a.x, a.y);
    } else if (a.type === 'tap' && Math.hypot(sx - a.x, sy - a.y) < 4 && getSelection().isCollapsed) {
      this.followLink(sx, sy);
    } else if (a.type === 'armed') {
      this.showPasteMenu(a.x, a.y);
    }
    this.action = null;
    this.clearWet();
  }
  async finishMove(a, sx, sy) {
    const from = this.sel.id, strokes = this.sel.strokes;
    const v0 = this.views.get(from);
    if (Math.hypot(a.dx, a.dy) * this.z < 3) {
      if (v0) this.redrawInk(v0, null);
      this.showSelMenu(); return;
    }
    const src = this.locate(from), r0 = this.rect(src.row, src.k), s = this.selRect(a.dx, a.dy);
    const dest = this.pageAt(s.x + s.w / 2, s.y + s.h / 2) || { id: from, r: r0 };
    await this.loadInk(dest.id);
    const destScale=dest.r.w/this.meta.sizes[(this.locate(dest.id)).row][0],srcScale=r0.w/this.meta.sizes[src.row][0];
    const [bx,by]=this.sel.box;
    const dx=(r0.x+(bx+a.dx)*srcScale-dest.r.x)/destScale-bx;
    const dy=(r0.y+(by+a.dy)*srcScale-dest.r.y)/destScale-by;
    const moved = strokes.map(st => translate(st, dx, dy));
    this.apply(dest.id === from ? [{ id: from, remove: strokes, add: moved }] : [{ id: from, remove: strokes }, { id: dest.id, add: moved }]);
    for (const id of new Set([from, dest.id])) { const v = this.views.get(id); if (v) this.redrawInk(v, null); }
    this.select(dest.id, moved);
  }

  /* ---------- fingers: pan, fling, pinch ---------- */
  touchDown(e, sx, sy) {
    if (this.action?.pen) return;           // ignore palms during pen contact
    this.stopMotion();
    if(!this.touches.size)this.endPull();
    this.root.setPointerCapture(e.pointerId);
    this.touches.set(e.pointerId, { x: sx, y: sy, sx, sy, t: performance.now() });
    clearTimeout(this.holdT);
    if (this.touches.size === 1) this.holdT = setTimeout(() => {
      if (this.touches.size !== 1 || this.gesture.axis || this.penIsNear()) return;
      this.gesture.held = true;
      this.openPageMenu(sx, sy);
    }, 600);
    if (this.touches.size === 1) this.gesture = { axis: null, row: this.rowAt(this.y + sy / this.z), vx: 0, vy: 0, t: performance.now(), pinched: false };
    if (this.touches.size === 2) {
      const [a, b] = [...this.touches.values()];
      this.endPull();this.gesture.pinched = true;
      this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, z: this.split&&(a.x+b.x)/2>=this.divide?this.rightZ:this.z, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
    }
  }
  touchMove(e) {
    const p = this.touches.get(e.pointerId); if (!p) return;
    const [sx, sy] = this.local(e), g = this.gesture;
    const dx = p.x - sx, dy = p.y - sy; p.x = sx; p.y = sy;
    if (g.held || this.gestureDone) return;
    if (this.touches.size >= 2) {
      const [a, b] = [...this.touches.values()], q = this.pinch;
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if(!this.split)this.scrollBy(q.mx-mx,q.my-my);
      this.zoomAt(q.z*Math.hypot(a.x-b.x,a.y-b.y)/q.d,mx,my,q.mx,q.my);
      q.mx=mx;q.my=my;
      return;
    }
    if (g.pinched) {if(!this.split)this.scrollBy(dx,dy,g.row);return}
    if (!g.axis) {
      const tx = Math.abs(sx - p.sx), ty = Math.abs(sy - p.sy);
      if (Math.max(tx, ty) < 7) return;
      g.axis = tx > ty ? 'x' : 'y';
      g.from = Math.round((this.off.get(g.row) || 0) / this.stride(g.row));
    }
    const ux = g.axis === 'y' ? 0 : dx, uy = g.axis === 'x' ? 0 : dy;
    const now = performance.now(), dt = Math.max(8, now - g.t); g.t = now;
    g.vx = 0.7 * (ux / dt) + 0.3 * g.vx; g.vy = 0.7 * (uy / dt) + 0.3 * g.vy;
    if(this.split){this.scrollPane(ux,uy,p.sx>=this.divide,g);return}
    this.dragPull=g.axis==='x';this.scrollBy(ux,uy,g.row);this.dragPull=false;
  }
  touchUp(e) {
    const p = this.touches.get(e.pointerId); if (!p) return;
    this.touches.delete(e.pointerId);
    const g = this.gesture;
    clearTimeout(this.holdT);
    if (this.touches.size || g.held) return;
    if (!g.pinched && !g.axis && performance.now() - p.t < 350 && e.type === 'pointerup') {
      if (!this.selMenu.hidden) this.clearSelection();
      this.followLink(p.x, p.y);
      return;
    }
    if(this.split){
      const done=this.endPull();
      if(!done && !g.pinched && e.type==='pointerup' && performance.now()-g.t<75){
        let speed=g.vy,last=performance.now();const right=p.sx>=this.divide;
        const coast=now=>{const dt=Math.min(32,now-last);last=now;this.scrollPane(0,speed*dt,right,{inertia:true});speed*=Math.exp(-dt/155);if(Math.abs(speed)>.04)this.fling=requestAnimationFrame(coast)};
        this.fling=requestAnimationFrame(coast);
      }
      return;
    }
    if(this.endPull(g.row,g.pinched||e.type==='pointercancel'))return;
    if (g.pinched) return;
    if (g.axis === 'x' && this.split) return;
    if (g.axis === 'x') return this.snapRow(g.row, g.from, g.vx);
    if (performance.now() - g.t > 80) return;   // finger rested before lifting
    let { vx, vy } = g, last = performance.now();
    const run = now => {
      const dt = Math.min(32, now - last); last = now;
      this.scrollBy(vx * dt, vy * dt, g.row);
      const f = Math.exp(-dt / 320); vx *= f; vy *= f;
      if (Math.hypot(vx, vy) > 0.03) this.fling = requestAnimationFrame(run);
    };
    this.fling = requestAnimationFrame(run);
  }

  /* ---------- links, text layer, search marks ---------- */
  links(row) {                             // link rectangles for a page, in page coordinates
    if (!this.linkCache.has(row)) this.linkCache.set(row, this.pdf.getPage(row + 1).then(async page => {
      const vp = page.getViewport({ scale: 1 });
      return (await page.getAnnotations()).filter(a => a.subtype === 'Link' && (a.url || a.dest)).map(a => {
        const [x0, y0, x1, y1] = vp.convertToViewportRectangle(a.rect);
        return { x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1), url: a.url, dest: a.dest };
      });
    }));
    return this.linkCache.get(row);
  }
  async linkAt(sx, sy) {
    const hit = this.pageAt(sx, sy); if (!hit || hit.k) return null;
    const x = (sx - hit.r.x) / this.pageZoom(hit.row,hit.k), y = (sy - hit.r.y) / this.pageZoom(hit.row,hit.k);
    return (await this.links(hit.row)).find(l => x >= l.x0 && x <= l.x1 && y >= l.y0 && y <= l.y1) || null;
  }
  async hoverLink(e) {
    this.bounds = this.root.getBoundingClientRect();
    const link = e.target.closest('.ui') ? null : await this.linkAt(...this.local(e));
    if (!this.dead) this.root.classList.toggle('link', !!link && this.lastType === 'mouse');
  }
  async followLink(sx, sy) {
    const link = await this.linkAt(sx, sy); if (!link) return;
    if (link.url) { if (/^https?:|^mailto:/i.test(link.url)) window.open(link.url, '_blank', 'noopener'); }
    else { const row = await destRow(this.pdf, link.dest); if (row != null) this.goTo(row); }
  }
  async makeTextLayer(v) {
    v.text = el('div', 'textLayer'); v.el.insertBefore(v.text, v.ribbon);
    v.text.style.setProperty('--scale-factor', this.pageZoom(v.row,v.k));
    const page = await this.pdf.getPage(v.row + 1);
    if (v.gone) return;
    v.textTask = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: v.text, viewport: page.getViewport({ scale: 1 }) });
    await v.textTask.render().catch(() => {});
    v.text.style.width = '100%'; v.text.style.height = '100%';
  }
  setSearch(marks) {                        // {key, rects: async row => [{x,y,w,h,current}]}
    this.searchMarks = marks;
    for (const v of this.views.values()) { v.markKey = null; v.marks.innerHTML = ''; }
    this.invalidate(true);
  }
  async drawMarks(v) {
    const m = this.searchMarks; v.markKey = m.key;
    if (v.k) return;
    const rects = await m.rects(v.row);
    if (this.searchMarks !== m || v.gone) return;
    const [w, h] = this.meta.sizes[v.row];
    v.marks.innerHTML = '';
    for (const r of rects) {
      const d = el('i', r.current ? 'current' : '', v.marks);
      Object.assign(d.style, { left: r.x / w * 100 + '%', top: r.y / h * 100 + '%', width: r.w / w * 100 + '%', height: r.h / h * 100 + '%' });
    }
  }
}

export async function destRow(pdf, dest) {
  try {
    const d = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
    if (!d) return null;
    return typeof d[0] === 'object' ? await pdf.getPageIndex(d[0]) : d[0];
  } catch { return null; }
}
