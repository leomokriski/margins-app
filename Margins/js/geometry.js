// Recognition is opt-in and runs only after a deliberate hold at the end of a stroke.
export function shape(p){
 const n=p.length/3;if(n<3)return null;const x=p[0],y=p[1],u=p.at(-3),v=p.at(-2),dx=u-x,dy=v-y,d=Math.hypot(dx,dy);
 let lx=x,rx=x,ty=y,by=y,len=0,err=0;for(let i=3;i<p.length;i+=3){lx=Math.min(lx,p[i]);rx=Math.max(rx,p[i]);ty=Math.min(ty,p[i+1]);by=Math.max(by,p[i+1]);len+=Math.hypot(p[i]-p[i-3],p[i+1]-p[i-2]);err=Math.max(err,Math.abs((p[i]-x)*dy-(p[i+1]-y)*dx)/(d||1))}
 if(d>14&&len<d*1.16&&err<Math.max(3,d*.06))return [x,y,.5,u,v,.5];
 const w=rx-lx,h=by-ty;if(Math.min(w,h)<12||d>Math.max(w,h)*.25)return null;
 let border=0,ellipse=0;const corners=new Set();
 for(let i=0;i<p.length;i+=3){const a=(p[i]-lx)/w,b=(p[i+1]-ty)/h;border+=Math.min(a,b,1-a,1-b);ellipse+=Math.abs(Math.hypot(2*a-1,2*b-1)-1);if(Math.min(a,1-a)<.18&&Math.min(b,1-b)<.18)corners.add((a>.5?1:0)+(b>.5?2:0))}
 if(corners.size===4&&border/n<.065)return[lx,ty,.5,rx,ty,.5,rx,by,.5,lx,by,.5,lx,ty,.5];
 // Locate triangle vertices using the longest diagonal from the start and the point
 // farthest from that diagonal. Reject curves by checking all three straight edges.
 const points=Array.from({length:n},(_,i)=>[p[i*3],p[i*3+1]]);
 const dist=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
 const furthest=(f)=>points.reduce((best,pt)=>f(pt)>f(best)?pt:best,points[0]);
 const A=furthest(pt=>dist(pt,points[0])),B=furthest(pt=>dist(pt,A));
 const segment=(pt,a,b)=>{const dx=b[0]-a[0],dy=b[1]-a[1],t=Math.max(0,Math.min(1,((pt[0]-a[0])*dx+(pt[1]-a[1])*dy)/(dx*dx+dy*dy||1)));return dist(pt,[a[0]+t*dx,a[1]+t*dy])};
 const C=furthest(pt=>segment(pt,A,B));
 if(segment(C,A,B)>.17*dist(A,B)&&points.every(pt=>Math.min(segment(pt,A,B),segment(pt,B,C),segment(pt,C,A))<Math.max(2,dist(A,B)*.055)))return [A,B,C,A].flatMap(pt=>[...pt,.5]);
 if(ellipse/n>.17)return null;const out=[];for(let k=0;k<=64;k++){const a=k*Math.PI/32;out.push(lx+w*(1+Math.cos(a))/2,ty+h*(1+Math.sin(a))/2,.5)}return out
}
export function paperGuides(length, spacing) {
  const count=Math.max(1, Math.round(length/spacing));
  const step=length/count;
  return Array.from({length:count},(_,i)=>(i+.5)*step);
}
