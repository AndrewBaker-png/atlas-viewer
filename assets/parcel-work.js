'use strict';
const parcelWorkDrafts = new Map();
const parcelWorkPositions = new Map();
let workNotice = '';
// Keep the mask entirely in the current preview. Its coordinates are fractions
// of the displayed page so scrolling and zooming keep it over the same text.
function reviewMask(toolbar,display){
  let drawing=false, drag=null, box=null;
  const mask=node('div','review-mask');
  const toggle=button('Draw rectangle',()=>arm(!drawing));
  const clear=button('Clear rectangle',reset);
  const rotation=node('label','review-rotation','Rotation (°)');
  const angle=node('input');
  angle.type='number';angle.step='0.1';angle.min='-180';angle.max='180';
  angle.title='Use the arrow keys for 0.1° steps. Positive angles rotate clockwise.';
  rotation.append(angle);
  function rotate(){
    if(Number.isFinite(angle.valueAsNumber) && Math.abs(angle.valueAsNumber)<=180)
      mask.style.transform='rotate('+angle.valueAsNumber+'deg)';
  }
  angle.oninput=rotate;
  angle.onblur=()=>{
    angle.value=Math.max(-180,Math.min(180,angle.valueAsNumber || 0)).toFixed(1);
    rotate();
  };
  toggle.title='Drag on a page to cover it, then drag the rectangle to move it.';
  toolbar.append(toggle,clear,rotation);
  function arm(value){
    drawing=value;toggle.setAttribute('aria-pressed',String(value));
    display.classList.toggle('drawing-review-mask',value);
  }
  function reset(){
    drag=null;box=null;mask.remove();clear.hidden=rotation.hidden=true;arm(false);
    angle.value='0';rotate();
  }
  function point(event,page){
    const bounds=page.getBoundingClientRect();
    return [Math.max(0,Math.min(1,(event.clientX-bounds.left)/bounds.width)),
      Math.max(0,Math.min(1,(event.clientY-bounds.top)/bounds.height))];
  }
  function update(event){
    if(!drag || drag.id!==event.pointerId)return;
    const [x,y]=point(event,drag.page);
    const dx=x-drag.x, dy=y-drag.y;
    if(drag.original){
      box.x=Math.max(0,Math.min(1-box.w,drag.original.x+dx));
      box.y=Math.max(0,Math.min(1-box.h,drag.original.y+dy));
    }else box={x:Math.min(x,drag.x),y:Math.min(y,drag.y),w:Math.abs(dx),h:Math.abs(dy)};
    Object.assign(mask.style,{left:box.x*100+'%',top:box.y*100+'%',width:box.w*100+'%',height:box.h*100+'%'});
  }
  display.addEventListener('pointerdown',event=>{
    const page=event.target.closest('.review-page');
    if(!page || !page.querySelector('img') || drag || event.button!==0 || (!drawing && event.target!==mask))return;
    const [x,y]=point(event,page);
    drag={page,id:event.pointerId,x,y,original:drawing?null:{...box}};
    if(drawing){angle.value='0';rotate();}
    page.setPointerCapture(event.pointerId);page.append(mask);
    event.preventDefault();update(event);
  });
  display.addEventListener('pointermove',update);
  display.addEventListener('pointerup',event=>{
    if(drag?.id!==event.pointerId)return;
    update(event);drag=null;arm(false);
    if(!box.w || !box.h)reset();
    else clear.hidden=rotation.hidden=false;
  });
  display.addEventListener('pointercancel',event=>{if(drag?.id===event.pointerId)reset();});
  reset();return reset;
}
const parcelReviewLabels = {unreviewed:'Unreviewed', progress:'In progress', done:'Complete'};
async function parcelWork(params, signal) {
  const queue = await request('parcel-work', {}, signal);
  if (signal.aborted) return;
  const kind = params.get('kind') || 'document';
  const county = params.get('county') || '';
  const query = params.get('q') || '';
  const reviewStatus = params.get('status') || 'progress';
  const rows = queue.filter(r => r.kind === kind && (!county || county === r.county) &&
    (reviewStatus === 'all' || (reviewStatus === 'unreviewed' ? r.unreviewed : r.status === reviewStatus)) && r.recording.includes(query)).sort((a,b) => a.recording.localeCompare(b.recording) || a.id.localeCompare(b.id));
  const record = rows.find(r => r.id === params.get('id')) || rows[0];
  function go(changes) {
    for (const [key,value] of Object.entries(changes)) params.set(key,value);
    location.hash = 'parcel-work&' + [...params].filter(([k]) => k !== 'parcel-work')
      .map(([k,v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  }
  const controls = node('div','viewer-filters parcel-work-filters');
  controls.append(choice('Records',[['document','Documents'],['map','Map sheets']],kind,v => go({kind:v,id:''})),
    choice('Review status',[...Object.entries(parcelReviewLabels),['all','All statuses']],reviewStatus,v=>go({status:v,id:''})),
    choice('County',[['','All counties'],...counties],county,v => go({county:v,id:''})));
  const search = node('input'); search.value = query; search.type = 'search';
  search.autocomplete = 'off';
  const searchLabel = node('label','','Recording number'); searchLabel.append(search);
  const find = () => go({q:search.value.trim(),id:''});
  search.onkeydown = e => {if(e.key === 'Enter') find();};
  const searchGroup=node('div','parcel-work-search');
  searchGroup.append(searchLabel,button('Find',find));controls.append(searchGroup);
  const heading=head('Link parcels',record?'':'0 records');
  heading.classList.add('parcel-work-heading');
  content.append(heading,controls);
  if (workNotice) { content.append(node('p','',workNotice)); workNotice = ''; }
  if (!record) { content.append(node('p','','No records match these filters.')); return; }
  const index = rows.indexOf(record);
  const navigation=node('nav','parcel-work-navigation');
  navigation.setAttribute('aria-label','Parcel review records');
  function step(label,target){
    const control=button(label,()=>go({id:rows[target].id}));
    control.disabled=target===index || target<0 || target>=rows.length;
    return control;
  }
  const jump=node('form','parcel-work-jump'), number=node('input');
  number.type='number';number.required=true;number.min='1';number.max=String(rows.length);
  number.value=String(index+1);
  const label=node('label','','Record ');label.append(number);
  const submitJump=node('button','','Go');submitJump.type='submit';
  jump.append(label,node('span','viewer-caption','of '+rows.length.toLocaleString()),submitJump);
  jump.onsubmit=event=>{
    event.preventDefault();
    if(number.reportValidity())go({id:rows[number.valueAsNumber-1].id});
  };
  navigation.append(step('First',0),step('Previous',index-1),jump,step('Next',index+1),step('Last',rows.length-1));
  heading.append(navigation);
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
  source.append(node('h2','',e.county+' · '+e.recording));
  if(map){
    source.append(anchor('Open full sheet','#map='+e.id,'button'),
      anchor('Open source document','#doc='+e.atlas_document,'button'));
  }
  const position=parcelWorkPositions.get(e.id) || {source:map?e.id:'document',offsets:{}};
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
  const switchTarget=button('',()=>go({kind:position.source==='document'?'document':'map',id:position.source==='document'?doc.document.document_id:position.source,county:'',q:'',status:'all'}));
  tools.append(selector,switchTarget);source.append(tools,display);
  const resetMask=record.finished?null:reviewMask(tools,display);
  function pageLocator(p) {
    return p.source_pdf_pages?.length ? 'Original PDF page'+(p.source_pdf_pages.length===1?'':'s')+' '+p.source_pdf_pages.join(', ') : 'Viewing page '+p.page;
  }
  function draw() {
    resetMask?.();
    const sheet=sheets.get(position.source);
    parcelWorkPositions.set(e.id,position);
    const target=sheet?.id || doc.document.document_id;
    switchTarget.hidden=target===e.id || !queue.some(r=>r.id===target);
    switchTarget.textContent=sheet?'Link parcels to this sheet':'Link parcels to this document';
    display.replaceChildren();
    function addPage(caption,url) {
      const figure=node('figure'), img=node('img','parcel-work-preview');
      img.loading='lazy';img.alt=caption;
      img.onerror=()=>img.replaceWith(node('p','viewer-warning','Preview unavailable.'));
      const page=node('div','review-page');page.append(img);
      figure.append(node('figcaption','',caption),page);display.append(figure);img.src=url;
    }
    if (sheet) addPage(sheet.filename+' · Source pages '+(sheet.pages || []).join(', '),media('sheet',sheet.id));
    else for (const p of mapping) addPage('Viewing page '+p.page+' · '+pageLocator(p),
      apiURL('document-page',{id:e.atlas_document,page:p.page,width:1200}));
    if (!display.childElementCount) display.append(node('p','','No viewing pages are available for this document.'));
    display.scrollTop=position.offsets[position.source] || 0;
    display.onscroll=()=>{position.offsets[position.source]=display.scrollTop;};
  }
  draw();
  const savedLinks=[...detail.links,...detail.state_parcels,...detail.portions];
  const status=node('p');status.setAttribute('role','status');
  const grid=node('table','parcel-entry-grid'), header=grid.createTHead().insertRow(), body=grid.createTBody();
  for(const label of ['Parcel ID or legal portion','Parcel role','Evidence locator']) header.append(node('th','',label));
  if(!record.finished)header.append(node('th'));
  if(record.finished && savedLinks.length)form.append(node('h3','','Existing links'));
  if(record.finished && savedLinks.length)form.append(grid);
  const savedItems=new Map(), tableRows=new Map();
  for(const link of [...savedLinks,...(detail.parcel_na?[detail.parcel_na]:[])]){
    if(!link.not_applicable){
      const tr=node('tr'), evidence=parcelEvidence(link,false);
      evidence.querySelector('summary').textContent=link.apn;
      const parcelCell=tr.insertCell();
      parcelCell.append(evidence);
      const history=detail.history?.[link.key] || parcelHistory(link);
      if(history.predecessors.length || history.successors.length)parcelCell.append(historicalParcelLinks(history,e.county));
      tr.insertCell().textContent=parcelRoleLabel(link.role);
      tr.insertCell().textContent=link.page;
      if(record.finished){body.append(tr);continue;}
      savedItems.set(link,tr.insertCell());
      tableRows.set(link,tr);
      continue;
    }
    const item=node('div');
    const evidence=parcelEvidence(link);
    if(record.finished){
      evidence.open=true;
      evidence.querySelector('summary').textContent=savedLinks.length?'N/A · No additional parcel applies':'Parcel links · N/A';
    }
    item.append(evidence);form.append(item);
    savedItems.set(link,item);
  }
  if(record.finished){
    if(!savedLinks.length && !detail.parcel_na)form.append(node('p','','No parcel links recorded for this '+(map?'map sheet.':'document.')));
    form.append(button('Move to In progress',()=>{
      if(!window.confirm('Are you sure you want to move this '+(map?'map sheet':'document')+' ('+e.recording+') back to In progress?'))return;
      submit({id:e.id,context:detail.context,run:detail.run,status_finished:false},
        'Moved '+e.recording+' to In progress.',true);
    },'parcel-alert'),status);
    return;
  }
  const defaultRole="Assessor's Tax Parcel No", defaultPage='Original PDF page 1';
  const newParcel=(role=defaultRole,page=defaultPage)=>({apn:'',role,page,prefill:{role,page}});
  const draft=parcelWorkDrafts.get(e.id) || {rows:[],note:'',naNote:detail.parcel_na?.note || ''};
  parcelWorkDrafts.set(e.id,draft);
  const parcelFields=node('fieldset','parcel-link-fields');
  const mode=choice('Review outcome',[['link','Link parcels'],['na','N/A - no additional parcel applies']],
    draft.na?'na':'link',value=>{draft.na=value==='na';updateMode();});
  form.append(mode,parcelFields);
  let active=0;
  const roles=[defaultRole,"Assessor's Parcel/Portion"];
  if(map)roles.push('sheet assessor account');
  roles.push('portion per cover','APN','Listed in Legal Description');
  if(map)roles.push('mapped subject parcel','recorded parent of mapped easement','account cited for mapped common areas');
  else roles.push('owner / consent recorded against');
  roles.push('Agency parcel number','State parcel','Exhibit PIN');
  const exhibitLetter=role=>/^Exhibit ([A-Z]) PIN$/.exec(role)?.[1] || '';
  function addParcelWithRole(role,page,index){
    draft.rows.splice(index,0,newParcel(role,page));
    drawRows();focusParcel(index);
  }
  const locators=[...new Set([defaultPage,...mapping.map(pageLocator),...doc.ocr.map(p=>'OCR page '+p.page),...doc.maps.map(s=>'Map sheet '+s.id)])];
  const linkScroll=node('div','parcel-links-scroll');
  linkScroll.tabIndex=0;linkScroll.setAttribute('role','region');
  linkScroll.setAttribute('aria-label','Parcel links table');
  if(savedLinks.length)parcelFields.append(node('h3','','Existing links'));
  linkScroll.append(grid);parcelFields.append(linkScroll);
  const formerOptions=node('datalist');formerOptions.id='former-parcel-options';
  for(const apn of new Set([...detail.links,...(e.candidates || [])].map(link=>link.apn))){
    formerOptions.append(new Option(apn,apn));
  }
  parcelFields.append(formerOptions);
  const inputs=[];
  function clearDuplicateFlags(){
    const flags=form.querySelectorAll('.duplicate-parcel-label');
    if(!flags.length)return;
    for(const flag of flags)flag.remove();
    for(const input of inputs)input.removeAttribute('aria-invalid');
    status.textContent='';
  }
  function drawRows() {
    clearDuplicateFlags();
    body.replaceChildren();
    inputs.length=0;
    for(const tr of tableRows.values())body.append(tr);
    draft.rows.forEach((row,i)=>{
      const tr=body.insertRow();
      if(row.original){
        const saved=[...tableRows].find(([link])=>link.key===row.original[0] &&
          (detail.manual_tokens?.[link.key] || detail.source_tokens?.[detail.links.indexOf(link)])===row.original[1]);
        if(saved)saved[1].replaceWith(tr);
      }
      tr.onfocusin=()=>{active=i;};
      for(const [key,title,opts,limit] of [['apn','Parcel ID or legal portion',null,40],['role','Parcel role',roles,120],['page','Evidence locator',locators,160]]) {
        const cell=tr.insertCell(), input=node('input');
        if(key==='apn')inputs[i]=input;
        input.name=key;input.value=row[key];input.maxLength=limit;input.required=true;
        input.setAttribute('aria-label',title+' row '+(i+1));
        input.oninput=()=>{row[key]=input.value;};
        if(opts) {
          const select=node('select');select.required=true;select.setAttribute('aria-label',title+' options row '+(i+1));
          select.add(new Option('Select…',''));
          for(const value of opts)select.add(new Option(value,value));
          select.add(new Option('Other…','other'));
          const letter=key==='role' && exhibitLetter(row.role);
          select.value=letter?'Exhibit PIN':opts.includes(row[key])?row[key]:row[key]?'other':'';
          const isExhibit=key==='role' && select.value==='Exhibit PIN';
          const isAPN=key==='role' && select.value==='APN';
          input.hidden=select.value!=='other';input.required=!input.hidden;
          select.onchange=()=>{
            input.hidden=select.value!=='other';input.required=!input.hidden;
            input.value=input.hidden?select.value:'';input.oninput();if(!input.hidden)input.focus();
            if(key==='role' && (isExhibit || isAPN || select.value==='Exhibit PIN' || select.value==='APN')){
              drawRows();
              const roleCell=inputs[i].closest('tr').cells[1];
              (roleCell.querySelector('[name="exhibit"]') || roleCell.querySelector(select.value==='other'?'input':'select')).focus();
            }
          };
          cell.append(select);
          if(isAPN)cell.append(button('Add another APN',()=>addParcelWithRole(row.role,row.page,i+1)));
          if(isExhibit){
            const label=node('label','','Exhibit letter'), letters=node('select');
            letters.name='exhibit';letters.required=true;letters.add(new Option('Select…',''));
            for(const value of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')letters.add(new Option(value,value));
            letters.value=letter || '';
            const add=button('Add parcel to this exhibit',()=>addParcelWithRole(row.role,row.page,i+1));
            add.disabled=!letter;
            letters.onchange=()=>{
              row.role=letters.value?'Exhibit '+letters.value+' PIN':'Exhibit PIN';
              add.disabled=!letters.value;
            };
            label.append(letters);cell.append(label,add);
          }
        }
        cell.append(input);
      }
      const history=node('details');
      history.append(node('summary','','Historical links'));
      for(const [key,caption] of [['predecessors','Earlier parcels'],['successors','Later parcels']]){
        const label=node('label','',caption+' (comma-separated)'), field=node('input');
        field.name=key;field.value=row[key] || '';field.setAttribute('list',formerOptions.id);
        field.oninput=()=>{row[key]=field.value;};
        label.append(field);history.append(label);
        if(field.value)history.open=true;
      }
      tr.cells[0].append(history);
      if(row.original){
        const label=node('label','','Link note'), field=node('textarea');
        field.value=row.note || '';field.maxLength=3000;field.oninput=()=>{row.note=field.value;};
        label.append(field);tr.cells[2].append(label);
      }
      const remove=button(row.original?'Cancel edit':'Remove',()=>{
        draft.rows.splice(i,1);
        active=Math.max(0,Math.min(i,draft.rows.length-1));drawRows();inputs[active]?.focus();
      });
      remove.setAttribute('aria-label','Remove parcel row '+(i+1));tr.insertCell().append(remove);
    });
    syncActions();
  }
  function focusParcel(i){active=i;inputs[i]?.focus();}
  parcelFields.append(button('Add parcel link',()=>{
    draft.rows.push(newParcel());drawRows();focusParcel(draft.rows.length-1);
  }));
  // Tab-separated data copied from Excel uses the same three columns as the grid.
  grid.onpaste=ev=>{
    const text=ev.clipboardData?.getData('text/plain') || '';
    if(ev.target.name!=='apn' || !/[\t\r\n]/.test(text))return;
    ev.preventDefault();
    const start=active, lines=text.trimEnd().split(/\r?\n/);
    for(const [offset,line] of lines.entries()){
      const row=draft.rows[start+offset] ||= newParcel();
      line.split('\t').slice(0,3).forEach((v,j)=>{row[['apn','role','page'][j]]=v.trim();});
    }
    drawRows();focusParcel(start);
  };
  if(e.candidates?.length){
    const originalPages=new Map(mapping.filter(p=>p.source_pdf_pages?.length)
      .map(p=>[String(p.page),pageLocator(p)]));
    const candidates=node('section','parcel-candidates');
    const feedback=node('span','parcel-copy-status');feedback.setAttribute('role','status');
    const title=node('h3','','Candidate parcel numbers');title.append(feedback);candidates.append(title);
    for(const [number,hits] of Map.groupBy(e.candidates,c=>c.apn)){
      const item=node('div','parcel-candidate');
      const copy=button(number,async()=>{
        try{
          await navigator.clipboard.writeText(number);
          feedback.textContent='Copied '+number;
        }catch{
          const range=document.createRange();range.selectNodeContents(copy);
          const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
          feedback.textContent='Press Ctrl+C to copy '+number;
        }
      });
      copy.title='Copy '+number;copy.setAttribute('aria-label',copy.title);
      const evidence=node('details');evidence.append(node('summary','','OCR evidence'));
      const mapped=hits.map(hit=>originalPages.get(String(hit.page)));
      const locator=mapped.find(Boolean) || 'OCR page '+hits[0].page;
      hits.forEach((hit,i)=>{
        const caption=[mapped[i],'OCR page '+hit.page,hit.context].filter(Boolean).join(' · ');
        evidence.append(node('p','',caption));
      });
      const use=button('Use',()=>{
        const available=row=>row && !row.original && !row.apn.trim();
        let index=available(draft.rows[active])?active:draft.rows.findIndex(available);
        if(index<0){index=draft.rows.length;draft.rows.push(newParcel());}
        draft.rows[index].apn=number;
        draft.rows[index].page=locator;
        drawRows();focusParcel(index);
      });
      use.title='Use '+number+' in row';use.setAttribute('aria-label',use.title);
      item.append(copy,use,evidence);candidates.append(item);
    }
    parcelFields.prepend(candidates);
  }
  const noteLabel=node('label'), noteCaption=node('span'), note=node('textarea');
  note.name='note';note.rows=3;note.maxLength=3000;
  note.oninput=()=>{draft[draft.na?'naNote':'note']=note.value;};
  noteLabel.append(noteCaption,note);form.append(noteLabel);
  const save=node('button','primary','Save parcel links');save.type='submit';
  const statusActions=node('div','viewer-actions');
  form.append(save,statusActions,status);
  const changeStatus=button('',()=>applyStatus(true));
  const startReview=button('Mark In progress',()=>applyStatus(false));
  const completeSaved=button('Mark Complete with saved links',()=>{
    if(window.confirm('Mark '+e.recording+' Complete using its saved parcel links? Unsaved parcel edits will be discarded.'))saveStatus(true);
  });
  statusActions.append(startReview,changeStatus,completeSaved);
  function hasRowInput(r){
    return r.original || r.apn || r.predecessors || r.successors ||
      r.role!==(r.prefill?.role || '') || r.page!==(r.prefill?.page || '');
  }
  function hasLinkDraft(){
    return Boolean(draft.note || draft.rows.some(hasRowInput));
  }
  function syncActions(){
    const editing=hasLinkDraft();
    save.disabled=!draft.na && !draft.rows.length;
    startReview.hidden=draft.na || editing || record.status!=='unreviewed';
    changeStatus.hidden=Boolean(draft.na);
    completeSaved.hidden=draft.na || !editing || !savedLinks.length || record.status!=='progress';
    changeStatus.textContent=editing?'Save links and mark Complete':'Mark Complete';
    mode.querySelector('option[value="na"]').disabled=editing;
    mode.querySelector('option[value="link"]').disabled=Boolean(draft.na && draft.naNote!==(detail.parcel_na?.note || ''));
    if(editNA)editNA.disabled=editing;
  }
  function applyStatus(finished){
    if(hasLinkDraft()){
      if(draft.rows.some(r=>!hasRowInput(r))){
        draft.rows=draft.rows.filter(hasRowInput);active=0;drawRows();
      }
      if(!draft.rows.length){
        status.textContent='The note applies to new parcel links. Add a parcel row or clear the note to finish.';
        return;
      }
      if(form.reportValidity())saveRows(finished);
    }else saveStatus(finished);
  }
  function saveStatus(finished){
    return submit({id:e.id,context:detail.context,run:detail.run,status_finished:finished},
      (finished?'Marked Complete: ':'Marked In progress: ')+e.recording+'.',true);
  }
  let editNA;
  form.insertBefore(node('p','','Review status · '+parcelReviewLabels[record.status]),mode);
  for(const [link,item] of savedItems) {
    const token=detail.manual_tokens?.[link.key] || detail.source_tokens?.[detail.links.indexOf(link)];
    if(!token)continue;
    const edit=button('Edit '+(link.not_applicable?'N/A review':link.apn),()=>{
      if(!link.not_applicable && draft.na && draft.naNote!==(detail.parcel_na?.note || '')){
        status.textContent='Save the N/A note before editing a parcel link.';return;
      }
      const existing=draft.rows.findIndex(row=>row.original?.[1]===token);
      if(existing>=0){focusParcel(existing);return;}
      const history=parcelHistory(link);
      const row={apn:link.apn,role:parcelRoleLabel(link.role),page:link.page,predecessors:history.predecessors.join(', '),successors:history.successors.join(', '),original:[link.key,token],note:link.note || ''};
      if(link.not_applicable){
        draft.na=true;mode.querySelector('select').value='na';
      }else{
        draft.na=false;mode.querySelector('select').value='link';
        const empty=draft.rows.findIndex(r=>!hasRowInput(r));
        if(empty<0)draft.rows.push(row);else draft.rows[empty]=row;
      }

      drawRows();updateMode();
      if(link.not_applicable)note.focus();else focusParcel(draft.rows.indexOf(row));
    });
    if(tableRows.has(link)){
      edit.textContent='Edit';edit.setAttribute('aria-label','Edit '+link.apn);
    }
    if(link.not_applicable)editNA=edit;
    item.append(edit);
    if(link.role==='APN' || exhibitLetter(link.role)){
      const caption=link.role==='APN'?'Add another APN':'Add parcel to this exhibit';
      item.append(button(caption,()=>addParcelWithRole(link.role,link.page,draft.rows.length)));
    }
    if(!link.not_applicable){
      const remove=button('Delete',()=>{
        if(draft.rows.some(row=>row.original?.[1]===token)){
          status.textContent='Cancel the edit to this parcel before deleting it.';return;
        }
        if(window.confirm('Are you sure you want to delete parcel link '+link.apn+' from '+e.recording+'?')){
          submit({id:e.id,context:detail.context,run:detail.run,delete_link:[link.key,token]},
            'Deleted parcel link '+link.apn+' from '+e.recording+'.',false,false);
        }
      },'parcel-alert');
      remove.setAttribute('aria-label','Delete '+link.apn);item.append(remove);
    }
  }
  function updateMode(){
    parcelFields.disabled=parcelFields.hidden=Boolean(draft.na);
    noteCaption.textContent=draft.na?'N/A note (optional)':'Note for new links (optional)';
    note.value=(draft.na?draft.naNote:draft.note) || '';
    syncActions();
    save.textContent=draft.na?'Save N/A and mark Complete':'Save parcel links';
  }
  drawRows();updateMode();
  form.addEventListener('input',syncActions);
  form.addEventListener('input',event=>{
    if(event.target.name==='apn' || event.target.name==='role')clearDuplicateFlags();
  });
  form.addEventListener('change',syncActions);
  form.onsubmit=async ev=>{
    ev.preventDefault();if(save.disabled)return;
    await saveRows(false);
  };
  async function saveRows(finished){
    const naKey=detail.parcel_na?.key;
    const naOriginal=naKey && detail.manual_tokens?.[naKey] ? [naKey,detail.manual_tokens[naKey]] : undefined;
    const numbers=text=>(text || '').split(',').map(s=>s.trim()).filter(Boolean);
    const batch=(draft.na?[{apn:'',role:'',page:'',original:naOriginal}]:draft.rows).map(({predecessors,successors,prefill,...row},i)=>({...row,historical_links:{predecessors:numbers(predecessors),successors:numbers(successors)},note:row.note ?? note.value,not_applicable:Boolean(draft.na),state_parcel:row.role==='State parcel',id:e.id,context:detail.context,run:detail.run,
      basis:draft.na?'Manual N/A review':'Manual parcel grid entry',finished:draft.na || finished && i===draft.rows.length-1}));
    const message=finished && !draft.na?'Saved parcel links and marked '+e.recording+' Complete.':
      (draft.na?'Saved N/A on ':'Saved parcel links on ')+e.recording+'.';
    await submit(batch,message,true);
  };
  async function submit(payload,message,clearDraft,advance=true){
    const lock=node('fieldset');lock.className='work-saving';while(form.firstChild)lock.append(form.firstChild);
    form.append(lock);lock.disabled=true;status.textContent='Saving…';
    try {
      const r=await fetch('api/parcel-link',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      if(!r.ok){
        const failure=await r.json();
        if(failure.duplicate_rows?.length){
          lock.replaceWith(...lock.childNodes);
          clearDuplicateFlags();
          for(const number of failure.duplicate_rows){
            const input=inputs[number-1];
            input.setAttribute('aria-invalid','true');
            input.before(node('strong','duplicate-parcel-label','Row '+number+' · Duplicate parcel'));
          }
          status.textContent=failure.error;
          focusParcel(failure.duplicate_rows[0]-1);
          return;
        }
        throw Error(failure.error);
      }
      if(clearDraft)parcelWorkDrafts.delete(e.id);

      window.atlasParcels?.invalidate();
      if(signal.aborted)return;
      workNotice=message;
      if(record.finished)go({id:e.id,status:'progress'});
      else if(advance && rows.length>1) go({id:rows[(index+1)%rows.length].id});
      else await navigate();
    }catch(error){lock.replaceWith(...lock.childNodes);status.textContent=error.message;}
  }
}
