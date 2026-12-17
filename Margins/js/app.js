import {drawStroke,HL_ALPHA} from './ink.js';
import * as pdfjs from '../vendor/pdf.min.mjs';
import { db, uid, backupLibrary, restoreLibrary } from './db.js';
import { Viewer, destRow } from './viewer.js';
import { Search } from './search.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
const assets = p => new URL('../vendor/' + p, import.meta.url).href;

const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const el = (tag, cls, parent, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; parent?.appendChild(e); return e; };
const prefs = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('margins.' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('margins.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(t.timer); if (ms) t.timer = setTimeout(() => (t.hidden = true), ms);
}
const fail = (msg, e) => { console.error(e); toast(msg, 6000); };

function loadPdf(data, onPassword) {
  const task = pdfjs.getDocument({ data, cMapUrl: assets('cmaps/'), cMapPacked: true, standardFontDataUrl: assets('standard_fonts/'), isEvalSupported: false });
  task.onPassword = (update, reason) => {
    const pw = prompt(reason === 2 ? 'Wrong password. Try again:' : 'This PDF is password protected. Password:');
    if (pw == null) task.destroy(); else { onPassword?.(pw); update(pw); }
  };
  return task;
}

/* ---------- light and dark ---------- */
function applyTheme() {
  const saved = prefs.get('theme', null);
  const dark = saved === 'dark' || (saved !== 'light' && saved !== 'minimal' && saved !== 'cozy' && matchMedia('(prefers-color-scheme: dark)').matches);
  const root = document.documentElement;
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.dim = dark && prefs.get('dimPages', true) ? 'on' : 'off';
  $('meta[name=theme-color]').content = dark ? '#191919' : '#fbfbf9';
  S?.viewer?.updateCursor(); if(S){renderStyles();for(const v of S.viewer.views.values())S.viewer.redrawInk(v)}
}
$$('.theme-toggle').forEach(b => (b.onclick = () => { prefs.set('theme', document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); applyTheme(); }));

/* ---------- library ---------- */
const shelfList=()=>prefs.get('libraryShelves',[]);
let draggedBook='',draftShelf=null,libraryRender=0;
function persistShelf(shelf){
  if(!shelf.id)return;
  const list=shelfList(),index=list.findIndex(x=>x.id===shelf.id);
  if(index<0)list.push({...shelf});else list[index]={...shelf};
  prefs.set('libraryShelves',list);
  if(draftShelf?.id===shelf.id)draftShelf=null;
}
function moveBook(id,shelf){
  if(shelf.id)persistShelf(shelf);
  prefs.set('caseFor.'+id,shelf.caseId||prefs.get('activeCase','home'));prefs.set('shelfFor.'+id,shelf.id);showLibrary();
}
function shelfRow(grid,shelf){
  const section=el('section','shelf',grid);section.dataset.shelf=shelf.id;
  if(shelf.id){
    const head=el('div','shelf-head',section),name=el('input','shelf-name',head);
    name.value=shelf.name;name.placeholder='Shelf name';name.setAttribute('aria-label','Shelf name');
    name.onchange=()=>{shelf.name=name.value.trim();name.value=shelf.name;if(shelf.name||shelfList().some(s=>s.id===shelf.id))persistShelf(shelf)};
    name.onkeydown=e=>{if(e.key==='Enter')name.blur()};
  }
  const row=el('div','shelf-books',section);row.tabIndex=0;row.setAttribute('role','region');row.setAttribute('aria-label',shelf.name||'Books');
  section.ondragover=e=>{if(draggedBook){e.preventDefault();section.classList.add('drop-shelf');e.dataTransfer.dropEffect='move'}};
  section.ondragleave=e=>{if(!section.contains(e.relatedTarget))section.classList.remove('drop-shelf')};
  section.ondrop=e=>{if(!draggedBook)return;e.preventDefault();e.stopPropagation();const id=draggedBook;draggedBook='';moveBook(id,shelf)};
  return row;
}
function offerShelf(focus=false){
  if(!settings.shelves||$('#lib-filter').value.trim())return;
  if(!draftShelf){draftShelf={id:uid(),name:'',caseId:prefs.get('activeCase','home')};shelfRow($('#grid'),draftShelf)}
  if(focus)$('#grid').lastElementChild.querySelector('input')?.focus();
}
$('#shelf-end button').onclick=()=>offerShelf(true);
$('#library').addEventListener('scroll',()=>{
  const lib=$('#library'),last=$('#grid').lastElementChild;
  if(draftShelf && last?.dataset.shelf===draftShelf.id && (last.getBoundingClientRect().top>innerHeight||last.getBoundingClientRect().bottom<0)){
    const name=last.querySelector('input').value.trim();
    if(name){draftShelf.name=name;persistShelf(draftShelf)}else{last.remove();draftShelf=null}
  }else if(lib.scrollTop>0 && $('#shelf-end').getBoundingClientRect().top<innerHeight-12)offerShelf();
});
$('#shelf-end').ondragover=e=>{if(draggedBook){e.preventDefault();offerShelf()}};
$('#shelf-end').ondrop=e=>{if(draggedBook&&draftShelf){e.preventDefault();moveBook(draggedBook,draftShelf);draggedBook=''}};
async function showLibrary() {
  const turn=++libraryRender;
  const cases=prefs.get('bookcases',[{id:'home',name:'My books'}]);
  const active=cases.find(c=>c.id===prefs.get('activeCase','home'))||cases[0];
  const switcher=$('#bookcase');switcher.replaceChildren();switcher.parentElement.hidden=!settings.shelves;
  for(const c of cases)switcher.add(new Option(c.name,c.id,false,c.id===active.id));
  switcher.onchange=()=>{prefs.set('activeCase',switcher.value);showLibrary()};
  $('#case-add').onclick=()=>{const name=prompt('Bookshelf name')?.trim();if(name){const id=uid();prefs.set('bookcases',[...cases,{id,name}]);prefs.set('activeCase',id);showLibrary()}};
  $('#case-rename').onclick=()=>{const name=prompt('Bookshelf name',active.name)?.trim();if(name){active.name=name;prefs.set('bookcases',cases);showLibrary()}};
  const libraryDocs=await db.allDocs();
  const docs = libraryDocs.filter(d=>!d.deleted).sort((a, b) => b.opened - a.opened);
  if(turn!==libraryRender)return;
  const q = $('#lib-filter').value.trim().toLowerCase();
  const grid=$('#grid');
  const positions=new Map([...grid.querySelectorAll('.shelf')].map(s=>[s.dataset.shelf,s.querySelector('.shelf-books').scrollLeft]));
  grid.replaceChildren();
  $('#empty').hidden = docs.length > 0;
  $('#lib-filter').hidden = docs.length < 2;
  const grouped=settings.shelves,stored=shelfList(),rows=new Map();
  const assigned=new Set(libraryDocs.map(d=>prefs.get('shelfFor.'+d.id,'')));
  const shelves=stored.filter(s=>s.name||assigned.has(s.id));
  if(stored.length!==shelves.length)prefs.set('libraryShelves',shelves);
  const matching=docs.filter(d=>!grouped||(prefs.get("caseFor."+d.id,"home")===active.id)).filter(d=>d.name.toLowerCase().includes(q));
  const ids=new Set(shelves.map(s=>s.id));
  const shelfOf=d=>{const id=prefs.get('shelfFor.'+d.id,'');return ids.has(id)?id:''};
  grid.classList.toggle('grouped',grouped);$('#shelf-end').hidden=!grouped||!!q;draftShelf=null;
  if(grouped){
    const matches=new Set(matching.map(shelfOf));
    for(const shelf of [{id:'',name:''},...shelves.filter(s=>(s.caseId||'home')===active.id)]){
      if(!matches.has(shelf.id)&&q)continue;
      const row=shelfRow(grid,shelf);rows.set(shelf.id,row);

    }
  }
  for(const d of matching){
    const card=el('div','card',grouped?rows.get(shelfOf(d)):grid);
    if(grouped){
      card.draggable=true;enableTouchFiling(card,d.id);
      card.ondragstart=e=>{draggedBook=d.id;e.dataTransfer.setData('text/plain',d.id);e.dataTransfer.effectAllowed='move'};
      card.ondragend=()=>{draggedBook='';document.querySelectorAll('.drop-shelf').forEach(n=>n.classList.remove('drop-shelf'))};
    }
    const open = el('button', 'cover', card); open.setAttribute('aria-label', 'Open ' + d.name);
    const img = el('img', '', open); img.draggable=false;img.src = d.cover||d.thumb; img.alt = '';
    open.onclick = () => (location.hash = d.id);
    const row = el('div', 'card-row', card);
    const info = el('div', 'card-info', row);
    el('div', 'card-title', info, d.name).title = d.name;
    const lastRow = d.last?.row ?? 0;
    el('div','card-sub',info,'Page '+(lastRow+1)+'/'+d.numPages);
    const more = el('button', 'more', row, '⋯'); more.setAttribute('aria-label', 'Options for ' + d.name);
    more.onclick = () => {
      if (card.querySelector('.card-menu')) return card.querySelector('.card-menu').remove();
      const m = el('div', 'card-menu', card);
      if(grouped){
        const caseLabel=el('label','move-shelf',m,'Bookshelf'),caseSelect=el('select','',caseLabel);
        for(const c of cases)caseSelect.add(new Option(c.name,c.id,false,c.id===active.id));
        caseSelect.onchange=()=>moveBook(d.id,{id:'',caseId:caseSelect.value});
        const label=el('label','move-shelf',m,'Move to shelf');
        const select=el('select','',label);
        for(const shelf of [{id:'',name:'Unfiled'},...shelves.filter(s=>(s.caseId||'home')===active.id),{id:'new',name:'New shelf…'}]){
          const option=el('option','',select,shelf.name||'Shelf '+(select.options.length));option.value=shelf.id;
        }
        select.value=shelfOf(d);
        select.onchange=()=>{const id=select.value;moveBook(d.id,id==='new'?{id:uid(),name:'',caseId:active.id}:shelfList().find(s=>s.id===id)||{id:'',name:''})};
      }
      el('button','',m,'Add cover').onclick=()=>chooseCover(d.id);
      el('button','',m,'Download PDF').onclick=async()=>{
        m.remove();try{await downloadLibraryBook(d);toast('PDF downloaded.')}catch(error){fail('Could not download PDF.',error)}
      };
      el('button', '', m, 'Rename').onclick = async () => {
        const name = prompt('Name', d.name)?.trim(); if (!name) return;
        d.name = name; await db.put('docs', d.id, d); showLibrary();
      };
      el('button', 'danger', m, 'Delete').onclick = async () => {
        d.deleted=Date.now();await db.put('docs',d.id,d); showLibrary();
      };
    };
  }
  for(const [id,row] of rows)row.scrollLeft=positions.get(id)||0;
}

function chooseCover(id){
  const input=document.createElement('input');input.type='file';input.accept='image/*,application/pdf,.pdf';
  input.onchange=async()=>{
    const file=input.files[0];if(!file)return;
    let task,bitmap;
    try{
      const c=document.createElement('canvas');
      if(file.type==='application/pdf'||/\.pdf$/i.test(file.name)){
        task=loadPdf(new Uint8Array(await file.arrayBuffer()));const pdf=await task.promise;
        if(pdf.numPages!==1)throw Error('Choose a single-page PDF.');
        const page=await pdf.getPage(1),size=page.getViewport({scale:1}),vp=page.getViewport({scale:600/Math.max(size.width,size.height)});
        c.width=Math.ceil(vp.width);c.height=Math.ceil(vp.height);
        await page.render({canvasContext:c.getContext('2d'),viewport:vp}).promise;
      }else{
        bitmap=await createImageBitmap(file);
        const scale=Math.min(1,600/Math.max(bitmap.width,bitmap.height));c.width=Math.max(1,Math.round(bitmap.width*scale));c.height=Math.max(1,Math.round(bitmap.height*scale));
        const ctx=c.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(bitmap,0,0,c.width,c.height);
      }
      const doc=await db.get('docs',id);if(!doc)return;
      doc.cover=c.toDataURL('image/jpeg',.9);await db.put('docs',id,doc);showLibrary();
    }catch(error){fail('Could not add cover. '+error.message,error)}finally{bitmap?.close();await task?.destroy()}
  };input.click();
}

async function importFiles(files) {
  const list = [...files].filter(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (!list.length) return toast('Choose a PDF file.');
  navigator.storage?.persist?.();       // ask the browser never to evict the library
  for (const file of list) {
    toast(`Adding ${file.name}…`, 0);
    let task;
    try {
      task = loadPdf(new Uint8Array(await file.arrayBuffer()));
      const pdf = await task.promise;
      const sizes = [];
      for (let i = 0; i < pdf.numPages; i += 24) {
        const batch = await Promise.all(Array.from({ length: Math.min(24, pdf.numPages - i) }, (_, j) => pdf.getPage(i + j + 1)));
        for (const p of batch) { const v = p.getViewport({ scale: 1 }); sizes.push([v.width, v.height]); }
        if (pdf.numPages > 100) toast(`Adding ${file.name}… ${Math.min(i + 24, pdf.numPages)} / ${pdf.numPages}`, 0);
      }
      const first = await pdf.getPage(1), vp = first.getViewport({ scale: 360 / sizes[0][0] });
      const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
      await first.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      const now = Date.now();
      const meta = { id: uid(), name: file.name.replace(/\.pdf$/i, ''), added: now, opened: now, numPages: pdf.numPages, sizes,
        thumb: c.toDataURL('image/jpeg', 0.82), branches: {}, removed: [], toc: [], bookmarks: [], pageOffset: 0, last: null };
      prefs.set("caseFor."+meta.id,prefs.get("activeCase","home"));await db.addDoc(meta, file);
      toast(`Added ${meta.name}`);
    } catch (e) {
      fail(e?.name === 'QuotaExceededError' ? 'Not enough storage space to add this PDF.' : `Couldn't open ${file.name}. It may be damaged or locked.`, e);
    } finally { task?.destroy(); }
  }
  showLibrary();
}
$('#upload').onclick = () => $('#file').click();
$('#file').onchange = e => { importFiles(e.target.files); e.target.value = ''; };
$('#lib-filter').oninput = showLibrary;
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); if (!$('#library').hidden && e.dataTransfer.files.length) importFiles(e.dataTransfer.files); });

