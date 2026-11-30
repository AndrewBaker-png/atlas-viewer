'use strict';
// Small, bounded text formatter: create DOM nodes, never interpret pasted HTML.
window.atlasWikiFormat=(()=>{
  const make=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
  function allowedLink(href){
    if(typeof href!=='string')return false;
    if(/^#wiki=[a-z0-9][a-z0-9-]{0,79}$/.test(href))return true;
    const match=href.match(/^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=([A-Za-z0-9%+.,_-]{1,1500})$/);
    if(!match)return false;
    try{const query=decodeURIComponent(match[1].replace(/\+/g,' '));return query.trim().length>0&&query.length<=300&&!/[\u0000-\u001f\u007f%]/.test(query);}
    catch{return false;}
  }
  function setLink(link,href){
    link.setAttribute('href',href);
    if(href.startsWith('https:')){link.setAttribute('target','_blank');link.setAttribute('rel','noopener noreferrer');}
  }
  function inline(node,text){
    const pattern=/\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|`([^`\n]+)`|\[([^\[\]\n]+)\]\(([^\s()]+)\)/g;let start=0;
    for(const match of text.matchAll(pattern)){
      node.append(document.createTextNode(text.slice(start,match.index)));
      if(match[4]!==undefined){if(allowedLink(match[5])){const link=make('a',match[4]);setLink(link,match[5]);node.append(link);}else node.append(document.createTextNode(match[0]));}
      else node.append(make(match[1]!==undefined?'strong':match[2]!==undefined?'em':'code',match[1]??match[2]??match[3]));
      start=match.index+match[0].length;
    }
    node.append(document.createTextNode(text.slice(start)));
  }
  function render(target,body){
    target.replaceChildren();const lines=body.replace(/\r\n?/g,'\n').split('\n');let i=0;
    const special=line=>/^(#{1,3})\s+|^\s*[-*]\s+|^\s*\d+\.\s+|^>\s?|^```/.test(line);
    while(i<lines.length){
      const line=lines[i];if(!line.trim()){i++;continue;}
      if(line.startsWith('```')){i++;const code=[];while(i<lines.length&&!lines[i].startsWith('```'))code.push(lines[i++]);if(i<lines.length)i++;const pre=make('pre');pre.append(make('code',code.join('\n')));target.append(pre);continue;}
      const heading=line.match(/^(#{1,3})\s+(.*)$/);
      if(heading){const n=make('h'+(heading[1].length+1));inline(n,heading[2]);target.append(n);i++;continue;}
      const list=line.match(/^\s*([-*]|\d+\.)\s+(.*)$/);
      if(list){const ordered=/\d/.test(list[1]),n=make(ordered?'ol':'ul');while(i<lines.length){const row=lines[i].match(/^\s*([-*]|\d+\.)\s+(.*)$/);if(!row||/\d/.test(row[1])!==ordered)break;const li=make('li');inline(li,row[2]);n.append(li);i++;}target.append(n);continue;}
      if(/^>/.test(line)){const quote=make('blockquote');while(i<lines.length&&/^>/.test(lines[i])){const p=make('p');inline(p,lines[i++].replace(/^>\s?/,''));quote.append(p);}target.append(quote);continue;}
      const paragraph=[lines[i++]];while(i<lines.length&&lines[i].trim()&&!special(lines[i]))paragraph.push(lines[i++]);const p=make('p');inline(p,paragraph.join('\n'));target.append(p);
    }
  }
  return {render,allowedLink,setLink};
})();
'use strict';
// Rich documents are an allowlisted data tree, never stored or rendered as HTML.
window.atlasWikiRich=(()=>{
  const prefix='<!-- atlas-rich-text:v1 -->\n';
  const tags=new Set(['p','div','br','strong','em','u','s','h2','h3','h4','ul','ol','li','blockquote','pre','code','span','a']);
  const wikiLink=href=>window.atlasWikiFormat.allowedLink(href);
  const sizes={'1':'10px','2':'13px','3':'16px','4':'18px','5':'24px','6':'32px','7':'48px'};
  const colors={yellow:'#fff2a8',green:'#c9edcf',blue:'#cce6ff',pink:'#ffd4e5'};
  const extra=['underline','strike','clear','undo','redo'];
  const legacyRender=window.atlasWikiFormat.render;
  function decode(body){
    if(!body.startsWith(prefix))return null;
    try{
      const data=JSON.parse(body.slice(prefix.length));let count=0;
      function valid(nodes,depth){return depth<50&&Array.isArray(nodes)&&nodes.every(n=>{
        if(++count>50000)return false;
        return typeof n==='string'||(n&&tags.has(n.tag)&&Object.keys(n).every(k=>['tag','children','size','highlight','href'].includes(k))&&(n.tag==='a'?wikiLink(n.href):n.href===undefined)&&(!n.size||n.tag==='span'&&Object.hasOwn(sizes,n.size))&&(!n.highlight||n.tag==='span'&&Object.hasOwn(colors,n.highlight))&&valid(n.children,depth+1));
      });}
      return valid(data,0)?data:null;
    }catch{return null;}
  }
  function append(target,nodes){for(const node of nodes){if(typeof node==='string')target.append(document.createTextNode(node));else{const child=document.createElement(node.tag);if(node.tag==='a')window.atlasWikiFormat.setLink(child,node.href);if(node.size)child.style.fontSize=sizes[node.size];if(node.highlight)child.style.backgroundColor=colors[node.highlight];append(child,node.children);target.append(child);}}}
  function render(target,body){const nodes=decode(body);if(nodes===null)return legacyRender(target,body);target.replaceChildren();append(target,nodes);}
  window.atlasWikiFormat.render=render;
  function excerpt(body){
    const node=document.createElement('div');render(node,body);
    const plain=n=>n.nodeType===3?n.textContent:Array.from(n.childNodes).map(plain).join('')+(/^(P|DIV|BR|H[234]|LI|BLOCKQUOTE|PRE)$/.test(n.tagName)?'\n':'');
    return plain(node).trim();
  }
  return {render,excerpt,decode};
})();
