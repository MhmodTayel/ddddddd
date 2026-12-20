// wire(from, to, {label, color, dash, fs:'r|l|t|b', ts:'r|l|t|b', via:'h|v', off:[dx,dy], lpos:0..1})
function R(id){const c=document.getElementById('canvas').getBoundingClientRect();const r=document.getElementById(id).getBoundingClientRect();
  return {l:r.left-c.left,r:r.right-c.left,t:r.top-c.top,b:r.bottom-c.top,cx:(r.left+r.right)/2-c.left,cy:(r.top+r.bottom)/2-c.top};}
function drawWires(list){
  const c=document.getElementById('canvas'), cr=c.getBoundingClientRect();
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('class','wires');
  svg.setAttribute('width',c.scrollWidth);svg.setAttribute('height',c.scrollHeight);
  const defs=document.createElementNS(svg.namespaceURI,'defs');svg.appendChild(defs);
  const markers={};
  function marker(col){if(markers[col])return markers[col];const id='m'+Object.keys(markers).length;
    const m=document.createElementNS(svg.namespaceURI,'marker');m.setAttribute('id',id);m.setAttribute('viewBox','0 0 10 10');
    m.setAttribute('refX','9');m.setAttribute('refY','5');m.setAttribute('markerWidth','7');m.setAttribute('markerHeight','7');m.setAttribute('orient','auto-start-reverse');
    const p=document.createElementNS(svg.namespaceURI,'path');p.setAttribute('d','M0,0 L10,5 L0,10 z');p.setAttribute('fill',col);m.appendChild(p);defs.appendChild(m);markers[col]=id;return id;}
  function pt(el,side,o){const r=el.getBoundingClientRect();const x0=r.left-cr.left,y0=r.top-cr.top;o=o||0;
    if(side==='r')return[x0+r.width,y0+r.height/2+o];if(side==='l')return[x0,y0+r.height/2+o];
    if(side==='t')return[x0+r.width/2+o,y0];return[x0+r.width/2+o,y0+r.height];}
  for(const w of list){
    const a=document.getElementById(w[0]),b=document.getElementById(w[1]);if(!a||!b){console.log('missing',w);continue;}
    const o=w[2]||{};const col=o.color||'#3e4c59';
    const fs=o.fs||'r',ts=o.ts||'l';
    const p1=pt(a,fs,o.fo),p2=pt(b,ts,o.to);
    let d;
    if(o.pts){const pts=[p1,...o.pts.map(q=>[typeof q[0]==='function'?q[0](p1,p2):q[0],typeof q[1]==='function'?q[1](p1,p2):q[1]]),p2];
      d='M'+pts.map(q=>q.join(',')).join(' L');}
    else {
    const hor=(s)=>s==='l'||s==='r';
    if(hor(fs)&&hor(ts)){const mx=o.mx!==undefined?p1[0]+o.mx:(p1[0]+p2[0])/2;d=`M${p1} L${mx},${p1[1]} L${mx},${p2[1]} L${p2}`;}
    else if(!hor(fs)&&!hor(ts)){const my=o.my!==undefined?p1[1]+o.my:(p1[1]+p2[1])/2;d=`M${p1} L${p1[0]},${my} L${p2[0]},${my} L${p2}`;}
    else if(hor(fs)){d=`M${p1} L${p2[0]},${p1[1]} L${p2}`;}
    else {d=`M${p1} L${p1[0]},${p2[1]} L${p2}`;}
    }
    const p=document.createElementNS(svg.namespaceURI,'path');p.setAttribute('d',d);p.setAttribute('stroke',col);
    if(o.dash)p.setAttribute('stroke-dasharray','6 5');p.setAttribute('marker-end',`url(#${marker(col)})`);
    if(o.both)p.setAttribute('marker-start',`url(#${marker(col)})`);svg.appendChild(p);
    if(o.label){const L=p.getTotalLength?null:null;c.appendChild(svg);const len=p.getTotalLength();const q=p.getPointAtLength(len*(o.lpos??0.5));
      const s=document.createElement('div');s.className='lbl';s.innerHTML=o.label;c.appendChild(s);
      s.style.left=(q.x-s.offsetWidth/2+(o.ldx||0))+'px';s.style.top=(q.y-s.offsetHeight/2+(o.ldy||0))+'px';}
  }
  c.appendChild(svg);
}
