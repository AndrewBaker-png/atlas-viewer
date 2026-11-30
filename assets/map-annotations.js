'use strict';
// Coordinates, widths and label sizes live in source-image pixels, independent of zoom.
window.createAtlasAnnotations=function(config={}){
  const $=id=>document.getElementById(config.ids?.[id]||id), svg=$('map-annotation-layer');
  if(!svg)return;
  const NS='http://www.w3.org/2000/svg', clone=value=>JSON.parse(JSON.stringify(value));
  const canonical=value=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
  const toolNames=['pan','select','pen','highlight','arrow','rectangle','ellipse','text'];
  const help={pan:'Drag the sheet to pan. Ctrl + scroll to zoom.',select:'Click a mark to select it. Drag to move; Delete to remove.',pen:'Drag to draw. Escape cancels the current stroke.',highlight:'Drag to highlight the page. Marks stay translucent.',arrow:'Drag from the tail toward the arrowhead.',rectangle:'Drag between opposite corners.',ellipse:'Drag between opposite corners of the oval.',text:'Type a label, then click the sheet to place it.'};
  let map=null, binding=null, revision=0, items=[], saved='[]', undo=[], redo=[];
  let tool='pan', selected=null, gesture=null, epoch=0, controller=null, loading=false, saving=false, locked=false, visible=true, ready=false;
  let pendingSave=null, frame=false, message='', failed=false;
  let active=false;
  let inkColor='#dc3545',highlightColor='#ffd84d';
  function dirty(){return JSON.stringify(items)!==saved;}
  function blocked(){return !active||!ready||loading||saving||locked||!map||!visible||$('map-image').hidden;}
  function make(tag,attrs={}){const el=document.createElementNS(NS,tag);for(const [k,v] of Object.entries(attrs))el.setAttribute(k,String(v));return el;}
  function bounds(item){
    const xs=item.points.map(p=>p[0]),ys=item.points.map(p=>p[1]);
    const x=Math.min(...xs),y=Math.min(...ys);
    return {x,y,width:item.type==='text'?item.font_size*.62*item.text.length:Math.max(...xs)-x,height:item.type==='text'?item.font_size*1.2:Math.max(...ys)-y};
  }
  function shape(item){
    const attrs={fill:'none',stroke:item.color,'stroke-width':item.width,'stroke-linecap':'round','stroke-linejoin':'round'};
    const group=make('g',{'data-annotation-id':item.id});
    const [a,b]=item.points;
    if(item.type==='text'){
      const el=make('text',{x:a[0],y:a[1],'dominant-baseline':'text-before-edge','font-family':'Arial, sans-serif','font-size':item.font_size,fill:item.color,stroke:'#ffffff','stroke-width':item.font_size/9,'paint-order':'stroke fill','stroke-linejoin':'round'});
      el.textContent=item.text;group.append(el);
    }else if(['rectangle','ellipse'].includes(item.type)){
      const box=bounds(item);
      group.append(item.type==='rectangle'?make('rect',{...attrs,x:box.x,y:box.y,width:box.width,height:box.height}):make('ellipse',{...attrs,cx:box.x+box.width/2,cy:box.y+box.height/2,rx:box.width/2,ry:box.height/2}));
    }else{
      if(item.type==='highlight')group.setAttribute('opacity','.314');
      if(item.points.length===1)group.append(make('circle',{cx:a[0],cy:a[1],r:item.width/2,fill:item.color}));
      else group.append(make('polyline',{...attrs,points:item.points.map(p=>p.join(',')).join(' ')}));
      if(item.type==='arrow'){
        const angle=Math.atan2(b[1]-a[1],b[0]-a[0]),size=Math.min(Math.hypot(b[0]-a[0],b[1]-a[1])*.45,item.width*4);
        const left=[b[0]-size*Math.cos(angle-.5),b[1]-size*Math.sin(angle-.5)],right=[b[0]-size*Math.cos(angle+.5),b[1]-size*Math.sin(angle+.5)];
        group.append(make('polygon',{points:[b,left,right].map(p=>p.join(',')).join(' '),fill:item.color}));
      }
    }
    return group;
  }
  function render(){
    frame=false;svg.replaceChildren();if(!map)return;
    for(const item of items){
      const group=shape(item);svg.append(group);
      if(item.id===selected){
        let box=bounds(item);
        try{const measured=group.getBBox();if(measured.width&&measured.height)box=measured;}catch{}
        const pad=Math.max(item.width,4/scale());
        svg.append(make('rect',{x:box.x-pad,y:box.y-pad,width:box.width+pad*2,height:box.height+pad*2,fill:'none',stroke:'#007cad','stroke-width':1.5,'stroke-dasharray':'5 4','vector-effect':'non-scaling-stroke','pointer-events':'none'}));
      }
    }
    if(gesture?.item)svg.append(shape(gesture.item));
    svg.style.visibility=active&&visible?'visible':'hidden';
  }
  function queueRender(){if(!frame){frame=true;requestAnimationFrame(render);}}
  function update(){
    queueMicrotask(() => window.atlasReaders?.syncBusy());
    const busy=loading||saving||locked, unavailable=!active||!ready||busy||!map;
    const unsaved=dirty()||!!gesture;
    $('map-tab-annotations').textContent=unsaved?'Annotations •':'Annotations';
    $('map-tab-annotations').setAttribute('aria-label',unsaved?'Annotations (unsaved changes)':'Annotations');
    for(const name of toolNames){const button=$('annotation-'+name);button.disabled=unavailable;button.setAttribute('aria-pressed',String(tool===name));}
    svg.classList.toggle('annotation-interactive',tool!=='pan'&&!blocked());
    svg.dataset.tool=tool;
    $('annotation-color').disabled=unavailable;
    $('annotation-width').disabled=unavailable;
    $('annotation-font-size').disabled=unavailable;
    $('annotation-label').disabled=unavailable;
    $('annotation-label-field').hidden=tool!=='text'&&items.find(p=>p.id===selected)?.type!=='text';
    $('annotation-font-field').hidden=$('annotation-label-field').hidden;
    $('annotation-undo').disabled=unavailable||!undo.length||!!gesture;
    $('annotation-redo').disabled=unavailable||!redo.length||!!gesture;
    $('annotation-delete').disabled=unavailable||!selected;
    $('annotation-clear').disabled=unavailable||!items.length;
    $('annotation-save').disabled=unavailable||!dirty()||!!gesture;
    $('annotation-save').textContent=saving?'Saving…':'Save annotations';
    $('annotation-discard').disabled=unavailable||!dirty();
    $('annotation-reload').disabled=!map||busy||!!gesture;
    $('annotation-visibility').disabled=unavailable||!!gesture;
    $('annotation-visibility').textContent=visible?'Hide marks':'Show marks';
    $('annotation-visibility').setAttribute('aria-pressed',String(visible));
    const downloadable=ready&&!busy&&!dirty()&&!gesture&&items.length>0;
    $('annotation-download').setAttribute('aria-disabled',String(!downloadable));
    if(downloadable)$('annotation-download').href=url('map-annotated-png',{id:map.id,revision});else $('annotation-download').removeAttribute('href');
    $('annotation-download').title=dirty()?'Save annotations before downloading.':'Download the page image with saved marks.';
    $('annotation-draft-download').disabled=!ready||busy||!items.length;
    $('annotation-hint').textContent=help[tool];
    $('annotation-status').textContent=message||(loading?'Loading annotations…':!ready?'Annotations unavailable.':`${items.length} mark${items.length===1?'':'s'} · ${dirty()?'Unsaved changes':revision?'Saved · revision '+revision:'No saved annotations'}`);
    $('annotation-status').classList.toggle('annotation-error',failed);
  }
  function note(text,error=false){message=text;failed=error;update();}
  function remember(){undo.push(clone(items));if(undo.length>50)undo.shift();redo=[];}
  function changed(){pendingSave=null;message='';failed=false;render();update();}
  function scale(){return Math.max(.001,svg.getBoundingClientRect().width/(map?.width||1));}
  function point(event){const rect=svg.getBoundingClientRect();return [Math.max(0,Math.min(map.width,(event.clientX-rect.left)*map.width/rect.width)),Math.max(0,Math.min(map.height,(event.clientY-rect.top)*map.height/rect.height))];}
  function setTool(name){
    if(!active||!toolNames.includes(name)||loading||saving||locked)return;
    cancelGesture();tool=name;selected=null;visible=true;
    if(name!=='pan'&&name!=='select')$('annotation-color').value=name==='highlight'?highlightColor:inkColor;
    message='';failed=false;render();update();
  }
  function syncSelection(){
    const item=items.find(p=>p.id===selected);if(!item)return;
    $('annotation-color').value=item.color;
    if(item.type==='text')$('annotation-label').value=item.text;
  }
  function release(id){if(svg.hasPointerCapture?.(id))svg.releasePointerCapture(id);}
  function cancelGesture(){
    if(!gesture)return;
    const current=gesture;gesture=null;
    if(current.before)items=current.before;
    release(current.id);render();update();
  }
  function newItem(p){
    const size=Number($('annotation-width').value)||3;
    const item={id:crypto.randomUUID(),type:tool,color:$('annotation-color').value,width:Math.max(.25,Math.min(300,size*(tool==='highlight'?6:1)/scale())),points:[p]};
    if(tool==='text'){item.text=$('annotation-label').value.trim();item.font_size=Math.max(8,Math.min(600,(Number($('annotation-font-size').value)||20)/scale()));}
    else if(['arrow','rectangle','ellipse'].includes(tool))item.points.push([...p]);
    return item;
  }
  svg.addEventListener('pointerdown',event=>{
    if(blocked()||tool==='pan'||gesture||event.button!==0||event.isPrimary===false)return;
    event.preventDefault();svg.focus({preventScroll:true});
    const p=point(event);
    if(tool==='select'){
      selected=event.target.closest?.('[data-annotation-id]')?.getAttribute('data-annotation-id')||null;
      if(selected){syncSelection();gesture={id:event.pointerId,start:p,before:clone(items),selected};svg.setPointerCapture(event.pointerId);}
      render();update();return;
    }
    if(items.length>=500){note('This page already has 500 marks. Remove a mark before adding another.',true);return;}
    const item=newItem(p);
    if(tool==='text'){
      if(!item.text){note('Type the label text, then click the page.',true);$('annotation-label').focus();return;}
      remember();items.push(item);changed();return;
    }
    gesture={id:event.pointerId,item};svg.setPointerCapture(event.pointerId);render();update();
  });
  function move(event){
    if(!gesture||gesture.id!==event.pointerId)return;
    const p=point(event);
    if(gesture.before){
      const source=gesture.before.find(p=>p.id===gesture.selected),xs=source.points.map(p=>p[0]),ys=source.points.map(p=>p[1]);
      const dx=Math.max(-Math.min(...xs),Math.min(map.width-Math.max(...xs),p[0]-gesture.start[0]));
      const dy=Math.max(-Math.min(...ys),Math.min(map.height-Math.max(...ys),p[1]-gesture.start[1]));
      const item=items.find(p=>p.id===gesture.selected);item.points=source.points.map(([x,y])=>[x+dx,y+dy]);
    }else{
      const item=gesture.item;
      if(['pen','highlight'].includes(item.type)){
        const last=item.points.at(-1);
        if(item.points.length<5000&&Math.hypot(last[0]-p[0],last[1]-p[1])*scale()>=1.5)item.points.push(p);
      }else item.points[1]=p;
    }
    queueRender();
  }
  svg.addEventListener('pointermove',move);
  svg.addEventListener('pointerup',event=>{
    if(!gesture||gesture.id!==event.pointerId)return;
    move(event);const current=gesture;gesture=null;release(current.id);
    if(current.before){
      if(JSON.stringify(items)!==JSON.stringify(current.before)){undo.push(current.before);if(undo.length>50)undo.shift();redo=[];}
    }else{
      const item=current.item;
      if(item.points.length===1||['pen','highlight'].includes(item.type)||Math.hypot(item.points[1][0]-item.points[0][0],item.points[1][1]-item.points[0][1])*scale()>2){remember();items.push(item);}
    }
    changed();
  });
  for(const name of ['pointercancel','lostpointercapture'])svg.addEventListener(name,event=>{if(gesture?.id===event.pointerId)cancelGesture();});
  function undoRedo(forward){
    if(blocked()||gesture)return;
    const from=forward?redo:undo,to=forward?undo:redo;if(!from.length)return;
    to.push(clone(items));items=from.pop();selected=null;changed();
  }
  function removeSelected(){if(blocked()||!selected||gesture)return;remember();items=items.filter(p=>p.id!==selected);selected=null;changed();}
  function editSelected(field,value){
    if(blocked()||gesture)return;
    const item=items.find(p=>p.id===selected);if(!item||item[field]===value)return;
    remember();item[field]=value;changed();
  }
  for(const name of toolNames)$('annotation-'+name).addEventListener('click',()=>setTool(name));
  $('annotation-undo').addEventListener('click',()=>undoRedo(false));
  $('annotation-redo').addEventListener('click',()=>undoRedo(true));
  $('annotation-delete').addEventListener('click',removeSelected);
  $('annotation-clear').addEventListener('click',()=>{if(blocked()||gesture||!items.length)return;if(!window.confirm('Clear all marks on this page? You can undo this before saving.'))return;remember();items=[];selected=null;changed();});
  $('annotation-color').addEventListener('input',()=>{
    const value=$('annotation-color').value;
    if(tool==='highlight'||items.find(p=>p.id===selected)?.type==='highlight')highlightColor=value;else inkColor=value;
    editSelected('color',value);
  });
  $('annotation-width').addEventListener('change',()=>{const item=items.find(p=>p.id===selected);if(item)editSelected('width',Math.max(.25,Math.min(300,Number($('annotation-width').value)*(item.type==='highlight'?6:1)/scale())));});
  $('annotation-font-size').addEventListener('change',()=>{if(items.find(p=>p.id===selected)?.type==='text')editSelected('font_size',Math.max(8,Math.min(600,Number($('annotation-font-size').value)/scale())));});
  $('annotation-label').addEventListener('input',()=>{if(items.find(p=>p.id===selected)?.type==='text'&&$('annotation-label').value.trim())editSelected('text',$('annotation-label').value.trim());});
  $('annotation-visibility').addEventListener('click',()=>{if(loading||saving||locked||gesture)return;visible=!visible;render();update();});
  $('map-image').addEventListener('load',update);
  function url(route,params={}){route=route.replace(/^map-/,config.routePrefix||'map-');return location.pathname+'editor/'+route+'?'+new URLSearchParams(params);}
  async function jsonRequest(route,params={},body,signal){
    const response=await fetch(url(route,params),{method:body?'POST':'GET',cache:'no-store',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(60000)]):AbortSignal.timeout(60000),...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
    const data=await response.json();
    if(!response.ok){const error=new Error(data.error||'Annotations could not be loaded.');error.status=response.status;throw error;}
    return data;
  }
  function accept(data){
    if(data.id!==map?.id||typeof data.binding!=='string'||!Array.isArray(data.items)||!Number.isInteger(data.revision))throw new Error('Invalid annotation response.');
    if(data.width&&data.height){map.width=data.width;map.height=data.height;svg.setAttribute('viewBox',`0 0 ${map.width} ${map.height}`);}
    binding=data.binding;revision=data.revision;items=clone(data.items);saved=JSON.stringify(items);ready=true;undo=[];redo=[];selected=null;pendingSave=null;
  }
  async function load(next){
    stop();map=next;if(!map?.available){update();return;}
    const current=epoch;loading=true;controller=new AbortController();
    svg.setAttribute('viewBox',`0 0 ${map.width} ${map.height}`);update();
    try{const data=await jsonRequest('map-annotations',{id:map.id},null,controller.signal);if(epoch!==current)return;accept(data);message='';failed=false;}
    catch(error){if(epoch!==current||error.name==='AbortError')return;note(error.status===404?'Enable annotations by using Tools → Settings → Confirm database… once.':error.message,true);}
    finally{if(epoch===current){loading=false;controller=null;render();update();}}
  }
  function stop(){
    cancelGesture();controller?.abort();controller=null;epoch++;map=null;binding=null;revision=0;items=[];saved='[]';undo=[];redo=[];selected=null;ready=false;loading=false;saving=false;pendingSave=null;message='';failed=false;tool='pan';visible=true;render();update();
  }
  async function save(){
    if(!ready||loading||saving||gesture)return false;
    if(!dirty())return true;
    const current=epoch;saving=true;note('Saving annotations…');
    // Reuse the exact request after an ambiguous network failure, so retries are idempotent.
    if(!pendingSave)pendingSave={id:map.id,binding,items:clone(items),expected_revision:revision,request_id:crypto.randomUUID()};
    try{
      const data=await jsonRequest('map-annotations-save',{},pendingSave);
      if(epoch!==current)return false;
      if(data.id!==map.id||data.binding!==binding||!Number.isInteger(data.revision)||canonical(data.items)!==canonical(pendingSave.items))throw new Error('Save verification failed. Keep this draft and retry.');
      revision=data.revision;saved=JSON.stringify(items);pendingSave=null;message='';failed=false;return true;
    }catch(error){if(epoch===current)note(error.status===404?'The backend needs to be updated. Keep this window open and use Tools → Settings → Confirm database… in another window.':error.message,true);return false;}
    finally{if(epoch===current){saving=false;update();}}
  }
  function discard(){if(saving||loading)return;cancelGesture();items=JSON.parse(saved);undo=[];redo=[];selected=null;pendingSave=null;message='';failed=false;render();update();}
  $('annotation-save').addEventListener('click',save);
  $('annotation-discard').addEventListener('click',()=>{if(dirty()&&window.confirm('Discard unsaved annotations and return to the last loaded save?'))discard();});
  $('annotation-reload').addEventListener('click',()=>{if(loading||saving||locked)return;if(dirty()&&!window.confirm('Discard this draft and reload the latest saved annotations? Download draft JSON first if you need to keep your work.'))return;load(map);});
  $('annotation-download').addEventListener('click',event=>{if($('annotation-download').getAttribute('aria-disabled')==='true')event.preventDefault();});
  $('annotation-draft-download').addEventListener('click',()=>{
    if(!map||saving||loading||locked)return;
    const blob=new Blob([JSON.stringify({schema:config.schema||'atlas-map-annotations/v1',id:map.id,binding,revision,items},null,2)],{type:'application/json'});
    const link=document.createElement('a'),href=URL.createObjectURL(blob);link.href=href;link.download=map.id+'-annotation-draft.json';link.click();setTimeout(()=>URL.revokeObjectURL(href),1000);
  });
  $('map-reader').addEventListener('keydown',event=>{
    if(!active||event.target.isContentEditable||['INPUT','SELECT','TEXTAREA'].includes(event.target.tagName)||$('map-sheet-panel').hidden)return;
    if(event.key==='Escape'){event.preventDefault();cancelGesture();setTool('pan');return;}
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){event.preventDefault();save();return;}
    if((event.ctrlKey||event.metaKey)&&['z','y'].includes(event.key.toLowerCase())){event.preventDefault();undoRedo(event.shiftKey||event.key.toLowerCase()==='y');return;}
    if(event.key==='Delete'||event.key==='Backspace'){if(selected){event.preventDefault();removeSelected();}}
  });
  const client={load,stop,save,discard,
    setActive(value){if(active===Boolean(value))return;cancelGesture();active=Boolean(value);render();update();},
    closeState:()=>({dirty:dirty()||!!gesture,saving,opening:loading}),
    canNavigate(){if(dirty()||saving||loading||gesture||locked){note('Save or discard your annotations before leaving this page. Wait for any load or save to finish.',true);if(!active)$('map-tab-annotations').click();return false;}return true;},
    prepare(){cancelGesture();locked=true;update();},cancelClose(){locked=false;update();},automationLocked:()=>locked,
    panAllowed:()=>!active||tool==='pan'||!visible||!ready};
  update();
  return client;
};
window.atlasMapAnnotations=window.createAtlasAnnotations();