/* ---------- page numbering ---------- */
const roman = n => [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]
  .reduce((s, [v, r]) => { while (n >= v) { s += r; n -= v; } return s; }, '');
function pageLabel(m, row) { return row >= m.pageOffset ? String(row - m.pageOffset + 1) : roman(row + 1); }
function parsePage(m, str) {
  str = String(str).trim().toLowerCase();
  let row = null;
  if (/^\d+$/.test(str)) row = +str - 1 + m.pageOffset;
  else for (let i = 0; i < m.pageOffset; i++) if (roman(i + 1) === str) row = i;
  return row != null && row >= 0 && row < m.numPages ? row : null;
}

/* ---------- reader ---------- */
let S = null;          // {meta, pdf, task, viewer, search, password}
let opening = 0;

async function openDoc(id) {
  const turn = ++opening;
  const meta = await db.get('docs', id);
  if (!meta || meta.deleted) return (location.hash = '');
  $('#library').hidden = true; $('#reader').hidden = false;
  $('#title').value = meta.name;
  document.title = meta.name + ' · Margins';
  tocEdit = false; tab = "toc"; $("#panel").hidden = false;
  toast('Opening…', 0);
  let password = '', task;
  try {
    const blob = await db.get('files', id);
    task = loadPdf(new Uint8Array(await blob.arrayBuffer()), pw => (password = pw));
    const pdf = await task.promise;
    if (turn !== opening) return task.destroy();
    meta.opened = Date.now();
    const state = S = { meta, pdf, task, search: new Search(pdf, id), get password() { return password; } };
    let saveT;
    state.saveMeta = () => { clearTimeout(saveT); saveT = setTimeout(state.saveNow, 250); };
    state.saveNow = () => { clearTimeout(saveT); return db.put('docs', id, meta).catch(e => fail('Could not save changes.', e)); };
    const v = state.viewer = new Viewer($('#view'), meta, pdf, {
      paper:()=>prefs.get("paper","blank"),
      pageLabel: row => pageLabel(meta, row),
      saveMeta: state.saveMeta,
      isBookmarked: pid => meta.bookmarks.some(b => b.pageId === pid),
      onView: updateDock,
      pageMenu: openPageMenu, closeMenu: closePageMenu,
      onHistory: () => { $('#undo').disabled = !v.undoStack.length; $('#focus-redo').disabled=$('#redo').disabled = !v.redoStack.length; },
      onPages: () => { if (!$('#panel').hidden) renderPanel(); },
      toast, error: fail,
    });
    v.style = {...v.style,...prefs.get('style',{})}; v.settings = settings;
    if(!prefs.get('palette.hl',null)){
      const index=['#ffd93d','#8ee36b','#6cc8ff','#ff8fc7'].indexOf(v.style.hl.c);
      if(index>=0)v.style.hl.c=DEFAULT_COLORS.hl[index];
    }
    await v.init();
    v.drawTicks();
    v.updateCursor();
    setTool(['pen','italic','pencil','hl'].find(k=>settings[k])); v.hooks.onHistory();
    $('#toast').hidden = true;
    state.saveMeta();
    if(!meta.outlineChecked){
      try{
        if(!meta.toc.length)await importOutline(state);
        if(S!==state)return;
        meta.outlineChecked=true;await state.saveNow();
      }catch(error){console.warn('Could not read PDF outline',error)}
    }
    if (!$('#panel').hidden) renderPanel();
  } catch (e) {
    task?.destroy(); fail("Couldn't open this PDF.", e); location.hash = '';
  }
}
async function closeDoc() {
  commitBookmarkRemovals();opening++;
  closeSearch(); closePageMenu(); setFocus(false); $('#panel').hidden = true;
  if (!S) return;
  const s = S; S = null;
  await s.viewer.flush();s.viewer.destroy();
  await s.saveNow();
  s.task.destroy();
}
async function route() {
  await closeDoc();
  const id = location.hash.slice(1);
  if(id==='settings'){location.hash='';return}
  if (id) openDoc(id);
  else { document.title = 'Margins'; $('#reader').hidden = true; $('#library').hidden = false; $('#toast').hidden = true; showLibrary(); }
}
addEventListener('hashchange', route);
$('#back').onclick = () => (location.hash = '');

