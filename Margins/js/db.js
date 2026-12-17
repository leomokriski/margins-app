// IndexedDB storage. Everything stays on this device.
let dbp;
function open() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('margins', 1);
    r.onupgradeneeded = () => {
      for (const s of ['docs', 'files', 'ink', 'text']) r.result.createObjectStore(s);
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function run(stores, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(stores, mode);
    let out;
    try{out=fn(t)}catch(error){t.abort();rej(error);return}
    t.oncomplete = () => res(out && 'result' in out ? out.result : out);
    t.onerror = t.onabort = () => rej(t.error);
  });
}
const docRange = id => IDBKeyRange.bound(id + '/', id + '/￿');

export const db = {
  get: (s, k) => run(s, 'readonly', t => t.objectStore(s).get(k)),
  put: (s, k, v) => run(s, 'readwrite', t => { t.objectStore(s).put(v, k); }),
  del: (s, k) => run(s, 'readwrite', t => { t.objectStore(s).delete(k); }),
  allDocs: () => run('docs', 'readonly', t => t.objectStore('docs').getAll()),
  inkKeys: id => run('ink', 'readonly', t => t.objectStore('ink').getAllKeys(docRange(id))),
  addDoc: (meta, blob) => run(['docs', 'files'], 'readwrite', t => {
    t.objectStore('docs').put(meta, meta.id);
    t.objectStore('files').put(blob, meta.id);
  }),
  removeDoc: id => run(['docs', 'files', 'ink', 'text'], 'readwrite', t => {
    t.objectStore('docs').delete(id);
    t.objectStore('files').delete(id);
    t.objectStore('text').delete(id);
    t.objectStore('ink').delete(docRange(id));
  }),
};
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

const stores = ['docs','files','ink','text'];
export async function backupLibrary() {
  const snapshot = {};
  await run(stores,'readonly',tx=>{
    for(const name of stores){
      const store=tx.objectStore(name), rows=snapshot[name]=[];
      const cursor=store.openCursor();
      cursor.onsuccess=()=>{const c=cursor.result;if(c){rows.push([c.key,c.value]);c.continue()}};
    }
  });
  const blobs=snapshot.files.map(row=>row[1]);
  snapshot.files=snapshot.files.map(([id,file])=>[id,file.size]);
  const preferences=Object.fromEntries(Object.keys(localStorage).filter(k=>k.startsWith('margins.')).map(k=>[k,localStorage[k]]));
  const json=JSON.stringify({format:'Margins/1',snapshot,preferences},(_,v)=>ArrayBuffer.isView(v)?Array.from(v):v);
  const header=new TextEncoder().encode(json);
  return new Blob(['MARGINS1',String(header.length).padStart(12,'0'),header,...blobs]);
}
export async function restoreLibrary(file) {
  const prefix=await file.slice(0,20).text(),n=Number(prefix.slice(8));
  if(!prefix.startsWith('MARGINS1')||!Number.isSafeInteger(n)||n<1||n+20>file.size)throw Error('Invalid Margins backup.');
  const {format,snapshot,preferences}=JSON.parse(await file.slice(20,20+n).text());
  if(format!=='Margins/1'||!stores.every(k=>Array.isArray(snapshot[k])))throw Error('Unsupported backup.');
  let offset=20+n;
  snapshot.files=snapshot.files.map(([id,length])=>{
    if(!Number.isSafeInteger(length)||length<1)throw Error('Invalid PDF length.');
    const pdf=file.slice(offset,offset+length,'application/pdf');offset+=length;return [id,pdf];
  });
  const ids=new Set(snapshot.files.map(([id])=>id));
  if(offset!==file.size||snapshot.docs.some(([id,d])=>!ids.has(id)||id!==d.id||!Array.isArray(d.sizes)))throw Error('Incomplete backup.');
  if(!preferences||Object.keys(preferences).some(k=>!k.startsWith('margins.')||typeof preferences[k]!=='string'))throw Error('Invalid preferences.');
  const previous=Object.fromEntries(Object.keys(localStorage).filter(k=>k.startsWith('margins.')).map(k=>[k,localStorage[k]]));
  const setPreferences=values=>{
    for(const k of Object.keys(localStorage))if(k.startsWith('margins.')&&!(k in values))localStorage.removeItem(k);
    for(const [k,v] of Object.entries(values))localStorage.setItem(k,v);
  };
  try{
    setPreferences(preferences);
    await run(stores,'readwrite',tx=>{
    for(const name of stores){const s=tx.objectStore(name);s.clear();for(const [id,value] of snapshot[name])s.put(value,id)}
    });
  }catch(error){setPreferences(previous);throw error}
}
