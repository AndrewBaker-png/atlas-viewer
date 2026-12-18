'use strict';
window.atlasReaders = (() => {
  const $ = id => document.getElementById(id);
  const state = {selected:null, selectedMap:null, section:'', view:'pdf', observers:[], currentPage:1};
  const PDF_ZOOM_STEPS = [25,50,75,100,125,150,200,250,300,400];
  let pdfPan, mapPan, scrollFrame;
function buildPages(doc) {
  const observer=new IntersectionObserver(entries=>{
    for(const item of entries) if(item.isIntersecting) {loadImage(item.target,doc);observer.unobserve(item.target);}
  },{root:$('page-scroll'),rootMargin:'650px 0px'});
  const thumbs=new IntersectionObserver(entries=>{
    for(const item of entries) if(item.isIntersecting) {
      const img=item.target.querySelector('img'); img.src=apiURL('document-page',{id:doc.id,page:item.target.dataset.page,width:180}); thumbs.unobserve(item.target);
    }
  },{root:$('page-nav'),rootMargin:'200px'});
  state.observers.push(observer,thumbs);
  for(const page of doc.pages) {
    const figure=node('figure','pdf-sheet'); figure.dataset.page=page.page;
    const caption=node('figcaption','page-caption'); caption.append(node('span','',`Page ${page.page} of ${doc.pages.length}`));
    const source=page.source_pdf_pages?.length?'Original PDF '+(page.source_pdf_pages.length>1?'pages ':'page ')+page.source_pdf_pages.join(', '):'';
    caption.append(node('span','source-label',source));
    const wrap=node('div','page-image-wrap'); wrap.style.aspectRatio=`${page.width} / ${page.height}`;
    const message=node('div','page-placeholder','Loading page '+page.page+'…'),img=node('img');
    img.className="doc-image"; img.alt=`${doc.county} ${doc.recording||doc.filename}, page ${page.page}`; img.decoding='async'; img.hidden=true; img.draggable=false;
    img.addEventListener('load',()=>{img.hidden=false;wrap.style.aspectRatio=img.naturalWidth+' / '+img.naturalHeight;message.hidden=true;wrap.classList.remove('failed');});
    img.addEventListener('error',()=>{
      img.hidden=true;message.hidden=false;wrap.classList.add('failed'); message.replaceChildren(document.createTextNode('Page '+page.page+' could not be loaded.'));
      const retry=node('button','page-error-action','Retry page');retry.addEventListener('click',()=>{figure.dataset.loaded='';message.textContent='Loading page '+page.page+'…';loadImage(figure,doc);});message.append(retry);
    });
    wrap.append(message,img);figure.append(caption,wrap);$('page-stream').append(figure); observer.observe(figure);
    const thumb=node('button','page-thumb');thumb.dataset.page=page.page;thumb.setAttribute('aria-label','Go to PDF page '+page.page);
    const thumbnail=node('img');thumbnail.alt='';thumbnail.style.aspectRatio=`${page.width} / ${page.height}`;
    thumbnail.addEventListener('error',()=>{thumbnail.hidden=true;});thumb.append(thumbnail,node('span','',String(page.page)));
    thumb.addEventListener('click',()=>jumpPage(page.page));$('page-nav').append(thumb);thumbs.observe(thumb);
  }
  requestAnimationFrame(()=>{fitPages();$('page-scroll').scrollTop=0;$('page-scroll').scrollLeft=0;});
}
function loadImage(figure,doc) {
  if(state.selected?.id!==doc.id) return;
  const enlarged=$('zoom').value!=='fit'&&Number($('zoom').value)>100;
  const width=enlarged||figure.getBoundingClientRect().width*(window.devicePixelRatio||1)>1200?1800:1200;
  // Keep a sharper preview when zooming back out; do not refetch or downgrade it.
  if(Number(figure.dataset.loaded)>=width) return;
  figure.dataset.loaded=String(width);
  figure.querySelector('img').src=apiURL('document-page',{id:doc.id,page:figure.dataset.page,width});
}
function pdfZoomPercent() {
  const sheet=$('page-stream').children[0];
  return $('zoom').value==='fit'?(sheet?.getBoundingClientRect().width||850)/8.5:Number($('zoom').value);
}
function updateZoomControls() {
  const available=Boolean(state.selected?.pages.length),percent=pdfZoomPercent();
  $('zoom').disabled=!available;
  $('pdf-zoom-out').disabled=!available||percent<=PDF_ZOOM_STEPS[0];
  $('pdf-zoom-in').disabled=!available||percent>=PDF_ZOOM_STEPS.at(-1);
  $('pdf-zoom-fit').disabled=!available||$('zoom').value==='fit';
}
function pageZoomAnchor(point) {
  const scroll=$('page-scroll'),outer=scroll.getBoundingClientRect();
  const x=point?.x??outer.left+scroll.clientWidth/2,y=point?.y??outer.top+scroll.clientHeight/2;
  let nearest=null,distance=Infinity;
  for(const sheet of $('page-stream').children) {
    const wrap=sheet.querySelector('.page-image-wrap');if(!wrap)continue;
    const rect=wrap.getBoundingClientRect(),gap=Math.max(rect.top-y,y-rect.bottom,0);
    if(rect.width&&rect.height&&gap<distance) {nearest={wrap,rect};distance=gap;}
    if(gap===0)break;
  }
  if(!nearest)return null;
  const {wrap,rect}=nearest;
  return {wrap,x:(x-rect.left)/rect.width,y:(y-rect.top)/rect.height,offsetX:x-outer.left,offsetY:y-outer.top};
}
function restorePageZoomAnchor(anchor) {
  if(!anchor)return;
  const scroll=$('page-scroll'),outer=scroll.getBoundingClientRect(),rect=anchor.wrap.getBoundingClientRect();
  scroll.scrollLeft+=rect.left+anchor.x*rect.width-outer.left-anchor.offsetX;
  scroll.scrollTop+=rect.top+anchor.y*rect.height-outer.top-anchor.offsetY;
}
function refreshPageImages() {
  if(state.view!=='pdf'||!state.selected)return;
  const outer=$('page-scroll').getBoundingClientRect();
  for(const sheet of $('page-stream').children) {
    if(!sheet.dataset.page)continue;
    const rect=sheet.getBoundingClientRect();
    if(rect.bottom>=outer.top-650&&rect.top<=outer.bottom+650)loadImage(sheet,state.selected);
  }
}
function layoutPages(anchor) {
  if(state.view!=='pdf'||!state.selected) return;
  const width=$('page-scroll').clientWidth;
  if(!width) return;
  const pageWidth=$('zoom').value==='fit'?Math.max(180,Math.min(1020,width-(width<450?24:64))):Math.round(850*Number($('zoom').value)/100);
  $('page-stream').style.setProperty('--page-width',pageWidth+'px');
  restorePageZoomAnchor(anchor);updateZoomControls();refreshPageImages();
}
function fitPages() {layoutPages(pageZoomAnchor());}
function setPageZoom(value,point) {
  if(state.view!=='pdf'||!state.selected?.pages.length)return;
  if(value!=='fit'&&!PDF_ZOOM_STEPS.includes(Number(value)))return;
  const anchor=pageZoomAnchor(point);
  $('zoom').value=String(value);layoutPages(anchor);
}
function stepPageZoom(direction,point) {
  const percent=pdfZoomPercent(),steps=direction>0?PDF_ZOOM_STEPS:[...PDF_ZOOM_STEPS].reverse();
  const next=steps.find(value=>direction>0?value>percent+.1:value<percent-.1);
  if(next!==undefined)setPageZoom(next,point);
}
function endPDFPan(event) {
  if(!pdfPan||(event&&event.pointerId!==pdfPan.id))return;
  const scroll=$('page-scroll'),id=pdfPan.id;pdfPan=null;
  scroll.classList.remove('pdf-panning');
  if(scroll.hasPointerCapture(id))scroll.releasePointerCapture(id);
}
function updateCurrent(page) {
  if(!state.selected?.pages.length) return;
  state.currentPage=page;
  if(document.activeElement!==$('page-number')) $('page-number').value=page;
  $('page-prev').disabled=page<=1; $('page-next').disabled=page>=state.selected.pages.length;
  for(const button of $('page-nav').children) {
    const active=Number(button.dataset.page)===page;button.classList.toggle('active',active);
    if(active) button.setAttribute('aria-current','page'); else button.removeAttribute('aria-current');
    if(active && state.view==='pdf') {
      const nav=$('page-nav'),outer=nav.getBoundingClientRect(),inner=button.getBoundingClientRect();
      if(inner.top<outer.top) nav.scrollTop+=inner.top-outer.top-8;
      else if(inner.bottom>outer.bottom) nav.scrollTop+=inner.bottom-outer.bottom+8;
    }
  }
}
function jumpPage(value) {
  if(!state.selected?.pages.length) return;
  const page=Math.max(1,Math.min(state.selected.pages.length,Math.round(Number(value)||1)));
  const sheet=$('page-stream').querySelector(`[data-page="${page}"]`);
  if(!sheet) return;
  loadImage(sheet,state.selected);
  $('page-scroll').scrollTop+=sheet.getBoundingClientRect().top-$('page-scroll').getBoundingClientRect().top-18;
  $('page-number').value=page; updateCurrent(page);
}
function fitMap() {
  const map=state.selectedMap;if(!map||$('map-sheet-panel').hidden||$('map-reader').hidden)return;
  const image=$('map-image'),scroll=$('map-image-scroll'),zoom=$('map-zoom').value;
  const scale=zoom==='fit' ? Math.min(1,Math.max(100,scroll.clientWidth-48)/map.width,Math.max(100,scroll.clientHeight-90)/map.height) : Number(zoom)/100;
  image.style.width=Math.round(map.width*scale)+'px';image.style.height='auto';
  $('map-sheet').style.width=image.style.width;
  updateMapZoomControls();
}
function mapZoomAvailable() {
  return state.section==='maps'&&Boolean(state.selectedMap?.available)&&!$('map-reader').hidden&&!$('map-sheet-panel').hidden&&!$('map-image').hidden;
}
function mapZoomPercent() {
  return $('map-zoom').value==='fit'?parseFloat($('map-image').style.width)/state.selectedMap.width*100:Number($('map-zoom').value);
}
function updateMapZoomControls() {
  const available=mapZoomAvailable(),percent=available?mapZoomPercent():100;
  $('map-zoom').disabled=!available;
  $('map-zoom-out').disabled=!available||percent<=PDF_ZOOM_STEPS[0];
  $('map-zoom-in').disabled=!available||percent>=PDF_ZOOM_STEPS.at(-1);
  $('map-zoom-fit').disabled=!available||$('map-zoom').value==='fit';
}
function setMapZoom(value,point) {
  if(!mapZoomAvailable()||(value!=='fit'&&!PDF_ZOOM_STEPS.includes(Number(value))))return;
  const image=$('map-image'),scroll=$('map-image-scroll'),before=image.getBoundingClientRect(),outer=scroll.getBoundingClientRect();
  const x=point?.x??outer.left+scroll.clientWidth/2,y=point?.y??outer.top+scroll.clientHeight/2;
  const fractionX=(x-before.left)/before.width,fractionY=(y-before.top)/before.height;
  $('map-zoom').value=String(value);fitMap();
  if(value==='fit') {scroll.scrollLeft=0;scroll.scrollTop=0;}
  else if(before.width&&before.height) {
    const after=image.getBoundingClientRect();
    scroll.scrollLeft+=after.left+fractionX*after.width-x;
    scroll.scrollTop+=after.top+fractionY*after.height-y;
  }
}
function stepMapZoom(direction,point) {
  if(!mapZoomAvailable())return;
  const percent=mapZoomPercent(),steps=direction>0?PDF_ZOOM_STEPS:[...PDF_ZOOM_STEPS].reverse();
  const next=steps.find(value=>direction>0?value>percent+.1:value<percent-.1);
  if(next!==undefined)setMapZoom(next,point);
}
function endMapPan(event) {
  if(!mapPan||(event&&event.pointerId!==mapPan.id))return;
  const scroll=$('map-image-scroll'),id=mapPan.id;mapPan=null;
  scroll.classList.remove('map-panning');
  if(scroll.hasPointerCapture(id))scroll.releasePointerCapture(id);
}
$('page-prev').addEventListener('click',()=>jumpPage(state.currentPage-1));
$('page-next').addEventListener('click',()=>jumpPage(state.currentPage+1));
$('page-number').addEventListener('change',event=>jumpPage(event.target.value));
$('page-number').addEventListener('keydown',event=>{if(event.key==='Enter') {event.preventDefault();jumpPage(event.target.value);event.target.blur();}});
$('zoom').addEventListener('change',()=>setPageZoom($('zoom').value));
$('pdf-zoom-in').addEventListener('click',()=>stepPageZoom(1));
$('pdf-zoom-out').addEventListener('click',()=>stepPageZoom(-1));
$('pdf-zoom-fit').addEventListener('click',()=>setPageZoom('fit'));
$('page-scroll').addEventListener('wheel',event=>{
  if(!(event.ctrlKey||event.metaKey)||!event.deltaY||!state.selected?.pages.length||state.view!=='pdf')return;
  event.preventDefault();
  stepPageZoom(event.deltaY<0?1:-1,{x:event.clientX,y:event.clientY});
},{passive:false});
$('pdf-panel').addEventListener('keydown',event=>{
  if(event.altKey||event.target.isContentEditable||['INPUT','TEXTAREA','SELECT'].includes(event.target.tagName))return;
  if(!state.selected?.pages.length||state.view!=='pdf')return;
  if(['+','=','-','0'].includes(event.key)) {
    event.preventDefault();
    if(event.key==='0')setPageZoom('fit');else stepPageZoom(event.key==='-'?-1:1);
  }
});
$('page-scroll').addEventListener('pointerdown',event=>{
  if(event.pointerType!=='mouse'||event.button!==0||event.target.closest('button')||!event.target.closest('.page-image-wrap'))return;
  const scroll=$('page-scroll');event.preventDefault();scroll.focus({preventScroll:true});
  pdfPan={id:event.pointerId,x:event.clientX,y:event.clientY,left:scroll.scrollLeft,top:scroll.scrollTop};
  scroll.setPointerCapture(event.pointerId);scroll.classList.add('pdf-panning');
});
$('page-scroll').addEventListener('pointermove',event=>{
  if(!pdfPan||event.pointerId!==pdfPan.id)return;
  $('page-scroll').scrollLeft=pdfPan.left+pdfPan.x-event.clientX;
  $('page-scroll').scrollTop=pdfPan.top+pdfPan.y-event.clientY;
});
for(const type of ['pointerup','pointercancel','lostpointercapture'])$('page-scroll').addEventListener(type,endPDFPan);
$('page-scroll').addEventListener('scroll',()=>{
  if(scrollFrame) return;
  scrollFrame=requestAnimationFrame(()=>{
    scrollFrame=null;if(!state.selected||state.view!=='pdf') return;
    const top=$('page-scroll').getBoundingClientRect().top+60;
    let closest=1;
    for(const sheet of $('page-stream').children) {if(sheet.getBoundingClientRect().top<=top) closest=Number(sheet.dataset.page);else break;}
    if(closest!==state.currentPage) updateCurrent(closest);
    refreshPageImages();
  });
},{passive:true});
new ResizeObserver(fitPages).observe($('page-scroll'));
new ResizeObserver(fitMap).observe($('map-image-scroll'));
$('map-zoom').addEventListener('change',()=>setMapZoom($('map-zoom').value));
$('map-zoom-in').addEventListener('click',()=>stepMapZoom(1));
$('map-zoom-out').addEventListener('click',()=>stepMapZoom(-1));
$('map-zoom-fit').addEventListener('click',()=>setMapZoom('fit'));
$('map-image-scroll').addEventListener('wheel',event=>{
  if(!(event.ctrlKey||event.metaKey)||!event.deltaY||$('map-reader').hidden||$('map-sheet-panel').hidden)return;
  // Consume browser zoom even while the sheet is loading or at a zoom limit.
  event.preventDefault();stepMapZoom(event.deltaY<0?1:-1,{x:event.clientX,y:event.clientY});
},{passive:false});
$('map-reader').addEventListener('keydown',event=>{
  if(event.altKey||event.target.isContentEditable||['INPUT','TEXTAREA','SELECT'].includes(event.target.tagName)||$('map-reader').hidden||$('map-sheet-panel').hidden)return;
  if(['+','=','-','0'].includes(event.key)) {
    event.preventDefault();
    if(event.key==='0')setMapZoom('fit');else stepMapZoom(event.key==='-'?-1:1);
  }
});
$('map-image-scroll').addEventListener('pointerdown',event=>{
  if(event.pointerType!=='mouse'||event.button!==0||event.target!==$('map-image')||!mapZoomAvailable()||(window.atlasMapAnnotations&&!window.atlasMapAnnotations.panAllowed()))return;
  const scroll=$('map-image-scroll');event.preventDefault();scroll.focus({preventScroll:true});
  mapPan={id:event.pointerId,x:event.clientX,y:event.clientY,left:scroll.scrollLeft,top:scroll.scrollTop};
  scroll.setPointerCapture(event.pointerId);scroll.classList.add('map-panning');
});
$('map-image-scroll').addEventListener('pointermove',event=>{
  if(!mapPan||event.pointerId!==mapPan.id)return;
  $('map-image-scroll').scrollLeft=mapPan.left+mapPan.x-event.clientX;
  $('map-image-scroll').scrollTop=mapPan.top+mapPan.y-event.clientY;
});
for(const type of ['pointerup','pointercancel','lostpointercapture'])$('map-image-scroll').addEventListener(type,endMapPan);
  let busy = false, currentHash = '';
  function syncBusy() {
    const editing = [atlasMapAnnotations, atlasDocumentAnnotations].some(editor => {
      const {dirty,saving} = editor.closeState();
      return dirty || saving;
    });
    if (busy !== editing) window.ipc?.postMessage(editing ? 'reader-busy' : 'reader-clean');
    busy = editing;
    return busy;
  }
  function mayLeave() {
    if (!syncBusy()) return true;
    history.replaceState(history.state,'',currentHash);
    showError('Save or discard your annotation changes before leaving, and wait for any export to finish.');
    return false;
  }
  window.addEventListener('beforeunload', event => {
    if (syncBusy()) {event.preventDefault(); event.returnValue = '';}
  });
  function stop() {
    atlasDocumentAnnotations.setActive(false);
    atlasDocumentAnnotations.stop();
    atlasMapAnnotations.setActive(false);
    atlasMapAnnotations.stop();
    currentHash = location.hash;
    for (const observer of state.observers) observer.disconnect();
    state.observers.length = 0;
    endPDFPan();
    endMapPan();
    state.selected = state.selectedMap = null;
    state.section = '';
    state.currentPage = 1;
    state.view = 'pdf';
    $('reader').hidden = $('map-reader').hidden = true;
    for (const id of ['page-nav','page-stream','text-stream','document-details','source-details',
                      'document-map-list','map-details','map-source-details','map-document-list','map-annotation-layer'])
      $(id).replaceChildren();
    $('document-export-dialog').close();
    $('map-image').onload = $('map-image').onerror = null;
    $('map-image').removeAttribute('src');
    $('map-image').hidden = true;
  }
  function fields(id, entries) {
    for (const [key, value] of entries)
      $(id).append(node('dt','',key), node('dd','',String(value ?? 'Unavailable')));
  }
  function mediaAction(id, kind, key, download=false) {
    $(id).hidden = false;
    $(id).href = media(kind, key, download);
  }
  function showPanel(tabs, selected) {
    for (const [buttonId, panel] of Object.entries(tabs)) {
      const active = panel === selected;
      $(buttonId).classList.toggle('active', active);
      $(buttonId).setAttribute('aria-pressed', String(active));
      $(panel).hidden = !active;
    }
  }
  function addLink(list, label, hash) {
    const item = node('li','connection-description');
    item.append(anchor(label, hash));
    list.append(item);
  }
  function parcelLinks(list, doc, data) {
    if (data.parcel_na) {
      const item=node('li','connection-description');
      item.append(parcelEvidence(data.parcel_na));list.append(item);
    }
    for (const row of [...(data.state_parcels || []), ...(data.portions || [])]) {
      const item=node('li','connection-description');
      item.append(parcelEvidence(row));list.append(item);
    }
    const pins = new Set(data.reviewed_parcels.map(r => r.key));
    for (const row of data.reviewed_parcels) {
      const item = node('li','connection-description');
      item.append(anchor('Research ' + row.county + ' parcel ' + row.key,
        '#parcels&' + new URLSearchParams({county:row.county, pin:row.key})), parcelEvidence(row));
      list.append(item);
    }
    for (const parcel of doc?.verified_parcels || []) {
      const pin = parcel.parcel_id;
      if (!pin || pins.has(pin)) continue;
      pins.add(pin);
      addLink(list, 'Research ' + doc.county + ' parcel ' + pin,
        '#parcels&' + new URLSearchParams({county:doc.county,pin}));
    }
  }
  function backButton(id, fallback) {
    const previous = history.state?.readerParent;
    const parent = previous && new URLSearchParams(previous.slice(1)).keys().next().value;
    const label = {doc:'document',map:'map',documents:'Documents',maps:'Maps',flags:'PDF review flags',
      parcels:'Parcel Viewer','parcel-work':'Link parcels',traverse:'Traverse review',wiki:'Wiki',review:'Text search'}[parent];
    $(id).replaceChildren(symbol('left'),document.createTextNode('Back to '+(label || fallback)));
    $(id).onclick = () => {if (label) history.back(); else location.hash = fallback.toLowerCase();};
  }
  function savedLinks(list, items) {
    for (const item of items || []) {
      const kind = {document:'doc', map:'map', wiki:'wiki'}[item.kind];
      if (kind) addLink(list,item.label,'#'+kind+'='+encodeURIComponent(item.id));
    }
  }
  function advanced(kind, id, task) {
    if (!window.ipc) return showError('Open the desktop app to use the original Atlas editor.');
    window.ipc.postMessage(['reader',kind,id,task].join(':'));
  }
  async function openDocument(id, params, signal) {
    const data = await request('document',{id},signal);
    if (signal.aborted) return;
    const doc = data.document;
    doc.pages = doc.available ? data.mapping.map(p => ({...p,width:p.width||850,height:p.height||1100})) : [];
    state.selected = doc;
    $('reader').hidden = false;
    $('reader-title').textContent = doc.recording || doc.filename;
    $('review-warning').hidden = !doc.review_required;
    $('review-reason').textContent = doc.review_reason;
    backButton('back','Documents');
    const received = doc.id >= 1000000000;
    $('document-review').hidden = received || !summary.editor || !window.ipc;
    $('document-maps').hidden = received;
    $('text-explanation').textContent = received ? 'Imported readings follow the original PDF page order.' : 'Shows saved page edits. OCR page numbers can differ from the PDF.';
    $('document-review').onclick = () => advanced('doc',id,'review');
    $('document-maps').onclick = () => location.hash = 'maps&document='+id;
    mediaAction('open-pdf','pdf',id);
    mediaAction('download-pdf','pdf',id,true);
    $('open-pdf').hidden = $('download-pdf').hidden = !doc.available;
    mediaAction('original-pdf','original',id);
    $('tab-annotations').hidden = !summary.editor;
    $('tab-annotations').disabled = !doc.available;
    atlasDocumentAnnotations.open(doc);
    const panels = {'tab-pdf':'pdf-panel','tab-text':'text-panel','tab-details':'details-panel','tab-annotations':'annotations-panel'};
    function tab(name) {
      if (state.view === 'annotations' && name !== 'annotations' && !atlasDocumentAnnotations.canNavigate()) return;
      state.view = name;
      showPanel(panels,{pdf:'pdf-panel',text:'text-panel',details:'details-panel',annotations:'annotations-panel'}[name]);
      atlasDocumentAnnotations.setActive(name === 'annotations');
      if (name === 'pdf') fitPages();
    }
    for (const [key, name] of [['tab-pdf','pdf'],['tab-text','text'],['tab-details','details'],['tab-annotations','annotations']])
      $(key).onclick = () => tab(name);
    fields('document-details', [['Recording number',doc.recording],['County',doc.county],['Filename',doc.filename],
      ['PDF pages',doc.page_count],['Saved OCR pages',doc.ocr_pages],['PDF review',doc.review_reason||'No PDF review flag recorded']]);
    for (const parcel of doc.verified_parcels || [])
      fields('document-details',[['Verified parcel ID',parcel.parcel_id || parcel.printed_id]]);
    fields('source-details',[['Document ID',doc.document_id],['Source filename',doc.filename]]);
    const form = $('exhibit-form'), exporter = $('exhibit-export');
    exporter.hidden = !summary.importer;
    exporter.open = false;
    form.reset();
    const submit = form.querySelector('button'), status = form.querySelector('[role=status]');
    submit.disabled = false;
    status.textContent = '';
    form.onsubmit = async event => {
      event.preventDefault();
      submit.disabled = true;
      status.textContent = 'Preparing selected pages…';
      try {
        const fields = new FormData(form), kind = fields.get('kind');
        const response = await fetch(apiURL('exhibit', {id, kind, pages: fields.get('pages'),
          rotation: fields.get('rotation'), expand: fields.has('expand') ? '1' : '0'}), {signal});
        if (!response.ok) throw Error((await response.json()).error);
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = (doc.recording || 'document') + (kind === 'pdf' ? '-exhibit.pdf' : '-map.png');
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        status.textContent = 'Download prepared.';
      } catch (error) {
        if (!signal.aborted) status.textContent = error.message;
      } finally {
        if (!signal.aborted) submit.disabled = false;
      }
    };
    $('document-map-links').hidden = false;
    for (const sheet of data.maps) addLink($('document-map-list'),sheet.filename,'#map='+sheet.id);
    savedLinks($('document-map-list'),data.links);
    parcelLinks($('document-map-list'), doc, data);
    $('document-map-status').textContent = $('document-map-list').children.length ? '' : 'No linked records.';
    const count = doc.pages.length;
    $('page-total').textContent = 'of '+count;
    $('page-number').max = count;
    $('page-number').value = 1;
    $('page-number').disabled = $('page-prev').disabled = $('page-next').disabled = !count;
    $('zoom').value = 'fit';
    tab('pdf');
    buildPages(doc);
    updateCurrent(1);
    updateZoomControls();
    if (!count) $('page-stream').append(node('p','empty','The viewing PDF is unavailable. Check Document details for the original PDF.'));
    const textObserver = new IntersectionObserver(async entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || signal.aborted) continue;
        textObserver.unobserve(entry.target);
        const section = entry.target;
        try {
          const data = await request('text',{id,page:section.dataset.page},signal);
          if (signal.aborted) return;
          for (const block of data.blocks) {
            if (block.source !== 'Original OCR') section.append(node('p','ocr-reading-label',block.source));
            section.append(node('p','ocr-reading-text',block.text));
            if (block.original) {
              const original = node('details');
              original.append(node('summary','','Original OCR'),node('p','ocr-reading-text',block.original));
              section.append(original);
            }
          }
          if (!data.blocks.length) section.append(node('p','','No saved text on this page.'));
        } catch (e) { if (!signal.aborted) section.append(node('p','viewer-warning',e.message)); }
      }
    },{root:$('text-panel'),rootMargin:'400px'});
    state.observers.push(textObserver);
    let target;
    for (const p of data.ocr) {
      const article = node('article','ocr-page');
      article.dataset.page = p.page;
      article.append(node('h2','',(received ? 'Source PDF page ' : 'OCR analysis page ')+p.page));
      $('text-stream').append(article);
      textObserver.observe(article);
      if (String(p.page) === params.get('ocr')) target = article;
    }
    if (!data.ocr.length) $('text-stream').append(node('p','viewer-empty','No saved OCR pages for this document.'));
    if (params.has('related')) tab('details');
    else if (params.has('ocr')) { tab('text'); target?.scrollIntoView({block:'start'}); }
    else if (params.has('originalPage')) {
      const original = params.get('originalPage');
      const mapped = doc.pages.find(p => p.source_pdf_pages?.some(n => String(n) === original));
      if (mapped) requestAnimationFrame(() => { if (!signal.aborted) jumpPage(mapped.page); });
      else {
        tab('details');
        showError('Parcel evidence is on original PDF page ' + original + '. Open the original PDF in Document details.');
      }
    }
    else if (params.has('page')) requestAnimationFrame(() => { if (!signal.aborted) jumpPage(params.get('page')); });
  }
  async function openMap(id, signal) {
    const data = await request('map',{id},signal);
    if (signal.aborted) return;
    const map = data.map;
    state.selectedMap = {...map, available:map.document !== null};
    state.section = 'maps';
    $('map-reader').hidden = false;
    $('map-title').textContent = map.recording || map.filename;
    $('map-recording-subtitle').hidden = !map.recording;
    $('map-pages').textContent = 'Original PDF pages '+map.pages.join(', ');
    $('map-warning').hidden = !map.warning;
    $('map-warning-reason').textContent = map.warning;
    backButton('map-back','Maps');
    $('map-document').disabled = $('map-review').disabled = !data.document;
    $('map-document').onclick = () => location.hash = 'doc='+data.document.id;
    $('map-review').onclick = () => advanced('map',id,'review');
    $('map-review').hidden = !summary.editor || !window.ipc;
    $('map-tab-annotations').hidden = !summary.editor;
    $('map-tab-annotations').disabled = !state.selectedMap.available;
    $('map-tab-details').disabled = false;
    let mapTab = 'sheet', editorLoaded = false;
    const viewports = new Map();
    function tab(name) {
      if (mapTab === 'annotations' && name !== 'annotations' && !atlasMapAnnotations.canNavigate()) return;
      const scroll = $('map-image-scroll');
      if (mapTab !== 'details')
        viewports.set(mapTab,{zoom:$('map-zoom').value,left:scroll.scrollLeft,top:scroll.scrollTop});
      endMapPan();
      mapTab = name;
      for (const view of ['sheet','details','annotations']) {
        const button = $('map-tab-'+view);
        button.classList.toggle('active',view === name);
        button.setAttribute('aria-pressed',String(view === name));
      }
      const editing = name === 'annotations';
      $('map-sheet-panel').hidden = name === 'details';
      $('map-details-panel').hidden = name !== 'details';
      $('map-sheet-panel').setAttribute('aria-labelledby', 'map-tab-'+name);
      $('map-annotation-tools').hidden = !editing;
      $('map-view-label').textContent = editing ? 'Annotation copy' : 'Complete sheet';
      $('map-sheet-caption').textContent = editing ? 'Annotation copy · source sheet unchanged' : 'Map sheet';
      atlasMapAnnotations.setActive(editing);
      if (editing && !editorLoaded) {
        editorLoaded = true;
        atlasMapAnnotations.load(state.selectedMap);
      }
      if (name !== 'details') {
        const previous = viewports.get(name);
        $('map-zoom').value = previous?.zoom || 'fit';
        fitMap();
        scroll.scrollTo(previous?.left || 0,previous?.top || 0);
      }
    }
    $('map-zoom').value = 'fit';
    for (const name of ['sheet','details','annotations']) $('map-tab-'+name).onclick = () => tab(name);
    tab('sheet');
    fields('map-details',[['Recording number',map.recording],['County',map.county],['Filename',map.filename],
      ['Image dimensions',map.width+' × '+map.height+' pixels'],['Original PDF pages',map.pages.join(', ')],
      ['Map review',map.warning || (map.review_choice ? 'Review choice' : 'No map review flag recorded')]]);
    fields('map-source-details',[['Map ID',id],['Document ID',data.document?.document_id],['Source image',map.filename]]);
    if (data.document) addLink($('map-document-list'),data.document.filename,'#doc='+data.document.id);
    savedLinks($('map-document-list'),data.links);
    parcelLinks($('map-document-list'), null, data);
    const format = map.has_pdf ? 'sheet-pdf' : 'sheet';
    mediaAction('map-download',format,id,true);
    mediaAction('map-full',format,id);
    $('map-download').textContent = map.has_pdf ? 'Download PDF' : 'Download PNG';
    $('map-full').textContent = map.has_pdf ? 'Open PDF' : 'Full-size PNG';
    mediaAction('map-png','sheet',id,true);
    $('map-png').hidden = !map.has_pdf || !state.selectedMap.available;
    $('map-full').hidden = $('map-download').hidden = !state.selectedMap.available;
    $('map-zoom').value = 'fit';
    $('map-sheet-stream').hidden = true;
    $('map-loading').hidden = false;
    $('map-loading').textContent = state.selectedMap.available ? 'Loading map sheet…' : 'Map sheet unavailable.';
    updateMapZoomControls();
    if (!state.selectedMap.available) return;
    const image = $('map-image');
    image.onload = () => {
      if (signal.aborted) return;
      image.hidden = false;
      $('map-loading').hidden = true;
      $('map-sheet-stream').hidden = false;
      fitMap();
      $('map-image-scroll').scrollTo(0,0);
    };
    image.onerror = () => { if (!signal.aborted) $('map-loading').textContent = 'The sheet could not be verified or loaded.'; };
    image.alt = map.filename;
    image.src = media('sheet',id);

  }
  return {stop,openDocument,openMap,syncBusy,mayLeave};
})();