/* ---------- rename, right in the top left ---------- */
$('#title').onchange = async e => {
  if (!S) return;
  const name = e.target.value.trim();
  if (!name) { e.target.value = S.meta.name; return; }
  S.meta.name = name; document.title = name + ' · Margins';
  await S.saveNow();
};
$('#title').onkeydown = e => {
  if (e.key === 'Escape') e.target.value = S.meta.name;
  if (e.key === 'Enter' || e.key === 'Escape') { e.stopPropagation(); e.target.blur(); }
};

/* ---------- focus mode ---------- */
function setFocus(on) {
  const reader = $('#reader');
  if (reader.classList.contains('focus') === on) return;
  const palette=$('#stylebar');palette.hidden=true;$('#stage').before(palette);
  commitBookmarkRemovals();pinnedPanel=false;reader.classList.toggle('focus', on);if(!on){for(const prop of ['top','right','maxHeight'])$('#search').style[prop]=''}
  $('#focusbar').hidden = !on;
  if (on) { $('#panel').hidden = true; closePageMenu(); document.documentElement.requestFullscreen?.().catch(() => {}); }
  else {
    commitBookmarkRemovals();finishEditing();tab='toc';$('#panel').hidden=false;renderPanel();
    if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});
  }
}
$('#focus-on').onclick = () => setFocus(true);
$('#focus-off').onclick = () => setFocus(false);
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) setFocus(false); });

