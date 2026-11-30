'use strict';
const parcelWorkDrafts = new Map();
const parcelWorkPositions = new Map();
let workNotice = '';
async function parcelWork(params, signal) {
  const queue = await request('parcel-work', {}, signal);
  if (signal.aborted) return;
  const kind = params.get('kind') || 'document';
  const county = params.get('county') || '';
  const query = params.get('q') || '';
  const rows = queue.filter(r => r.kind === kind && (!county || county === r.county) &&
    r.recording.includes(query)).sort((a,b) => a.recording.localeCompare(b.recording) || a.id.localeCompare(b.id));
  const record = rows.find(r => r.id === params.get('id')) || rows[0];
  function go(changes) {
    for (const [key,value] of Object.entries(changes)) params.set(key,value);
    location.hash = 'parcel-work&' + [...params].filter(([k]) => k !== 'parcel-work')
      .map(([k,v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  }
  const controls = node('div','parcel-toolbar');
  controls.append(choice('Records',[['document','Documents'],['map','Map sheets']],kind,v => go({kind:v,id:''})),
    choice('County',[['','All counties'],...counties],county,v => go({county:v,id:''})));
  const search = node('input'); search.value = query; search.type = 'search';
  search.autocomplete = 'off';
  const searchLabel = node('label','','Recording number'); searchLabel.append(search);
  const find = () => go({q:search.value.trim(),id:''});
  search.onkeydown = e => {if(e.key === 'Enter') find();};
  controls.append(searchLabel,button('Find',find));
  content.append(head('Link parcels',rows.length.toLocaleString() + ' queued'),controls);
  if (workNotice) { content.append(node('p','',workNotice)); workNotice = ''; }
  if (!record) { content.append(node('p','','No queued records match these filters.')); return; }
  const index = rows.indexOf(record);
  const previous = button('Previous',() => go({id:rows[index-1].id}));
  const next = button('Skip to next',() => go({id:rows[index+1].id}));
  previous.disabled = index === 0; next.disabled = index === rows.length-1;
  controls.append(previous,next);
  // Keep the exact sheet on return from the reader, including after queue membership changes.
  if (!params.get('id') || params.get('id') !== record.id) {
    params.set('id',record.id);
    history.replaceState(history.state,'','#'+params.toString().replace(/^parcel-work=/,'parcel-work'));
  }
  const detail = await request('parcel-work',{id:record.id},signal);
  if (signal.aborted) return;
  const e = detail.entry, map = kind === 'map';
  const doc = await request('document',{id:e.atlas_document},signal);
  if (signal.aborted) return;
  const layout = node('div','parcel-work-layout'), source = node('section'), form = node('form','parcel-work-form');
  form.autocomplete = 'off';
  layout.append(source,form); content.append(layout);
  const reader = map ? '#map='+e.id : '#doc='+e.atlas_document;
  source.append(node('h2','',e.county+' · '+e.recording),anchor(map?'Open full sheet':'Open document and OCR',reader,'button'));
  if (map) source.append(anchor('Open source document','#doc='+e.atlas_document,'button'));
  source.append(mediaLink('Open original PDF','original',e.atlas_document));
  const position=parcelWorkPositions.get(e.id) || {source:map?e.id:'document',page:0};
  const sheets=new Map(doc.maps.map(s=>[s.id,s]));
  const mapping=doc.mapping;
  const sources=[['document','Document · '+doc.document.filename],...doc.maps.map(s=>[s.id,'Sheet · '+s.filename])];
  const tools=node('div','parcel-toolbar'), display=node('div','parcel-work-scroll');
  display.tabIndex=0; display.setAttribute('aria-label','Scrollable evidence pages');
  display.title='Ctrl + scroll to zoom';
  let zoom=100;
  display.addEventListener('wheel',event=>{
    if (!event.ctrlKey || !event.deltaY) return;
    event.preventDefault();
    const next=Math.max(25,Math.min(400,zoom+(event.deltaY<0?25:-25)));
    if (next===zoom) return;
    const image=event.target.closest('figure')?.querySelector('img');
    const before=image?.getBoundingClientRect();
    zoom=next;
    display.style.setProperty('--evidence-width',zoom+'%');
    if (before?.width && before.height) {
      const after=image.getBoundingClientRect();
      display.scrollLeft+=after.left+(event.clientX-before.left)*after.width/before.width-event.clientX;
      display.scrollTop+=after.top+(event.clientY-before.top)*after.height/before.height-event.clientY;
    }
  },{passive:false});
  const selector=choice('View evidence',sources,position.source,v=>{position.source=v;draw();});
  selector.querySelector('select').name='work-source';
  const switchTarget=button('',()=>go({kind:position.source==='document'?'document':'map',id:position.source==='document'?doc.document.document_id:position.source,county:'',q:''}));
  tools.append(selector,switchTarget);source.append(tools,display);
  position.offsets ??= {};
  function pageLocator(p) {
    return p.source_pdf_pages?.length ? 'Original PDF page'+(p.source_pdf_pages.length===1?'':'s')+' '+p.source_pdf_pages.join(', ') : 'Viewing page '+p.page;
  }
  function currentLocator() {
    const top=display.getBoundingClientRect().top;
    const visible=[...display.children].find(f=>f.getBoundingClientRect().bottom>top+12);
    return visible?.dataset.locator || '';
  }
  function draw() {
    const sheet=sheets.get(position.source);
    parcelWorkPositions.set(e.id,position);
    const target=sheet?.id || doc.document.document_id;
    switchTarget.hidden=target===e.id || !queue.some(r=>r.id===target);
    switchTarget.textContent=sheet?'Link parcels to this sheet':'Link parcels to this document';
    display.replaceChildren();
    function addPage(caption,locator,url) {
      const figure=node('figure'), img=node('img','parcel-work-preview');
      figure.dataset.locator=locator;
      img.loading='lazy';img.alt=caption;
      img.onerror=()=>img.replaceWith(node('p','viewer-warning','Preview unavailable. Open the source above.'));
      figure.append(node('figcaption','',caption),img);display.append(figure);img.src=url;
    }
    if (sheet) addPage(sheet.filename+' · Source pages '+(sheet.pages || []).join(', '),'Map sheet '+sheet.id,media('sheet',sheet.id));
    else for (const p of mapping) addPage('Viewing page '+p.page+' · '+pageLocator(p),pageLocator(p),
      apiURL('document-page',{id:e.atlas_document,page:p.page,width:1200}));
    if (!display.childElementCount) display.append(node('p','','Viewing pages unavailable. Open the original PDF above.'));
    display.scrollTop=position.offsets[position.source] || 0;
    display.onscroll=()=>{position.offsets[position.source]=display.scrollTop;};
  }
  draw();
  form.append(node('h2','',map?'Link parcel to sheet':'Link parcel to document'),
    node('p','',map?sheets.get(e.id)?.filename || e.id:e.county+' · '+e.recording),node('p','',e.reasons.join(' · ')));
  if (detail.parcel_na) form.append(parcelEvidence(detail.parcel_na));
  if (detail.links.length || detail.state_parcels.length || detail.portions.length) {
    form.append(node('h3','','Existing links'),...[...detail.links,...detail.state_parcels,...detail.portions].map(parcelEvidence));
  }
  const blank=()=>({apn:'',role:'',page:''});
  const draft=parcelWorkDrafts.get(e.id) || {rows:[blank()],finished:false};
  parcelWorkDrafts.set(e.id,draft);
  const parcelFields=node('fieldset','parcel-link-fields');
  const mode=choice('Review outcome',[['link','Link parcels'],['na','N/A - no additional parcel applies']],
    draft.na?'na':'link',value=>{draft.na=value==='na';updateMode();});
  form.append(mode,parcelFields);
  let active=0;
  const roles=map?['mapped subject parcel','sheet assessor account','recorded parent of mapped easement','account cited for mapped common areas']:
    ['listed assessor account','portion per cover','Exhibit A PIN','easement area','owner / consent recorded against'];
  roles.push('Legal description portion','State parcel');
  const locators=[...new Set([...mapping.map(pageLocator),...doc.ocr.map(p=>'OCR page '+p.page),...doc.maps.map(s=>'Map sheet '+s.id)])];
  const grid=node('table','parcel-entry-grid'), header=grid.createTHead().insertRow(), body=grid.createTBody();
  for(const label of ['Parcel ID or legal portion','Parcel role','Evidence locator','']) header.append(node('th','',label));
  parcelFields.append(grid);
  function drawRows() {
    body.replaceChildren();
    draft.rows.forEach((row,i)=>{
      const tr=body.insertRow();
      tr.onfocusin=()=>{active=i;};
      for(const [key,title,opts,limit] of [['apn','Parcel ID or legal portion',null,40],['role','Parcel role',roles,120],['page','Evidence locator',locators,160]]) {
        const cell=tr.insertCell(), input=node('input');
        input.name=key;input.value=row[key];input.maxLength=limit;input.required=true;
        input.setAttribute('aria-label',title+' row '+(i+1));
        input.oninput=()=>{row[key]=input.value;};
        if(opts) {
          const select=node('select');select.required=true;select.setAttribute('aria-label',title+' options row '+(i+1));
          for(const [v,t] of [['','Select…'],...opts.map(v=>[v,v]),['other','Other…']]) select.add(new Option(t,v));
          select.value=opts.includes(row[key])?row[key]:row[key]?'other':'';
          input.hidden=select.value!=='other';input.required=!input.hidden;
          select.onchange=()=>{
            input.hidden=select.value!=='other';input.required=!input.hidden;
            input.value=input.hidden?select.value:'';input.oninput();if(!input.hidden)input.focus();
          };
          cell.append(select);
        }
        cell.append(input);
      }
      const remove=button('Remove',()=>{
        draft.rows.splice(i,1);if(!draft.rows.length)draft.rows.push(blank());
        active=Math.min(i,draft.rows.length-1);drawRows();body.rows[active].querySelector('input').focus();
      });
      remove.setAttribute('aria-label','Remove parcel row '+(i+1));tr.insertCell().append(remove);
    });
  }
  function focusParcel(i){active=i;body.rows[i].querySelector('input').focus();}
  drawRows();
  // Tab-separated data copied from Excel uses the same three columns as the grid.
  grid.onpaste=ev=>{
    const text=ev.clipboardData?.getData('text/plain') || '';
    if(ev.target.name!=='apn' || !/[\t\r\n]/.test(text))return;
    ev.preventDefault();
    const start=active, lines=text.trimEnd().split(/\r?\n/);
    for(const [offset,line] of lines.entries()){
      const row=draft.rows[start+offset] ||= blank();
      line.split('\t').slice(0,3).forEach((v,j)=>{row[['apn','role','page'][j]]=v.trim();});
    }
    drawRows();focusParcel(start);
  };
  const actions=node('div','parcel-toolbar');
  actions.append(button('Add row',()=>{draft.rows.push(blank());drawRows();focusParcel(draft.rows.length-1);}),
    button('Use displayed locator',()=>{
      const locator=currentLocator();if(locator){draft.rows[active].page=locator;drawRows();focusParcel(active);}
    }),button('Inspect parcel',()=>{
      if(['State parcel','Legal description portion'].includes(draft.rows[active].role)){status.textContent='Inspect parcel requires a county parcel number.';return;}
      const pin=draft.rows[active].apn.toUpperCase().replace(/[\s\-\u2010-\u2014]/g,'');
      if(/^(?:\d{8,16}|\d{6}TRCT)$/.test(pin))location.hash='parcels&'+new URLSearchParams({county:e.county,pin});
      else status.textContent='Enter a complete parcel ID in the selected row.';
    }));
  parcelFields.append(actions);
  if(e.candidates?.length){
    const candidates=node('section','parcel-candidates');candidates.append(node('h3','','Candidate parcel numbers'));
    for(const [number,hits] of Map.groupBy(e.candidates,c=>c.apn)){
      const raw=node('input');raw.readOnly=true;raw.value=number;raw.onclick=()=>raw.select();
      raw.setAttribute('aria-label','Candidate '+number);
      const evidence=node('details');evidence.append(node('summary','','OCR evidence'));
      for(const c of hits)evidence.append(node('p','','OCR page '+c.page+' · '+c.context));
      candidates.append(raw,button('Use in row',()=>{draft.rows[active].apn=number;drawRows();focusParcel(active);}),evidence);
    }
    parcelFields.append(candidates);
  }
  const finish=node('input');finish.type='checkbox';finish.checked=draft.finished;
  finish.onchange=()=>{draft.finished=finish.checked;};
  const finishLabel=node('label');finishLabel.append(finish,document.createTextNode(' All parcel questions for this record are resolved'));
  const noteLabel=node('label','','Review note (optional)');
  const note=node('textarea');note.name='note';note.rows=3;note.maxLength=3000;note.value=draft.note || '';
  note.oninput=()=>{draft.note=note.value;};
  noteLabel.append(note);form.append(noteLabel);
  const save=node('button','primary','Save parcel links');save.type='submit';
  const status=node('p');status.setAttribute('role','status');form.append(finishLabel,save,status);
  function updateMode(){
    parcelFields.disabled=parcelFields.hidden=Boolean(draft.na);
    finishLabel.hidden=Boolean(draft.na);
    save.textContent=draft.na?'Save N/A and finish review':'Save parcel links';
  }
  updateMode();
  form.onsubmit=async ev=>{
    ev.preventDefault();if(save.disabled)return;
    const batch=(draft.na?[blank()]:draft.rows).map((row,i)=>({...row,note:note.value,not_applicable:Boolean(draft.na),state_parcel:row.role==='State parcel',id:e.id,context:detail.context,run:detail.run,
      basis:draft.na?'Manual N/A review':'Manual parcel grid entry',finished:draft.na || finish.checked && i===draft.rows.length-1}));
    const lock=node('fieldset');lock.className='work-saving';while(form.firstChild)lock.append(form.firstChild);
    form.append(lock);lock.disabled=true;status.textContent='Saving…';
    try {
      const r=await fetch('api/parcel-link',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(batch)});
      if(!r.ok)throw Error((await r.json()).error);
      parcelWorkDrafts.delete(e.id);window.atlasParcels?.invalidate();
      if(signal.aborted)return;
      workNotice=draft.na?'Saved N/A on '+e.recording+'.':'Saved '+batch.length+' parcel link'+(batch.length===1?'':'s')+' on '+e.recording+'.';
      if((draft.na || finish.checked) && rows.length>1)go({id:rows[index+1]?.id || rows[index-1].id});else await navigate();
    }catch(error){lock.replaceWith(...lock.childNodes);status.textContent=error.message;}
  };
}
