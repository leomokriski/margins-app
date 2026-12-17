import {makeStroke} from './ink.js';

// Use the PDF text layer's own glyph boxes so highlighting follows the rendered font and spacing.
export function textRuns(view,scale){
  if(!view?.text)return [];
  const page=view.el.getBoundingClientRect();
  return [...view.text.querySelectorAll('span')].filter(s=>s.firstChild?.nodeType===3&&s.textContent.trim()).map((s,index)=>{
    const rect=s.getBoundingClientRect();
    if(!rect.width||!rect.height)return null;
    return {index,node:s.firstChild,x:(rect.left-page.left)/scale,y:(rect.top-page.top)/scale,w:rect.width/scale,h:rect.height/scale,
      offset:page.left,scale,length:s.firstChild.length};
  }).filter(Boolean);
}
function boundaries(run){
  if(run.edges)return run.edges;
  const range=document.createRange(),edges=[run.x];
  for(let i=1;i<=run.length;i++){
    range.setStart(run.node,0);range.setEnd(run.node,i);
    edges.push((range.getBoundingClientRect().right-run.offset)/run.scale);
  }
  return run.edges=edges;
}
function nearest(runs,x,y){
  let best,dist=Infinity;
  for(const r of runs){
    const horizontal=Math.max(0,r.x-x,x-r.x-r.w),vertical=Math.abs(y-r.y-r.h/2);
    const score=horizontal*horizontal+vertical*vertical*3;
    if(score<dist){dist=score;best=r}
  }
  if(!best||Math.abs(y-best.y-best.h/2)>Math.max(12,best.h*1.2))return null;
  const edges=boundaries(best);let offset=0;
  for(let i=1;i<edges.length;i++)if(Math.abs(x-edges[i])<Math.abs(x-edges[offset]))offset=i;
  return {run:best,offset};
}
function runStroke(r,start,end,color,width,semantic){
  const edge=boundaries(r),y=r.y+r.h*.52;
  const s=makeStroke('hl',color,width,[edge[start],y,.5,edge[end],y,.5]);
  if(semantic)s.textSpan={index:r.index,start,end};
  return s;
}
export function selectionStrokes(a,settings){
  if(!a.runs?.length||!a.tip)return null;
  const first=a.anchor??=nearest(a.runs,a.pts[0],a.pts[1]),last=nearest(a.runs,...a.tip);
  if(!first||!last)return null;
  if(!settings.textHighlight&&(!settings.acrossLines||Math.abs(first.run.y-last.run.y)<first.run.h*.65))return null;
  const [from,to]=first.run.index<last.run.index||first.run===last.run&&first.offset<=last.offset?[first,last]:[last,first];
  const out=[];for(const r of a.runs){
    if(r.index<from.run.index||r.index>to.run.index)continue;
    const start=r===from.run?from.offset:0,end=r===to.run?to.offset:r.length;
    if(end>start)out.push(runStroke(r,start,end,a.c,settings.textHighlight?r.h*.8:a.w,settings.textHighlight));
  }return out;
}
export function toggleText(list,selected,runs){
  const add=[],remove=[];
  for(const s of selected){
    const span=s.textSpan;
    if(!span){add.push(s);continue}
    const run=runs.find(r=>r.index===span.index),covered=new Set();
    for(const old of list){
      const t=old.textSpan;
      if(!t||t.index!==span.index||t.start>=span.end||t.end<=span.start)continue;
      remove.push(old);
      if(t.start<span.start)add.push(runStroke(run,t.start,span.start,old.c,old.w,true));
      if(t.end>span.end)add.push(runStroke(run,span.end,t.end,old.c,old.w,true));
      for(let i=Math.max(span.start,t.start);i<Math.min(span.end,t.end);i++)covered.add(i);
    }
    for(let i=span.start;i<span.end;){if(covered.has(i)){i++;continue}const start=i++;while(i<span.end&&!covered.has(i))i++;
      add.push(runStroke(run,start,i,s.c,s.w,true))}
  }
  return {add,remove};
}
export function cutStroke(s,ax,ay,bx,by,r){
  const dx=bx-ax,dy=by-ay,d2=dx*dx+dy*dy,parts=[];let run=[],cut=false;
  const sample=(x,y,p)=>{const t=d2?Math.max(0,Math.min(1,((x-ax)*dx+(y-ay)*dy)/d2)):0;
    if(Math.hypot(x-ax-t*dx,y-ay-t*dy)<=r+s.w*.35){cut=true;if(run.length){parts.push(run);run=[]}}else run.push(x,y,p)};
  const pts=s.p;sample(pts[0],pts[1],pts[2]);
  for(let j=3;j<pts.length;j+=3){
    const n=Math.max(1,Math.ceil(Math.hypot(pts[j]-pts[j-3],pts[j+1]-pts[j-2])/Math.max(.5,r*.45)));
    for(let k=1;k<=n;k++){const t=k/n;sample(pts[j-3]+t*(pts[j]-pts[j-3]),pts[j-2]+t*(pts[j+1]-pts[j-2]),pts[j-1]+t*(pts[j+2]-pts[j-1]))}
  }
  if(!cut)return [s];if(run.length)parts.push(run);
  return parts.map(p=>makeStroke(s.t,s.c,s.w,p));
}
export function filterPoint(a,x,y,stamp,scale){
  const prior=a.filter;a.filter??={x,y,time:stamp,speed:0};if(!prior)return [x,y];
  const dt=Math.max(.001,Math.min(.05,(stamp-prior.time)/1000));
  const alpha=hz=>1/(1+1/(2*Math.PI*hz*dt));
  prior.speed+=alpha(2)*(Math.hypot(x-prior.x,y-prior.y)*scale/dt-prior.speed);
  const gain=alpha(9+.13*prior.speed);prior.x+=gain*(x-prior.x);prior.y+=gain*(y-prior.y);prior.time=stamp;
  return [prior.x,prior.y];
}