/* ---------- page menu: right click, long press, or the ⋯ button ---------- */
const PAPERS = [['blank', 'Blank'], ['lined', 'Lined'], ['grid', 'Grid'], ['dots', 'Dots']];
function closePageMenu() { $('#pagemenu').hidden = true; }
function openPageMenu(at, x, y, point) {
  const v = S.viewer, m = S.meta, menu = $('#pagemenu'); menu.innerHTML = '';
  const item = (text, fn, cls = '') => { const b = el('button', cls, menu, text); b.onclick = () => { closePageMenu(); fn(); }; return b; };
  el('div', 'menu-head', menu, 'Page ' + v.label(at.id));
  if (v.clipboard && point) item('Paste ink here', () => v.paste(point.sx, point.sy));
  if(settings.clip && v.pendingClip && at.k)item('Paste clip',()=>v.placeClip(at,point?.sx,point?.sy));
  if(settings.clip && !at.k)item('Clip to Margin',()=>v.startClip(at.row));
  item('Add Margin', () => v.addSidePage(prefs.get('paper', 'blank'), at));
  if (at.k) {
    const row = el('div', 'papers', menu), now = v.branch(at.row)[at.k - 1].paper;
    for (const [key, label] of PAPERS) {
      const b = el('button', key === now ? 'active' : '', row, label);
      b.onclick = () => { closePageMenu(); prefs.set('paper', key); v.setPaper(key, at.row, at.k); };
    }
  }
  item(m.bookmarks.some(b => b.pageId === at.id) ? 'Remove bookmark' : 'Bookmark this page', () => toggleBookmark(at.id));
  if (!at.k) item('Add to contents', () => { setFocus(false); $('#panel').hidden = false; tab = 'toc'; addEntry(at.row); });
  const beside = v.removedBeside(at.row);
  if (beside.length) item(`Restore ${beside.length} removed page${beside.length > 1 ? 's' : ''} next to this`, () => v.restorePages(beside));
  if (document.documentElement.dataset.theme === 'dark') {
    item(document.documentElement.dataset.dim === 'on' ? 'Show pages in original colours' : 'Darken pages', () => { prefs.set('dimPages', document.documentElement.dataset.dim !== 'on'); applyTheme(); });
  }
  el('hr', '', menu);
  if (at.k) item('Delete Margin', () => { v.deleteSidePage(at.row, at.k); toast('Margin deleted. Undo brings it back.'); }, 'danger');
  else {
    const n = v.branch(at.row).length;
    const b = item(n ? `Remove page and its ${n} margin${n > 1 ? 's' : ''}` : 'Remove page', () => {
      if (v.removePage(at.row)) toast('Page removed. Undo, or right click a neighbouring page to restore it.', 4500);
      else toast('A PDF needs at least one page.');
    }, 'danger');
    b.disabled = m.sizes.length - v.removed.size <= 1;
  }
  menu.hidden = false;
  const box = $('#reader').getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = Math.max(8, Math.min(x - box.left, box.width - w - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(y - box.top, box.height - h - 8)) + 'px';
}
document.addEventListener('pointerdown', e => { if (!e.target.closest('#pagemenu, #clip-margin, #view')) closePageMenu(); });

/* ---------- tools ---------- */
const DEFAULT_COLORS = { pen: ['#1f1f1f', '#1d4ed8', '#c62828', '#1b7f4b', '#7b3fb5', '#d97706'], hl: ['#ffde00', '#55e800', '#00baff', '#ff449e'] };
const WIDTHS = { pen: { presets: [0.8, 1.4, 2.6], min: 0.3, max: 8 }, hl: { presets: [8, 12, 18], min: 4, max: 32 } };
function setTool(t) {
  if (!S) return;
  S.viewer.setTool(t);
  $$('[data-tool-btn]').forEach(b => b.classList.toggle('active', b.dataset.toolBtn === t));
 
  renderStyles();
}
function renderStyles() {
  const box = $('#styles'); box.innerHTML = '';
  const t = S?.viewer.tool; if(t==='eraser'){eraserControls(box);return}if (!S?.viewer.style[t]) return;
  const st = S.viewer.style[t];
  const save = () => { prefs.set('style', S.viewer.style); S.viewer.updateCursor(); renderStyles(); };
  const colors=prefs.get('palette.'+t,DEFAULT_COLORS[t]||DEFAULT_COLORS.pen);
  colors.forEach((c,i)=>{
    const b = el('button', 'swatch' + (st.c === c ? ' active' : ''), box);
    b.classList.toggle('yellow-hl',t==='hl' && /^#(?:ffd93d|ffde00|ffff00)$/i.test(c)); b.style.setProperty('--c', c); b.setAttribute('aria-label', 'Colour ' + c);
    b.onclick = () => { st.c = c; save(); };
    b.title='Right-click to change colour'; b.oncontextmenu=e=>{e.preventDefault();const pick=document.createElement('input');pick.type='color';pick.onclick=ev=>ev.stopPropagation();pick.value=c;pick.className='picker-input';b.append(pick);pick.onchange=()=>{colors[i]=pick.value;prefs.set('palette.'+t,colors);st.c=pick.value;save()};pick.click()};
  });
  const expand=el('button','palette-expand',box,'⋯');expand.title='More preset colors';expand.setAttribute('aria-label',expand.title);
  const palette=el('div','palette-more',box);palette.hidden=true;expand.onclick=()=>palette.hidden=!palette.hidden;
  const swatches=[...box.querySelectorAll('.swatch')];
  let selected=null;
  const pin=(i,color)=>{colors[i]=color;prefs.set('palette.'+t,colors);st.c=color;save()};
  for(const color of ['#202020','#626262','#a9a9a9','#ffffff','#783e32','#b85d34','#f49324','#ffde00','#b8db36','#44ae65','#2e7063','#2fbdc1','#68c8ff','#3268ba','#6252ad','#9b77cf','#ed83c0','#b53364','#dc4140','#ffac9a']){
    const p=el('button','swatch',palette);p.draggable=true;p.style.setProperty('--c',color);p.title='Pin '+color+' to a shortcut';p.setAttribute('aria-label',p.title);
    p.ondragstart=e=>e.dataTransfer.setData('application/x-margins-color',color);
    p.onclick=()=>{selected=color;swatches.forEach(b=>b.classList.add('pin-target'));p.setAttribute('aria-pressed','true')};
  }
  swatches.forEach((b,i)=>{const use=b.onclick;b.onclick=()=>selected?pin(i,selected):use();b.ondragover=e=>e.preventDefault();b.ondrop=e=>{e.preventDefault();const color=e.dataTransfer.getData('application/x-margins-color');if(/^#[0-9a-f]{6}$/i.test(color))pin(i,color)}});
  if(t==='hl'){const l=el('label','highlight-mode',box,'Text '),check=el('input','',l);check.type='checkbox';check.checked=settings.textHighlight;check.onchange=()=>{settings.textHighlight=check.checked;prefs.set('features',settings)}}
  const spec=WIDTHS[t]||WIDTHS.pen;
  const values=[spec.min,...spec.presets,spec.max], positions=[0,16,50,84,100];
  const interpolate=(value,from,to)=>{
    const i=from.findIndex((v,i)=>i>0 && value<=v);
    if(i<0)return to.at(-1);
    const fraction=Math.max(0,(value-from[i-1])/(from[i]-from[i-1]));
    return to[i-1]+fraction*(to[i]-to[i-1]);
  };
  const track=el('span','width-track',box);
  const r=el('input','range',track);
  Object.assign(r,{type:'range',min:0,max:100,step:1,value:Math.round(interpolate(st.w,values,positions))});
  r.setAttribute('aria-label','Thickness');
  const ticks=el('span','width-ticks',track);
  ticks.setAttribute('aria-hidden','true');
  for(const pos of positions.slice(1,-1))el('i','',ticks).style.left=pos+'%';
  const val=el('output','',box,st.w+' pt');
  r.setAttribute('aria-valuetext',val.value);
  r.oninput=()=>{
    const pos=Number(r.value);
    const near=positions.slice(1,-1).find(n=>Math.abs(n-pos)<=2);
    st.w=Math.round(10*interpolate(near??pos,positions,values))/10;
    val.value=st.w+' pt';
    r.setAttribute('aria-valuetext',val.value);
    prefs.set('style',S.viewer.style);
  };
  r.onchange = save;
}
function bindTools(){
  for(const b of document.querySelectorAll('[data-tool-btn]'))b.onclick=()=>{
    const same=S.viewer.tool===b.dataset.toolBtn;
    const bar=$('#stylebar');
    const open=same && bar.hidden && b.dataset.toolBtn!=='cursor';
    setTool(b.dataset.toolBtn);
    bar.hidden=!open;
    if(!open)return;
    if(b.closest('#focusbar'))b.after(bar);
    else{
      $('#stage').before(bar);
      const r=b.getBoundingClientRect();
      bar.style.top=r.bottom+5+'px';
      bar.style.left=Math.max(6,Math.min(innerWidth-bar.offsetWidth-6,r.left-bar.offsetWidth/2+r.width/2))+'px';
    }
  };
}
document.addEventListener('pointerdown',e=>{if(!$('#reader').classList.contains('focus') && !e.target.closest('#stylebar,[data-tool-btn]'))$('#stylebar').hidden=true},true);
$('#undo').onclick = $('#focus-undo').onclick = () => S?.viewer.undo();
$('#redo').onclick = () => S?.viewer.redo();

/* ---------- bottom dock: where am I, margins, bookmark ---------- */
let cur = null;
function updateDock(c) {
  if (!S) return;
  cur = c;
  $('#source-page').hidden=$('#focus-source').hidden=!(c.k||S.viewer.split&&!S.viewer.spread);
  markCurrentSection();
  const m = S.meta, v = S.viewer, n = v.branch(c.row).length;
  const input = $('#page-input');
  if (document.activeElement !== input) input.value = pageLabel(m, c.row);
  $('#page-total').textContent = `/ ${pageLabel(m, m.numPages - 1)}`;
  $('#focus-split').classList.toggle('active',!!v.split);$('#split').classList.toggle('active',!!v.split); $('#focus-book').classList.toggle('active',m.bookmarks.some(b=>b.pageId===c.id));
  $('#bookmark').classList.toggle('active', m.bookmarks.some(b => b.pageId === c.id));
  $('#zoom-label').textContent = Math.round(v.activeZoom() * 100) + '%';
}
$('#page-input').onchange = e => {
  const row = parsePage(S.meta, e.target.value);
  if (row == null) toast('No such page.'); else S.viewer.goTo(row);
  e.target.blur();
};
$('#page-input').onfocus = e => e.target.select();


$('#side-add').onclick = () => S.viewer.addSidePage(prefs.get('paper', 'blank'));
$('#clip-margin').onclick=()=>{const v=S.viewer;const c=v.current(),row=v.split&&!v.spread?v.rowAt(v.y+v.vh*.45/v.z):c.row;if(!v.split&&c.k)v.goTo(row);v.update();v.startClip(row)};
for(const [id,factor] of [['zoom-in',1.15],['zoom-out',1/1.15]]){
  $('#'+id).onclick=()=>{const v=S.viewer;v.zoomActive(v.activeZoom()*factor)};
}


$('#zoom-label').onclick = () => {const v=S.viewer; v.fitActive()};

function toggleBookmark(pageId = S.viewer.current().id) {
  const m = S.meta, i = m.bookmarks.findIndex(b => b.pageId === pageId);
  if (i >= 0) m.bookmarks.splice(i, 1);
  else {
    m.bookmarks.push({ pageId, name: '' });
    m.bookmarks.sort((a, b) => { const x = S.viewer.locate(a.pageId), y = S.viewer.locate(b.pageId); return (x?.row - y?.row) || (x?.k - y?.k); });
  }
  S.saveMeta(); S.viewer.drawTicks(); S.viewer.invalidate();
  if (!$('#panel').hidden) renderPanel();
}
$('#bookmark').onclick = () => toggleBookmark();

/* ---------- contents and bookmarks panel ---------- */
let tab = 'toc', tocEdit = false;
$('#panel-toggle').onclick = () => { finishEditing();$('#panel').hidden = !$('#panel').hidden; if (!$('#panel').hidden) renderPanel(); };
$('#panel-close').onclick = () => { pinnedPanel=false;finishEditing(); $('#panel').hidden = true; };
$$('[data-tab]').forEach(b => (b.onclick = () => { if(tab==='bm' && b.dataset.tab!=='bm')commitBookmarkRemovals();finishEditing(); tab = b.dataset.tab; renderPanel(); }));

function finishEditing() {
  if(tab==='bm')commitBookmarkRemovals();
  if (!tocEdit || !S) return;
  tocEdit = false;
  // untouched blank entries disappear; blank ones with subheadings keep a placeholder name
  const t = S.meta.toc;
  for (let i = t.length - 1; i >= 0; i--) {
    if (t[i].title.trim()) continue;
    if (subtreeEnd(i) > i + 1) t[i].title = 'Untitled'; else t.splice(i, 1);
  }
  S.saveMeta();
}
let bookmarkObserver;
function renderPanel() {
  bookmarkObserver?.disconnect();
  if (!S) return;
  $$('[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  const body = $('#panel-body'), scroll = body.querySelector('.list')?.scrollTop || 0;
  $('#panel').classList.toggle('editing',tocEdit); body.innerHTML = '';delete body.dataset.sectionKey;
  const list = el('div', 'list', body), foot = el('div', 'foot', body);
  (tab==='web'?renderWeb:tab==='toc'?renderToc:renderBookmarks)(list,foot);markCurrentSection();
  list.scrollTop = scroll;
}
function footBar(foot, addLabel, onAdd, canEdit) {
  const bar = el('div', 'foot-bar', foot);
  const add = el('button', 'plus', bar, '+'); add.title = addLabel; add.setAttribute('aria-label', addLabel); add.onclick = onAdd;
  const edit = el('button', 'edit', bar, tocEdit ? 'Done' : 'Edit');
  edit.disabled = !tocEdit && !canEdit;
  edit.onclick = () => { if (tocEdit) finishEditing(); else tocEdit = true; renderPanel(); };
}

// The contents are a flat list with a depth on each entry; an entry's subheadings are the deeper ones that follow it.
const MAX_LEVEL = 3;
function subtreeEnd(i) {
  const t = S.meta.toc; let j = i + 1;
  while (j < t.length && t[j].level > t[i].level) j++;
  return j;
}
function focusEntry(id) {
  requestAnimationFrame(() => {
    const input = $(`[data-entry="${id}"] .grow`);
    input?.focus(); input?.scrollIntoView({ block: 'nearest' });
  });
}
function addEntry(row = S.viewer.headingRow()) {          // a new top-level heading, placed in page order
  const t = S.meta.toc;
  let at = t.findIndex(e => e.level === 0 && e.row > row); if (at < 0) at = t.length;
  const entry = { id: uid(), title: '', row, level: 0 };
  t.splice(at, 0, entry);
  tocEdit = true; S.saveMeta(); renderPanel(); focusEntry(entry.id);
}
function addSubEntry(i) {
  const t = S.meta.toc, parent = t[i], end = subtreeEnd(i);
  const here = S.viewer.headingRow();
  const entry = { id: uid(), title: '', row: here, level: parent.level + 1 };
  t.splice(end, 0, entry); parent.collapsed = false;
  S.saveMeta(); renderPanel(); focusEntry(entry.id);
}
function indent(i, by) {
  const t = S.meta.toc, end = subtreeEnd(i), sub = t.slice(i, end);
  if (by > 0 && !(i > 0 && t[i - 1].level >= t[i].level && Math.max(...sub.map(e => e.level)) < MAX_LEVEL)) return;
  if (by < 0 && t[i].level === 0) return;
  if (by > 0) for (let j = i - 1; j >= 0; j--) if (t[j].level === t[i].level) { t[j].collapsed = false; break; }
  sub.forEach(e => (e.level += by));
}
function moveEntry(i, dir) {                // swap with the neighbouring sibling, subheadings travelling along
  const t = S.meta.toc, level = t[i].level, end = subtreeEnd(i);
  if (dir > 0) {
    if (end >= t.length || t[end].level !== level) return;
    const next = t.splice(end, subtreeEnd(end) - end); t.splice(i, 0, ...next);
  } else {
    let p = i - 1; while (p >= 0 && t[p].level > level) p--;
    if (p < 0 || t[p].level !== level) return;
    const mine = t.splice(i, end - i); t.splice(p, 0, ...mine);
  }
}
function deleteEntry(i) {
  const t = S.meta.toc, end = subtreeEnd(i);
  for (let j = i + 1; j < end; j++) t[j].level--;
  t.splice(i, 1);
}

function markCurrentSection(){
  if(!S||tab!=='toc'||tocEdit)return;
  const row=S.viewer.headingRow(),body=$('#panel-body'),key=row+'/'+settings.currentSection;
  if(body.dataset.sectionKey===key)return;body.dataset.sectionKey=key;
  let chosen=null;
  for(const entry of S.meta.toc)if(entry.row<=row&&(!chosen||entry.row>=chosen.row)&&$('#panel-body [data-entry="'+CSS.escape(entry.id)+'"]'))chosen=entry;
  for(const item of $$('#panel-body [data-entry]'))item.classList.toggle('current-section',!!settings.currentSection&&item.dataset.entry===chosen?.id);
}
function renderToc(list, foot) {
  const m = S.meta;
  if (!m.toc.length) el('p', 'muted', list, 'No contents yet. Press + to add a heading for this page.');
  let hideBelow = Infinity;
  m.toc.forEach((t, i) => {
    if (!tocEdit) {
      if (t.level > hideBelow) return;
      hideBelow = t.collapsed ? t.level : Infinity;
    }
    const item = el('div', `entry level-${t.level}`, list); item.style.paddingLeft = t.level * 16 + 'px'; item.dataset.entry = t.id;
    if (!tocEdit) {
      const parent = subtreeEnd(i) > i + 1;
      const fold = el('button', 'fold' + (parent ? '' : ' none') + (t.collapsed ? ' closed' : ''), item, parent ? '⌄' : '');
      if (parent) { fold.setAttribute('aria-label', (t.collapsed ? 'Expand ' : 'Collapse ') + t.title); fold.onclick = () => { t.collapsed = !t.collapsed; S.saveMeta(); renderPanel(); }; }
      else fold.tabIndex = -1;
      const go = el('button', 'go', item, t.title || 'Untitled');
      go.title = 'Page ' + pageLabel(m, t.row);
      go.onclick = () => S.viewer.goTo(t.row);
      if(m.bookmarks.some(b=>b.pageId==='p'+t.row)){const flag=el('span','toc-book',item);flag.innerHTML=$('#bookmark').innerHTML;flag.title='Bookmarked page'}
      return;
    }
    const line = el('div', 'edit-line', item);
    const name = el('input', 'grow', line); name.value = t.title; name.placeholder = 'Title'; name.setAttribute('aria-label', 'Title');
    const num = el('input', 'pg', line); num.value = pageLabel(m, t.row); num.setAttribute('aria-label', 'Page number'); num.title = 'Page number';
    name.oninput = () => { t.title = name.value; S.saveMeta(); };
    num.onchange = () => {
      const r = parsePage(m, num.value);
      if (r == null) { toast('No such page.'); num.value = pageLabel(m, t.row); } else { t.row = r; S.saveMeta(); }
    };
    num.onfocus = () => num.select();
    name.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); num.focus(); } };
    num.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); num.blur(); } };
    const bar = el('div', 'edit-bar', item);        // shown for the entry being edited
    const grip=el('button','grip',line,'☰');line.prepend(grip);grip.title='Drag to reorder';grip.setAttribute('aria-label','Reorder '+(t.title||'heading'));bindReorder(grip,t);
    if(t.level<MAX_LEVEL)el('button','sub',bar,'＋ Subheading').onclick=()=>addSubEntry(i);
    trash(line,'Remove heading',()=>{deleteEntry(i);S.saveMeta();renderPanel()});
  });

  if (tocEdit) {
    const lab = el('label', '', foot, 'Book page 1 is PDF page ');
    const off = el('input', 'pg', lab); off.type = 'number'; off.min = 1; off.max = m.numPages; off.value = m.pageOffset + 1;
    off.onchange = () => { m.pageOffset = Math.max(0, Math.min(m.numPages - 1, (+off.value || 1) - 1)); S.saveMeta(); renderPanel(); S.viewer.invalidate(); };
  }
  footBar(foot, 'Add a heading for this page', () => addEntry(), m.toc.length);
}

async function importOutline(state) {
  const {pdf,meta:m}=state;
  const outline=await pdf.getOutline();
  if(!outline?.length)return;
  const out = [];
  const walk = async (nodes, level) => {
    for (const n of nodes) {
      const row = n.dest ? await destRow(pdf, n.dest) : null;
      if (row != null && row >= 0 && row < m.numPages) out.push({ id: uid(), title: n.title.trim() || 'Untitled', row, level: Math.min(level, MAX_LEVEL), collapsed: false });
      if (n.items?.length) await walk(n.items, level + 1);
    }
  };
  await walk(outline, 0);
  if(S===state && !m.toc.length)m.toc.push(...out);
}

const pendingBookmarks=new Set();
function commitBookmarkRemovals(){
  if(S&&pendingBookmarks.size){S.meta.bookmarks=S.meta.bookmarks.filter(b=>!pendingBookmarks.has(b.pageId));S.saveMeta();S.viewer.drawTicks();S.viewer.invalidate()}
  pendingBookmarks.clear();
}
function renderBookmarks(list, foot) {
  const m = S.meta, v = S.viewer;
  const shown = m.bookmarks.filter(b => v.locate(b.pageId));   // hidden while their page is deleted or removed
  if (!shown.length) el('p', 'muted', list, 'No bookmarks yet. Press + to bookmark this page.');
  bookmarkObserver=new IntersectionObserver(entries=>{
    for(const entry of entries)if(entry.isIntersecting){
      bookmarkObserver.unobserve(entry.target);
      bookmarkPreview(entry.target,entry.target.dataset.page);
    }
  },{root:list,rootMargin:'300px'});
  for (const b of shown) {
    const item = el('div', 'entry bookmark-item', list), fallback = 'Page ' + v.label(b.pageId);
    const [w,h]=v.meta.sizes[v.locate(b.pageId).row];
    const preview=el('button','bookmark-cover',item);
    preview.dataset.page=b.pageId;
    preview.style.aspectRatio=w+'/'+h;
    preview.setAttribute('aria-label','Open '+fallback);
    preview.onclick=()=>v.goToId(b.pageId);
    bookmarkObserver.observe(preview);
    const wrap=el('div','bookmark-frame',item);wrap.append(preview);
    const flag=el('button','bookmark-flag icon',wrap);flag.innerHTML=$('#bookmark').innerHTML;flag.title='Toggle bookmark';flag.setAttribute('aria-label',flag.title);
    const refresh=()=>{const saved=!pendingBookmarks.has(b.pageId);flag.setAttribute('aria-pressed',saved);item.classList.toggle('pending',!saved)};
    flag.onclick=()=>{if(pendingBookmarks.has(b.pageId))pendingBookmarks.delete(b.pageId);else pendingBookmarks.add(b.pageId);refresh()};refresh();
    el('small','bookmark-page',item,fallback);
    const name=el('input','bookmark-name',item);name.value=b.name||'';name.placeholder='Add title';name.setAttribute('aria-label','Bookmark title for '+fallback);
    name.oninput=()=>{b.name=name.value;S.saveMeta()};name.onkeydown=e=>{if(e.key==='Enter')name.blur()};
  }
  footBar(foot, 'Bookmark this page', () => {
    const id = v.current().id;
    if (m.bookmarks.some(b => b.pageId === id)) toast('This page is already bookmarked.'); else toggleBookmark(id);
  }, false);foot.querySelector(".edit")?.remove();
}

/* ---------- search ---------- */
let found = { hits: [], q: '' }, at = -1, typeT, serial = 0;
function openSearch() { $('#search').hidden = false; $('#search-input').focus(); $('#search-input').select(); }
function closeSearch() {
  if(S){S.viewer.searchRows=null;S.viewer.drawTicks()}S?.search.cancel(); S?.viewer.setSearch(null);
  $('#search').hidden = true; $('#search-input').value = ''; $('#search-results').innerHTML = ''; $('#search-status').textContent = '';
  found = { hits: [], q: '' }; at = -1;
}
function runSearch() {
  at = -1; S.viewer.setSearch(null);
  let shown = 0;
  $('#search-results').innerHTML = '';
  S.search.run($('#search-input').value, all => {
    const r = { ...all, hits: all.hits.filter(h => !S.viewer.removed.has(h.row)) };
    found = r;S.viewer.searchRows=new Set(r.hits.map(h=>h.row));S.viewer.drawTicks();
    const list = $('#search-results');
    for (; shown < Math.min(r.hits.length, 500); shown++) {
      const h = r.hits[shown], i = shown, b = el('button', 'result', list);
      el('span', 'num', b, pageLabel(S.meta, h.row));
      const t = el('span', '', b, '…' + h.before); el('mark', '', t, h.match); t.append(h.after + '…');
      b.onclick = () => show(i);
    }
    status();
    if (r.hits.length && at < 0) {
      const here = S.viewer.current().row, i = r.hits.findIndex(h => h.row >= here);
      if (i >= 0 || r.done) show(Math.max(i, 0));
    }
  }).catch(e => fail('Search failed.', e));
}
function status() {
  const { hits, done, q, noText } = found;
  $('#search-status').textContent = !q ? '' : noText ? 'This PDF has no searchable text (likely a scan).'
    : `${at >= 0 ? `${at + 1} of ` : ''}${hits.length} match${hits.length === 1 ? '' : 'es'}${done ? '' : ` · scanning ${found.at}/${found.n}`}`;
}
async function show(i) {
  if (!found.hits.length) return;
  at = (i + found.hits.length) % found.hits.length;
  const h = found.hits[at], q = found.q, v = S.viewer, search = S.search;
  $$('.result').forEach((b, j) => b.classList.toggle('active', j === at));
  $$('.result')[at]?.scrollIntoView({ block: 'nearest' });
  status();
  const mine = ++serial;
  v.setSearch({ key: mine, rects: row => search.rects(row, q, h) });
  const rects = await search.rects(h.row, q, h);
  if (mine !== serial) return;
  const r = rects.find(r => r.current);
  v.goTo(h.row);
  if (r && !v.spread) { v.y = v.top[h.row] + r.y - v.vh / v.z * 0.4; v.clampY(); v.invalidate(true); }
}
$('#search-toggle').onclick = () => ($('#search').hidden ? openSearch() : closeSearch());
$('#search-input').oninput = () => { clearTimeout(typeT); S.search.cancel(); typeT = setTimeout(runSearch, 250); };
$('#search-input').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); show(at + (e.shiftKey ? -1 : 1)); } };
$('#search-next').onclick = () => show(at + 1);
$('#search-prev').onclick = () => show(at - 1);
$('#search-close').onclick = closeSearch;

