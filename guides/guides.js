/* Turns the Markdown in <script id="md"> into the page. Handles what the guide uses: headings,
   paragraphs, numbered and bullet lists (one nested level, 4-space indent), tables, **bold**,
   *italic*, `code` and [links](url). Headings get ids so other pages can link to a section. */
(function(){
  const src=document.getElementById('md').textContent.replace(/\r/g,'');
  const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const slug=s=>s.toLowerCase().replace(/[^a-z0-9 -]/g,'').trim().replace(/\s+/g,'-');
  const inline=s=>esc(s)
    .replace(/`([^`]+)`/g,'<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g,'<b>$1</b>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g,'$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g,'<a href="$2">$1</a>');
  const lines=src.split('\n');const out=[];const heads=[];let i=0;
  const isList=l=>/^\s*([-*]|\d+\.)\s+/.test(l);
  while(i<lines.length){
    const l=lines[i];
    if(!l.trim()){i++;continue;}
    let m;
    if((m=l.match(/^(#{1,3})\s+(.*)$/))){const n=m[1].length;const id=slug(m[2]);if(n===2)heads.push([id,m[2]]);
      out.push(`<h${n} id="${id}">${inline(m[2])}</h${n}>`);i++;continue;}
    if(l.trim()==='[[roles]]'){out.push('<!--roles-->');i++;continue;}
    if(/^\|/.test(l)){const rows=[];while(i<lines.length&&/^\|/.test(lines[i])){rows.push(lines[i]);i++;}
      const cells=r=>r.trim().replace(/^\||\|$/g,'').split('|').map(c=>c.trim());
      const head=cells(rows[0]);const body=rows.slice(2).map(cells);
      out.push(`<div class="tw"><table><thead><tr>${head.map(c=>`<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body.map(r=>`<tr>${r.map(c=>`<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);continue;}
    if(isList(l)){
      const ordered=/^\s*\d+\./.test(l);const items=[];
      while(i<lines.length&&lines[i].trim()&&(isList(lines[i])||/^\s{2,}/.test(lines[i]))){
        const cur=lines[i];
        if(/^\s{2,}([-*]|\d+\.)\s+/.test(cur)&&items.length){const it=items[items.length-1];(it.sub=it.sub||{ordered:/^\s*\d+\./.test(cur),items:[]}).items.push(cur.replace(/^\s*([-*]|\d+\.)\s+/,''));}
        else if(isList(cur))items.push({t:cur.replace(/^\s*([-*]|\d+\.)\s+/,'')});
        else if(items.length)items[items.length-1].t+=' '+cur.trim();
        i++;}
      const tag=ordered?'ol':'ul';
      out.push(`<${tag}>${items.map(it=>`<li>${inline(it.t)}${it.sub?`<${it.sub.ordered?'ol':'ul'}>${it.sub.items.map(x=>`<li>${inline(x)}</li>`).join('')}</${it.sub.ordered?'ol':'ul'}>`:''}</li>`).join('')}</${tag}>`);continue;}
    const para=[];while(i<lines.length&&lines[i].trim()&&!/^(#|\||\s*([-*]|\d+\.)\s)/.test(lines[i])&&lines[i].trim()!=='[[roles]]'){para.push(lines[i].trim());i++;}
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  let html=out.join('\n');
  const ROLES=[['Player','players-what-you-can-see'],['Team Manager','team-manager-recording-a-practice'],['Coach','coach-roster-drills-ratings-and-lineups'],['Owner','owner-teams-and-invites']];
  html=html.replace('<!--roles-->',`<nav class="roles" aria-label="Jump to your part"><b>Jump to your part</b><div class="r">${ROLES.map(([t,id])=>`<a href="#${id}">${t}</a>`).join('')}</div>
    <b style="margin-top:12px">All sections</b><div class="toc">${heads.map(([id,t])=>`<a href="#${id}">${esc(t)}</a>`).join('')}</div></nav>`);
  document.getElementById('doc').innerHTML=html;
  const flash=()=>{const id=decodeURIComponent(location.hash.slice(1));const el=id&&document.getElementById(id);
    if(el){el.scrollIntoView();el.classList.remove('hl');void el.offsetWidth;el.classList.add('hl');}};
  window.addEventListener('hashchange',flash);if(location.hash)setTimeout(flash,50);
})();
