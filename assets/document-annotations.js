'use strict';
(()=>{
  const $=id=>document.getElementById(id), ids={
    'map-annotation-layer':'doc-a-layer','map-image':'doc-a-image',
    'map-tab-annotations':'tab-annotations','map-reader':'annotations-panel',
    'map-sheet-panel':'annotations-panel'
  };
  for(const element of $('doc-a-map-annotation-tools').querySelectorAll('[id]'))ids[element.id.slice(6)]=element.id;
  const editor=window.createAtlasAnnotations({ids,routePrefix:'document-',schema:'atlas-document-annotations/v1'});
  let doc=null, page=0, active=false, pan=null;
  let exporting=false;
  const dialog=$('document-export-dialog');
  function exportOptions(){
    queueMicrotask(() => window.atlasReaders?.syncBusy());
    const guard=editor.closeState();
    $('document-export-annotated').disabled=exporting||guard.dirty||guard.saving||guard.opening;
    $('document-export-clean').disabled=exporting||guard.saving||guard.opening;
    $('document-export-cancel').disabled=exporting;
  }
  function showExport(event){
    event.preventDefault();
    if(!doc?.available||exporting||editor.automationLocked())return;
    exportOptions();
    const guard=editor.closeState();
    $('document-export-status').textContent=guard.dirty?'Save or discard the current page’s unsaved annotations before exporting with annotations. Cancel to return to your draft.':guard.saving||guard.opening?'Wait for the current page to finish loading or saving, then reopen Export.':'Uses the latest saved annotations from every page.';
    dialog.showModal();
  }
  async function exportDocument(annotated){
    const guard=editor.closeState();
    if(!doc||exporting||guard.saving||guard.opening||(annotated&&guard.dirty))return;
    exporting=true;editor.prepare();exportOptions();
    $('document-export-status').textContent='Preparing the complete PDF…';
    try{
      const route=annotated?'document-annotated-pdf':'document-pdf';
      const response=await fetch(annotated ? location.pathname+'editor/'+route+'?'+new URLSearchParams({id:doc.id}) : media('pdf',doc.id,true),{cache:'no-store',signal:AbortSignal.timeout(180000)});
      if(!response.ok){let message='PDF export failed. Please try again.';try{message=(await response.json()).error||message;}catch{}throw new Error(message);}
      const blob=await response.blob();
      if(!blob.type.includes('application/pdf'))throw new Error('The server did not return a PDF. Confirm the updated database and try again.');
      const href=URL.createObjectURL(blob),link=document.createElement('a');
      link.href=href;link.download=(doc.recording ? doc.county+'_'+doc.recording : doc.filename.replace(/\.pdf$/i,''))+(annotated?'_annotated':'')+'.pdf';
      document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(href),60000);
      dialog.close();
    }catch(error){$('document-export-status').textContent=error.name==='TimeoutError'?'The PDF export timed out. Please try again.':error.message;}
    finally{exporting=false;editor.cancelClose();exportOptions();}
  }
  $('download-pdf').addEventListener('click',showExport);
  $('doc-a-export-pdf').addEventListener('click',showExport);
  $('document-export-annotated').addEventListener('click',()=>exportDocument(true));
  $('document-export-clean').addEventListener('click',()=>exportDocument(false));
  $('document-export-cancel').addEventListener('click',()=>{if(!exporting)dialog.close();});
  dialog.addEventListener('cancel',event=>{if(exporting)event.preventDefault();});
  function layout(){
    if(!active)return;
    const width=$('doc-a-zoom').value==='fit'?Math.max(180,Math.min(1020,$('doc-a-scroll').clientWidth-64)):850*Number($('doc-a-zoom').value)/100;
    $('doc-a-sheet').style.setProperty('--annotation-page-width',width+'px');
  }
  function choose(value){
    if(!doc?.available||!doc.pages.length)return;
    const next=Number(value);
    if(next===page)return;
    if(!editor.canNavigate()){$('doc-a-page').value=String(page);return;}
    const source=doc.pages.find(item=>item.page===next);if(!source)return;
    page=next;$('doc-a-page').value=String(page);
    const id=doc.id+':'+page;
    $('doc-a-caption').textContent=`Page ${page} of ${doc.pages.length} · Annotation copy`;
    $('doc-a-error').textContent='Loading page…';$('doc-a-image').hidden=true;
    $('doc-a-image').src=location.pathname+'editor/document-annotation-image?'+new URLSearchParams({id});
    editor.load({id,available:true,width:source.width,height:source.height});
    $('doc-a-scroll').scrollTop=0;$('doc-a-scroll').scrollLeft=0;layout();
  }
  $('doc-a-image').addEventListener('load',()=>{$('doc-a-image').hidden=false;$('doc-a-error').textContent='';});
  $('doc-a-image').addEventListener('error',()=>{$('doc-a-image').hidden=true;$('doc-a-error').textContent='Page unavailable. Reopen the document after confirming the updated database in Tools → Settings.';});
  $('doc-a-page').addEventListener('change',()=>choose($('doc-a-page').value));
  $('doc-a-zoom').addEventListener('change',layout);
  window.addEventListener('resize',layout);
  const scroll=$('doc-a-scroll');
  scroll.addEventListener('wheel',event=>{
    if(!event.ctrlKey&&!event.metaKey)return;
    event.preventDefault();
    const before=$('doc-a-image').getBoundingClientRect();
    if(!before.width)return;
    const x=(event.clientX-before.left)/before.width,y=(event.clientY-before.top)/before.height;
    const current=$('doc-a-zoom').value==='fit'?before.width/8.5:Number($('doc-a-zoom').value);
    const steps=[25,50,75,100,125,150,200,250,300,400];if(event.deltaY>0)steps.reverse();
    const next=steps.find(n=>event.deltaY>0?n<current-.1:n>current+.1);if(next===undefined)return;
    $('doc-a-zoom').value=String(next);layout();
    const after=$('doc-a-image').getBoundingClientRect();
    scroll.scrollLeft+=after.left+x*after.width-event.clientX;
    scroll.scrollTop+=after.top+y*after.height-event.clientY;
  },{passive:false});
  scroll.addEventListener('pointerdown',event=>{
    if(event.button!==0||!editor.panAllowed()||event.target!==$('doc-a-image'))return;
    event.preventDefault();pan={id:event.pointerId,x:event.clientX,y:event.clientY,left:scroll.scrollLeft,top:scroll.scrollTop};scroll.setPointerCapture(event.pointerId);
  });
  scroll.addEventListener('pointermove',event=>{if(pan?.id===event.pointerId){scroll.scrollLeft=pan.left+pan.x-event.clientX;scroll.scrollTop=pan.top+pan.y-event.clientY;}});
  for(const name of ['pointerup','pointercancel','lostpointercapture'])scroll.addEventListener(name,event=>{if(pan?.id===event.pointerId){pan=null;if(scroll.hasPointerCapture(event.pointerId))scroll.releasePointerCapture(event.pointerId);}});
  window.atlasDocumentAnnotations={...editor,
    closeState(){return {...editor.closeState(),saving:exporting||editor.closeState().saving};},
    automationLocked:()=>exporting||dialog.open||editor.automationLocked(),
    canNavigate:()=>!exporting&&!dialog.open&&editor.canNavigate(),
    open(value){
      doc=value;page=0;$('doc-a-page').replaceChildren();
      for(const item of doc.pages){const option=document.createElement('option');option.value=item.page;option.textContent=String(item.page);$('doc-a-page').append(option);}
      $('doc-a-page').disabled=!doc.available||!doc.pages.length;
      $('tab-annotations').disabled=$('doc-a-page').disabled;
      if(active)choose(doc.pages[0]?.page);
    },
    setActive(value){active=value;editor.setActive(value);if(value&&!page)choose(doc?.pages[0]?.page);requestAnimationFrame(layout);},
    stop(){editor.stop();doc=null;page=0;pan=null;$('tab-annotations').disabled=true;$('doc-a-image').hidden=true;$('doc-a-image').removeAttribute('src');$('doc-a-zoom').value='fit';}
  };
})();