/* ---------- export ---------- */
export async function buildExport(includeMargins=true,session=S) {
  const { meta: m, pdf, viewer: v } = session;
  await v.flush();
  const strokesFor = async id => (await v.loadInk(id)).map(({ t, c, w, p }) => ({ t, c, w, p }));
  const mainInk = [], rows = {};
  for (const id of [...v.inked]) {
    if (id[0] !== 'p') continue;
    const row = +id.slice(1);
    if (v.removed.has(row)) continue;
    const strokes = await strokesFor(id);
    if (!strokes.length) continue;
    const [a, b, c, d, e, f] = (await pdf.getPage(row + 1)).getViewport({ scale: 1 }).transform;
    const det = a * d - b * c;           // invert: displayed coordinates -> PDF user space
    mainInk.push({ row, strokes, matrix: [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det] });
  }
  for (const [row, list] of Object.entries(m.branches)) {
    if (v.removed.has(+row)||!includeMargins) continue;
    rows[row] = { w: m.sizes[row][0], h: m.sizes[row][1], pages: [] };
    for (const b of list) rows[row].pages.push({ paper: b.paper, clip:b.clip,clips:b.clips, strokes: await strokesFor(b.id) });
  }
  const bookmarks = m.bookmarks.flatMap(b => { const l = v.locate(b.pageId); return l && (includeMargins||!l.k) ? [{ ...l, title: b.name || 'Page ' + v.label(b.pageId) }] : []; });
  const bytes = await (await db.get('files', m.id)).arrayBuffer();
  const job = { bytes, password: session.password, mainInk, rows, removed: [...v.removed], toc: m.toc, bookmarks };
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./export-worker.js', import.meta.url));
    w.onmessage = ({ data }) => {
      if (data.status) return toast(data.status, 0);
      w.terminate();
      data.error ? reject(new Error(data.error)) : resolve(new Blob([data.out], { type: 'application/pdf' }));
    };
    w.onerror = e => { w.terminate(); reject(new Error(e.message)); };
    w.postMessage(job, [bytes]);
  });
}
function saveDownload(blob,name){
  const url=URL.createObjectURL(blob),a=el('a','',document.body);
  a.href=url;a.download=name+'.pdf';a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
}
async function downloadLibraryBook(meta){
  const blob=await db.get('files',meta.id);let password='';
  const task=loadPdf(new Uint8Array(await blob.arrayBuffer()),p=>password=p);
  try{
    const pdf=await task.promise,removed=new Set(meta.removed||[]);
    const viewer={meta,removed,inked:(await db.inkKeys(meta.id)).map(key=>key.slice(meta.id.length+1)),
      flush:async()=>{},loadInk:async id=>(await db.get('ink',meta.id+'/'+id))||[],
      locate:Viewer.prototype.locate,label:Viewer.prototype.label,hooks:{pageLabel:row=>pageLabel(meta,row)}};
    saveDownload(await buildExport(true,{meta,pdf,viewer,password}),meta.name);
  }finally{await task.destroy()}
}
$('#export').onclick = async () => {
  const btn = $('#export'), name = S.meta.name;
  let include=true;if(Object.values(S.meta.branches).some(list=>list.length)){const dlg=document.createElement('dialog');document.body.append(dlg);const h=el('h2','',dlg,'Download PDF');const result=await new Promise(resolve=>{for(const [label,val] of [['Include margins','with'],['Original pages only','without'],['Cancel','cancel']])el('button','',dlg,label).onclick=()=>dlg.close(val);dlg.onclose=()=>resolve(dlg.returnValue);dlg.showModal()});dlg.remove();if(!['with','without'].includes(result))return;include=result==='with'}
  btn.disabled = true; toast('Preparing export…', 0);
  try {
    saveDownload(await buildExport(include),name);
    toast('Exported to your Downloads folder.');
  } catch (e) { fail('Export failed: ' + e.message, e); }
  btn.disabled = false;
};

