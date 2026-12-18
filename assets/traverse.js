'use strict';

const worksheetDrafts = new Map();
const worksheetStates = ['In progress', 'On hold', 'Completed', 'Processed in GIS', 'Verified'];
const worksheetURL = (id, page) => '#traverse=' + id + '&page=' + page;
const queueFilter = { search: '', status: '', offset: 0 };

function updateDrafts() {
  const count = worksheetDrafts.size;
  $('nav-traverse').querySelector('span').textContent = 'Traverse review' + (count ? ' (' + count + ')' : '');
  window.ipc?.postMessage(count ? 'worksheet-busy' : 'worksheet-clean');
}
window.addEventListener('beforeunload', event => {
  if (worksheetDrafts.size) {
    event.preventDefault();
    event.returnValue = true;
  }
});

function showWorksheetDrafts() {
  if ($('worksheet-dialog')) return;
  const dialog = node('dialog', 'tr-dialog');
  dialog.id = 'worksheet-dialog';
  dialog.append(node('h2', '', 'Unsaved worksheets'),
    node('p', '', 'Open each draft to save or discard it before closing Atlas.'));
  for (const [url, draft] of worksheetDrafts) {
    const link = anchor(draft.filename + ' · Page ' + draft.page, url);
    link.onclick = () => dialog.close();
    dialog.append(link);
  }
  dialog.append(button('Keep working', () => dialog.close()));
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

async function traverseView(params, signal) {
  const id = params.get('traverse');
  if (id) return openWorksheet(id, Number(params.get('page') || 1), signal);
  const rows = await request('worksheets', {}, signal);
  if (signal.aborted) return;
  const header = head('Traverse review', 'Saved pages and the next new page in each document');
  const filters = node('div', 'viewer-filters');
  const search = node('input');
  search.type = 'search';
  search.placeholder = 'Recording, county or filename';
  search.setAttribute('aria-label', 'Find a worksheet');
  search.value = queueFilter.search;
  const list = node('div', 'tr-queue');
  function draw() {
    const query = queueFilter.search.trim().toLowerCase();
    const matches = rows.filter(r => (!queueFilter.status || r.status === queueFilter.status) &&
      [r.recording, r.county, r.filename].some(s => s.toLowerCase().includes(query)));
    const limit = 20;
    const start = queueFilter.offset >= matches.length ? 0 : queueFilter.offset;
    queueFilter.offset = start;
    const move = step => { queueFilter.offset += step; draw(); };
    const previous = button('Previous', () => move(-limit)), next = button('Next', () => move(limit));
    previous.disabled = start === 0;
    next.disabled = start + limit >= matches.length;
    const pager = node('div', 'tr-row');
    pager.append(node('span', 'viewer-caption', matches.length ?
      (start + 1) + '–' + Math.min(start + limit, matches.length) + ' of ' + matches.length : 'No matching pages'),
      previous, next);
    list.replaceChildren(pager);
    for (const row of matches.slice(start, start + limit)) {
      const url = worksheetURL(row.id, row.page);
      const link = anchor('', url, 'tr-item');
      link.append(node('strong', '', row.filename), node('span', '', row.county + ' · ' + row.recording),
        node('span', '', 'Page ' + row.page + ' of ' + row.pages),
        node('span', 'tr-tag', worksheetDrafts.has(url) ? 'Unsaved draft' : row.status));
      list.append(link);
    }
  }
  search.oninput = () => { queueFilter.search = search.value; queueFilter.offset = 0; draw(); };
  filters.append(search, choice('Status', [['', 'All pages'], 'New', ...worksheetStates.map(s =>
    s === 'Completed' ? [s, 'Completed · ready for GIS'] : s)], queueFilter.status, value => {
    queueFilter.status = value;
    queueFilter.offset = 0;
    draw();
  }));
  if (worksheetDrafts.size) filters.append(button('Unsaved drafts', showWorksheetDrafts));
  content.append(header, filters, list);
  draw();
}

async function openWorksheet(id, page, signal) {
  const key = worksheetURL(id, page);
  const row = await request('worksheet', { id, page }, signal);
  if (!row.revision && row.sources?.length === 1) {
    try {
      const ocr = await request('text', { id, page: row.sources[0] }, signal);
      row.text = ocr.blocks.map(b => b.text).join('\n');
    } catch (e) {
      if (!signal.aborted) showError('No saved OCR for this page. Transcribe from the PDF.');
    }
  }
  if (signal.aborted) return;
  const draft = worksheetDrafts.get(key) || { ...row };
  const header = head('Traverse review');
  header.append(anchor('All worksheets', '#traverse'));
  const panel = node('div', 'tr-layout');
  const source = node('div', 'tr-source'), bar = node('div', 'tr-row');
  const image = node('img');
  image.alt = row.filename + ' · Page ' + page;
  image.onerror = () => showError('Cannot preview the PDF. Check the original before completing this worksheet.');
  image.src = apiURL('document-page', { id, page, width: 1200 });
  const preview = node('div', 'tr-preview');
  preview.append(image);
  bar.append(anchor(row.filename, '#doc=' + id + '&page=' + page));
  if (page > 1) bar.append(anchor('Previous', worksheetURL(id, page - 1)));
  bar.append(node('span', 'viewer-caption', 'Page ' + page + ' of ' + row.pages));
  if (page < row.pages) bar.append(anchor('Next', worksheetURL(id, page + 1)));
  const zoom = button('Zoom in', () => {
    zoom.textContent = image.classList.toggle('enlarged') ? 'Fit page' : 'Zoom in';
  });
  bar.append(zoom);
  source.append(bar, preview);

  const editor = node('div', 'tr-editor');
  editor.append(node('div', 'tr-kicker', row.county + '  /  Recording ' + row.recording),
    node('h2', '', 'Page worksheet'));
  function field(label, name) {
    const group = node('label', 'tr-field', label);
    const input = node('textarea');
    input.id = 'tr-' + name;
    input.spellcheck = false;
    input.value = draft[name];
    input.oninput = () => change(name, input.value);
    group.append(input);
    editor.append(group);
    return input;
  }
  const text = field('Source transcription', 'text');
  const calls = field('Traverse calls', 'calls');
  calls.placeholder = 'Enter one direction and distance per line';
  const state = choice('Review status', worksheetStates, draft.status, value => change('status', value));
  state.className = 'tr-field';
  const help = node('p', 'viewer-caption', 'Completed means the text is clean. Mark Processed in GIS after creating geometry. Use Verified after a separate accuracy check.');
  const footer = node('div', 'tr-row'), note = node('span', 'viewer-caption');
  note.setAttribute('role', 'status');
  const discard = button('Discard', () => {
    if (!confirm('Discard your draft and reload the saved page?')) return;
    worksheetDrafts.delete(key);
    updateDrafts();
    navigate();
  });
  const save = button('Save worksheet', action(async () => {
    draft.saving = true;
    render();
    try {
      const { id, binding, page, revision, text, calls, status } = draft;
      const response = await fetch('api/worksheet-save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, page, binding, revision, text, calls, status }),
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.error || 'Save failed. Your draft is still available.');
      draft.revision = result.revision;
      worksheetDrafts.delete(key);
      updateDrafts();
      showError('');
    } finally {
      draft.saving = false;
      render();
      if (signal.aborted && location.hash === key) navigate();
    }
  }), 'tr-save');
  function change(name, value) {
    draft[name] = value;
    worksheetDrafts.set(key, draft);
    updateDrafts();
    render();
  }
  function render() {
    const dirty = worksheetDrafts.has(key);
    const conflict = dirty && (row.binding !== draft.binding || row.revision !== draft.revision);
    note.textContent = draft.saving ? 'Saving…' : conflict ? 'Source changed · copy your edits before discarding' :
      dirty ? 'Unsaved draft' : draft.revision ? 'Saved · revision ' + draft.revision : 'New worksheet';
    text.disabled = calls.disabled = state.querySelector('select').disabled = !!draft.saving;
    discard.hidden = !dirty;
    discard.disabled = !!draft.saving;
    save.disabled = conflict || !!draft.saving;
  }
  footer.append(note, discard, save);
  editor.append(state, help, footer);
  panel.append(source, editor);
  content.append(header, panel);
  render();
}