/* ---------- keyboard ---------- */
addEventListener('keydown', e => {
  if (!S?.viewer || $('#prefs').open) return;
  const v = S.viewer, mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (mod && k === 'f') { e.preventDefault(); return openSearch(); }
  if (e.key === 'Escape') {
    if (!$('#pagemenu').hidden) closePageMenu();
    else if (!$('#search').hidden) closeSearch();
    else if ($('#reader').classList.contains('focus')) setFocus(false);
    else { v.clearSelection(); finishEditing(); $('#panel').hidden = true; }
    return;
  }
  if (mod && (k === '=' || k === '+')) { e.preventDefault(); return v.zoomActive(v.activeZoom()*1.2); }
  if (mod && k === '-') { e.preventDefault(); return v.zoomActive(v.activeZoom()/1.2); }
  if (mod && k === '0') { e.preventDefault(); return v.split?v.fitActive():v.fitWidth(); }
  if (e.target.matches('input, select, textarea')) return;
  if (mod && k === 'z') { e.preventDefault(); return e.shiftKey ? v.redo() : v.undo(); }
  if (mod && k === 'y') { e.preventDefault(); return v.redo(); }
  if (mod && k === 'c' && v.sel) { e.preventDefault(); v.copy(); return toast('Copied'); }
  if (mod && k === 'x' && v.sel) { e.preventDefault(); v.copy(); return v.deleteSelection(); }
  if(mod && k==='v' && v.pendingClip && settings.clip){e.preventDefault();if(!v.placeClip(v.current()))toast('Choose a Margin to paste the clip.');return}
  if (mod && k === 'v' && v.clipboard) { e.preventDefault(); return v.paste(); }
  if (mod) return;
  if ((k === 'delete' || k === 'backspace') && v.sel) { e.preventDefault(); return v.deleteSelection(); }
  const tools = { p: 'pen', h: 'hl', e: 'eraser', l: 'lasso' };
  if (tools[k]) return setTool(tools[k]);
  if (k === 'b') return toggleBookmark();
  if (k === 'f') return setFocus(!$('#reader').classList.contains('focus'));
  if (k === 'n') return $('#side-add').click();
  if (k === 'arrowright') { e.preventDefault(); return v.step(1); }
  if (k === 'arrowleft') { e.preventDefault(); return v.step(-1); }
  if (k === 'arrowdown' || k === 'arrowup') { e.preventDefault(); return v.scrollBy(0, k === 'arrowdown' ? 90 : -90); }
  if (k === 'pagedown' || k === 'pageup' || k === ' ') { e.preventDefault(); return v.scrollBy(0, (k === 'pageup' || e.shiftKey ? -1 : 1) * v.vh * 0.88); }
  if (k === 'home') return v.goTo(0);
  if (k === 'end') return v.goTo(S.meta.numPages - 1);
});

addEventListener('resize', () => { if (S?.viewer?.vh) { S.viewer.resize(); S.viewer.invalidate(true); } });
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // When a newer version of the app has installed, switch to it right away if nothing is open.
  const had = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!had) return;
    if (!S) location.reload(); else toast('Margins was updated. Close and reopen it to use the new version.', 6000);
  });
  navigator.serviceWorker.register('sw.js').catch(console.warn);
}
const settings=Object.assign({currentSection:true,cursor:true,eraser:false,pointErase:false,eraseSize:14,webSearch:false,acrossLines:false,textHighlight:false,euro:false,splitView:true,focusRedo:false,focusTheme:false,focusSearch:false,focusDownload:false,shelves:true,clip:true,edgePanel:true,focusPanel:true,focusWidth:false,gesture:true,snap:true,pen:true,italic:false,pencil:false,hl:true},prefs.get('features',{}));
function trash(parent,label,fn){const b=el('button','trash icon',parent);b.title=label;b.setAttribute('aria-label',label);b.innerHTML='<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 10v7m4-7v7"/></svg>';b.onclick=fn}
function bindReorder(grip,entry){
 let target=null,after=false;
 grip.onpointerdown=e=>{e.preventDefault();grip.setPointerCapture(e.pointerId);grip.classList.add('dragging')};
 grip.onpointermove=e=>{if(!grip.hasPointerCapture(e.pointerId))return;const list=grip.closest('.list'),box=list.getBoundingClientRect();if(e.clientY<box.top+26)list.scrollTop-=12;if(e.clientY>box.bottom-26)list.scrollTop+=12;const row=document.elementFromPoint(e.clientX,e.clientY)?.closest('[data-entry]');target?.classList.remove('drop-before','drop-after');target=row; if(!row)return;const r=row.getBoundingClientRect();after=e.clientY>r.top+r.height/2;row.classList.add(after?'drop-after':'drop-before')};
 grip.onpointercancel=()=>{target?.classList.remove('drop-before','drop-after');target=null;grip.classList.remove('dragging')};
 grip.onpointerup=()=>{const t=S.meta.toc,i=t.indexOf(entry),j=t.findIndex(x=>x.id===target?.dataset.entry),end=subtreeEnd(i);grip.onpointercancel();if(j<0||j>=i&&j<end)return;const level=t[j].level,at=after?subtreeEnd(j):j,group=t.splice(i,end-i);const delta=Math.min(level-entry.level,MAX_LEVEL-Math.max(...group.map(e=>e.level)));group.forEach(e=>e.level+=delta);t.splice(at>i?at-group.length:at,0,...group);S.saveMeta();renderPanel()};
 grip.onkeydown=e=>{if(!['ArrowUp','ArrowDown'].includes(e.key))return;e.preventDefault();moveEntry(S.meta.toc.indexOf(entry),e.key==='ArrowUp'?-1:1);S.saveMeta();renderPanel()}
}
async function bookmarkPreview(item,id){
  const viewer=S.viewer,loc=viewer.locate(id);if(!loc)return;
  const c=el('canvas','bm-preview',item),[w,h]=viewer.meta.sizes[loc.row],scale=600/w;
  c.width=600;c.height=Math.ceil(h*scale);const ctx=c.getContext('2d');
  try{
    if(loc.k){const b=viewer.branch(loc.row)[loc.k-1];viewer.paintPaper(ctx,w,h,scale,b.paper);await viewer.drawClips(ctx,b,scale)}
    else{const page=await viewer.pdf.getPage(loc.row+1);if(!c.isConnected)return;await page.render({canvasContext:ctx,viewport:page.getViewport({scale})}).promise}
    const strokes=await viewer.loadInk(id),highlights=strokes.filter(s=>s.t==='hl');
    if(highlights.length){
      const layer=document.createElement('canvas');layer.width=c.width;layer.height=c.height;
      const color=layer.getContext('2d');color.scale(scale,scale);for(const s of highlights)drawStroke(color,s,1);
      ctx.save();ctx.globalCompositeOperation='multiply';ctx.globalAlpha=HL_ALPHA;ctx.drawImage(layer,0,0);ctx.restore();
    }
    ctx.setTransform(scale,0,0,scale,0,0);for(const s of strokes)if(s.t!=='hl')drawStroke(ctx,s);
  }catch(error){if(c.isConnected)console.warn('Bookmark preview unavailable',error)}
}
const nibIcons={cursor:['Cursor','M5 3l13 10-7 1-3 7z'],eraser:['Eraser','M3 14 14 3l7 7-11 11H8z M7 10l7 7'],
  pen:['Pen (P)','M10 3h4v11l-2 6-2-6z M10 13h4 M14 4h2v6'],
  italic:['Calligraphy','M8 4h8l2 7-6 9-6-9z M8 4l1 4h6l1-4 M12 12v8 M11.5 11.5h1v1h-1z'],
  pencil:['Pencil','M4 20l1-6L16 3l5 5L10 19z M5 14l5 5 M14 5l5 5 M8 16l8-8 M4 20l3-1'],
  hl:['Highlighter (H)','M6 4h12v7l-3 4H9l-3-4z M9 15v4l6-2v-2 M7 21h10 M7 10h10']
};
function toolButtons(){
  for(const bar of [$('#toolbar .mid'),$('#focusbar')]){
    for(const [id,[title,path]] of Object.entries(nibIcons)){
      let b=bar.querySelector('[data-tool-btn="'+id+'"]');
      if(!b){b=document.createElement('button');b.className='icon';b.dataset.toolBtn=id;bar.insertBefore(b,bar.querySelector('[data-tool-btn="hl"]'))}
      b.title=title;b.setAttribute('aria-label',title);b.hidden=!settings[id];
      b.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+path+'"/></svg>';
    }
  }
  bindTools();
}
function syncFeatures(){
  $('[data-tab=web]').hidden=!settings.webSearch;if(!settings.webSearch&&tab==='web')tab='toc';
  $('#split').hidden=$('#focus-split').hidden=!settings.splitView;
  if(!settings.splitView&&S?.viewer.split)S.viewer.toggleSplit();
  for(const [key,id] of [['focusRedo','redo'],['focusTheme','theme'],['focusSearch','search'],['focusDownload','download']])$('#focus-'+id).hidden=!settings[key];
  $('#clip-margin').hidden=!settings.clip;$('#focus-panel').hidden=!settings.focusPanel;
  $('#reader').classList.toggle('focus-width',settings.focusWidth);
}
function renderSettings(){
  const box=$('#options');box.replaceChildren();
  const nibs={eraser:'Eraser toolbar button',pen:'Pen',italic:'Calligraphy pen',pencil:'Pencil',hl:'Highlighter'};
  for(const [heading,items] of Object.entries({'Library':{shelves:'Shelves'},'Writing tools':nibs,'Reading and annotation':{splitView:'Two-page view',dimPages:'Apply dark mode to PDF pages',snap:'Hold to straighten lines and shapes',gesture:'Swipe beyond the edge to add a Margin',clip:'Clip to Margin',currentSection:'Highlight current section in Contents',webSearch:'Web search tab',acrossLines:'Continue ink highlights across text lines',textHighlight:'Highlight text selections',euro:'Adaptive pen smoothing (One Euro)'},'Fullscreen':{edgePanel:'Reveal sidebar at the left edge',focusPanel:'Show sidebar button in toolbar',focusWidth:'Show thickness in the pen palette',focusRedo:'Redo button',focusTheme:'Theme button',focusSearch:'Search button',focusDownload:'Download button'}})){
    const group=el('section','settings-group',box);el('h2','',group,heading);
    for(const [key,label] of Object.entries(items)){
      const l=el('label','setting',group,label),input=el('input','',l);input.type='checkbox';input.checked=key==='dimPages'?prefs.get('dimPages',true):settings[key];
      input.onchange=()=>{if(key==='dimPages'){prefs.set(key,input.checked);applyTheme();return}settings[key]=input.checked;if(!['pen','italic','pencil','hl'].some(k=>settings[k])){settings[key]=true;input.checked=true}prefs.set('features',settings);toolButtons();syncFeatures();if(S){if(!settings[S.viewer.tool]&&S.viewer.tool!=='cursor')setTool('cursor');renderPanel();renderStyles()}};
    }
  }
  const eraseGroup=el('section','settings-group',box);el('h2','',eraseGroup,'Eraser');eraserControls(eraseGroup);
  if(!S)libraryActions(box);
}
async function libraryActions(box){
  const group=el('section','settings-group',box);el('h2','',group,'Library recovery');
  el('button','',group,'Back up library').onclick=async()=>{try{
    const blob=await backupLibrary(),url=URL.createObjectURL(blob),a=el('a','',document.body);
    a.href=url;a.download='Margins-'+new Date().toISOString().slice(0,10)+'.margins';a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
  }catch(e){fail('Could not back up library.',e)}};
  el('button','',group,'Restore backup').onclick=()=>{const f=document.createElement('input');f.type='file';f.accept='.margins';
    f.onchange=async()=>{if(!f.files[0]||!confirm('Replace this library and its settings with the selected backup?'))return;
      try{await restoreLibrary(f.files[0]);location.reload()}catch(e){fail(e.message,e)}};f.click()};
  const docs=await db.allDocs();el('h2','',group,'Recently deleted');
  let count=0;for(const d of docs){
    const recover=(label,restore)=>{count++;const row=el('div','setting',group,label);el('button','',row,'Restore').onclick=async()=>{restore();await db.put('docs',d.id,d);renderSettings();showLibrary()}};
    if(d.deleted){recover(d.name,()=>delete d.deleted);continue}
    for(const t of d.deletedMargins||[])recover(d.name+' · Margin on page '+(t.row+1),()=>{const pages=d.branches[t.row]||=[];pages.splice(Math.min(t.index,pages.length),0,t.page);d.deletedMargins=d.deletedMargins.filter(x=>x!==t)});
  }
  if(!count)el('small','muted',group,'No deleted items.');
}
function eraserControls(box){
  const mode=el('select','',box);mode.setAttribute('aria-label','Eraser mode');
  mode.add(new Option('Stroke eraser','stroke'));mode.add(new Option('Point eraser','point'));mode.value=settings.pointErase?'point':'stroke';
  const size=el('input','',box);Object.assign(size,{type:'range',min:3,max:64,value:settings.eraseSize,hidden:!settings.pointErase});size.setAttribute('aria-label','Point eraser diameter');
  size.title='Point eraser diameter';mode.onchange=()=>{settings.pointErase=mode.value==='point';size.hidden=!settings.pointErase;prefs.set('features',settings)};
  size.oninput=()=>{settings.eraseSize=Number(size.value);prefs.set('features',settings)};
}
$('#reader-settings').innerHTML=$('#settings').innerHTML;
$('#settings').onclick=$('#reader-settings').onclick=()=>{renderSettings();$('#prefs').showModal()};
$('#done-prefs').onclick=()=>$('#prefs').close();
$('#prefs').onclose=()=>{if(!S)showLibrary()};
for(const [id,target] of [['redo','#redo'],['theme','#toolbar .theme-toggle'],['search','#search-toggle'],['download','#export']]){
  const b=$('#focus-'+id),source=$(target);b.innerHTML=source.innerHTML;b.title=b.getAttribute('aria-label');b.onclick=()=>source.click();
}
let pinnedPanel=false;
$('#focus-panel').innerHTML=$('#panel-toggle').innerHTML;
$('#focus-panel').onclick=()=>{pinnedPanel=!pinnedPanel;$('#panel').hidden=!pinnedPanel;if(pinnedPanel)renderPanel();else commitBookmarkRemovals()};
$('#focus-split').innerHTML=$('#split').innerHTML;$('#focus-split').onclick=()=>$('#split').click();
$('#reader').addEventListener('pointermove',e=>{
  if(e.pointerType!=='mouse'||!settings.edgePanel||pinnedPanel||!$('#reader').classList.contains('focus'))return;
  const panel=$('#panel');
  if(panel.hidden&&e.clientX<12){panel.hidden=false;renderPanel()}
  else if(!panel.hidden&&e.clientX>panel.getBoundingClientRect().right+10 && !e.buttons){finishEditing();panel.hidden=true}
});
syncFeatures();
$('#focus-book').innerHTML=$('#bookmark').innerHTML;$('#focus-book').onclick=()=>toggleBookmark();$('#focus-add').onclick=()=>$('#side-add').click();
$('#split').onclick=()=>{const v=S.viewer;v.toggleSplit();v.invalidate(true)};
toolButtons();

applyTheme();
window.margins = { get state() { return S; }, importFiles, buildExport };
initializeReaderControls();
if (location.protocol !== 'file:') route();

function renderWeb(list){
  const form=el('form','web-form',list),input=el('input','',form),submit=el('button','',form,'Search');input.type='search';input.placeholder='Search the web';input.required=true;
  const results=el('div','web-results',list);
  let serial=0;
  form.onsubmit=async e=>{e.preventDefault();const q=input.value.trim(),token=++serial;if(!q)return;results.replaceChildren();
    const link=(title,url)=>{const a=el('a','',results,title);a.href=url;a.target='_blank';a.rel='noopener noreferrer'};
    link('Search the web for “'+q+'”','https://www.bing.com/search?q='+encodeURIComponent(q));
    try{const url=new URL('https://en.wikipedia.org/w/api.php');url.search=new URLSearchParams({action:'opensearch',format:'json',origin:'*',search:q,limit:6});const response=await fetch(url);const data=await response.json();
      if(token!==serial)return;for(let i=0;i<data[1].length;i++)if(data[3][i]?.startsWith('https://en.wikipedia.org/'))link(data[1][i],data[3][i])
    }catch{/* The direct search link also works when suggestions are unavailable. */}
  };
}
function initializeReaderControls(){
  const source=()=>{const v=S?.viewer;if(!v)return;const row=v.split&&!v.spread?v.marginRow:v.current().row;if(v.split)v.showSpread(row);else v.goTo(row)};
  for(const [id,anchor] of [['source-page','#side-add'],['focus-source','#focus-add']]){
    const b=el('button','icon');b.id=id;b.hidden=true;b.title='Back to source page';b.setAttribute('aria-label',b.title);b.textContent='↤';$(anchor).after(b);b.onclick=source;
  }
  const stage=$('#stage'),panel=$('#panel'),grip=el('div','sidebar-grip',panel);grip.title='Resize sidebar';
  const width=prefs.get('panelWidth',null);if(width)stage.style.setProperty('--panel-w','min('+width+'px,70vw)');
  grip.onpointerdown=e=>{e.preventDefault();grip.setPointerCapture(e.pointerId)};
  grip.onpointermove=e=>{if(grip.hasPointerCapture(e.pointerId)){const w=Math.round(Math.max(180,Math.min(innerWidth*.7,e.clientX-panel.getBoundingClientRect().left)));stage.style.setProperty('--panel-w',w+'px');prefs.set('panelWidth',w)}};
  const bar=$('#focusbar'),handle=el('button','dock-grip',bar,'☰');bar.prepend(handle);handle.title='Drag toolbar';handle.setAttribute('aria-label',handle.title);
  let dock=prefs.get('focusDock',{edge:'right',position:0});
  function place(){
    if(bar.hidden)return;
    const edge=dock.edge,h=edge==='top'||edge==='bottom';bar.classList.toggle('horizontal',h);
    const parent=bar.offsetParent||stage,w=parent.clientWidth,bh=parent.clientHeight;
    const x=h?8+dock.position*Math.max(0,w-bar.offsetWidth-16):edge==='left'?8:w-bar.offsetWidth-8;
    const y=h?(edge==='top'?8:bh-bar.offsetHeight-8):8+dock.position*Math.max(0,bh-bar.offsetHeight-16);
    Object.assign(bar.style,{left:x+'px',top:y+'px',right:'auto',bottom:'auto'});
    const search=$('#search');if($('#reader').classList.contains('focus')){
      const bounds=bar.getBoundingClientRect(),stageBox=stage.getBoundingClientRect();
      search.style.right=edge==='right'?bar.offsetWidth+24+'px':'25px';
      search.style.top=edge==='top'?Math.max(10,bounds.bottom-stageBox.top+8)+'px':'10px';
      search.style.maxHeight=edge==='bottom'?'calc(100% - '+(bar.offsetHeight+28)+'px)':'';
    }else{search.style.right=search.style.top=search.style.maxHeight=''}
  }
  handle.onpointerdown=e=>{e.preventDefault();handle.setPointerCapture(e.pointerId)};
  handle.onpointermove=e=>{if(!handle.hasPointerCapture(e.pointerId))return;
    const r=bar.offsetParent.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top;
    const edge=[['left',x],['right',r.width-x],['top',y],['bottom',r.height-y]].sort((a,b)=>a[1]-b[1])[0][0];
    const h=edge==='top'||edge==='bottom';bar.classList.toggle('horizontal',h);
    dock={edge,position:Math.max(0,Math.min(1,((h?x:y)-15)/Math.max(1,h?r.width-bar.offsetWidth-16:r.height-bar.offsetHeight-16)))};place()};
  handle.onpointerup=()=>prefs.set('focusDock',dock);
  new ResizeObserver(place).observe(bar);addEventListener('resize',place);
}

function enableTouchFiling(card,id){
  let timer,target,dragging=false,start=null,suppress=false;
  const clear=()=>{clearTimeout(timer);target?.classList.remove('drop-shelf');card.classList.remove('filing');target=null;start=null;dragging=false};
  card.addEventListener('touchstart',e=>{
    clear();if(e.touches.length!==1||!e.target.closest('.cover'))return;
    const t=e.touches[0];start=[t.clientX,t.clientY];
    timer=setTimeout(()=>{dragging=true;card.classList.add('filing')},360);
  },{passive:true});
  card.addEventListener('touchmove',e=>{
    if(!start)return;const t=e.touches[0];
    if(!dragging){if(Math.hypot(t.clientX-start[0],t.clientY-start[1])>8)clear();return}
    e.preventDefault();const hit=document.elementFromPoint(t.clientX,t.clientY);
    if(hit?.closest('#shelf-end'))offerShelf();
    target?.classList.remove('drop-shelf');target=hit?.closest('.shelf')||(hit?.closest('#shelf-end')?$('#grid').lastElementChild:null);
    target?.classList.add('drop-shelf');
    if(t.clientY<60||t.clientY>innerHeight-60)$('#library').scrollTop+=t.clientY<60?-20:20;
  },{passive:false});
  card.addEventListener('touchend',e=>{
    if(dragging){
      e.preventDefault();suppress=true;
      if(target){const key=target.dataset.shelf;moveBook(id,shelfList().find(s=>s.id===key)||(draftShelf?.id===key?draftShelf:{id:''}))}
      setTimeout(()=>suppress=false,320);
    }clear();
  },{passive:false});
  card.addEventListener('touchcancel',clear);
  card.addEventListener('click',e=>{if(suppress){e.preventDefault();e.stopPropagation()}},true);
}
