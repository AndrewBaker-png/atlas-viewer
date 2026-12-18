'use strict';
const $ = (id) => document.getElementById(id);
const content = $('content');
const digits = new Intl.NumberFormat();
let counties = [];
const filters = new Map();
let summary,
  controller,
  sequence = 0,
  route = '';

function node(tag, cls = '', text = '') {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (text !== '') item.textContent = text;
  return item;
}
function parcelHistory(row) {
  return row.historical_links || {predecessors:row.former_apn?[row.former_apn]:[],successors:[]};
}
function historicalParcelLinks(history,county) {
  const section=node('details','parcel-evidence');
  section.append(node('summary','','Historical links'));
  const list=node('dl');
  for(const [key,label] of [['predecessors','Earlier parcels'],['successors','Later parcels']]){
    const numbers=history[key] || [];
    if(!numbers.length)continue;
    list.append(node('dt','',label));
    const values=node('dd');
    numbers.forEach((number,i)=>{
      if(i)values.append(', ');
      values.append(anchor(number,'#parcels&'+new URLSearchParams({county,pin:number.replace(/[\s\-\u2010-\u2014]/g,'').toUpperCase()})));
    });
    list.append(values);
  }
  section.append(list);
  return section;
}
function parcelRoleLabel(role) {
  switch(role){
    case 'listed assessor account': return "Assessor's Tax Parcel No";
    case "Portion of assessor's tax parcel": return "Assessor's Parcel/Portion";
    case 'Legal description portion': return 'Listed in Legal Description';
    default: return role;
  }
}
function parcelEvidence(row, showHistory=true) {
  const details = node('details', 'parcel-evidence');
  details.append(node('summary', '', row.not_applicable ? 'Parcel review: N/A' : row.apn + ' · ' + parcelRoleLabel(row.role) + ' · ' + row.page));
  const list = node('dl');
  for (const [field, label] of [
    ['note','Note'], ['basis','Basis'], ['page','Page locator'], ['map_quote','Sheet evidence'],
    ['document_page','Document locator'], ['document_quote','Document evidence'],
    ['document_apn','Document APN'], ['lot','Lot'], ['project_parcel','Project parcel'],
    ['plat_recording','Plat recording'], ['plat_sheet','Plat sheet'], ['recording','Recording'],
    ['id','Atlas record ID'], ['atlas_document','Atlas document number'], ['source','Source file'],
  ]) {
    if (row[field] != null && row[field] !== '') list.append(node('dt','',label), node('dd','',String(row[field])));
  }
  details.append(list);
  if(showHistory!==false && (row.historical_links || row.former_apn))details.append(historicalParcelLinks(parcelHistory(row),row.county));
  return details;
}
function anchor(text, href, cls = '') {
  const a = node('a', cls, text);
  a.href = href;
  return a;
}
function button(text, action, cls = '') {
  const b = node('button', cls, text);
  b.type = 'button';
  b.onclick = action;
  return b;
}
function choice(label, entries, value, change) {
  const field = node('label', '', label);
  const select = node('select');
  for (const entry of entries) {
    const [key, text] = Array.isArray(entry) ? entry : [entry, entry];
    select.add(new Option(text, key, key === value, key === value));
  }
  select.onchange = () => change(select.value);
  field.append(select);
  return field;
}
function apiURL(operation, params = {}) {
  if (operation === 'document-page') return 'preview/pdf?' + new URLSearchParams(params);
  if (operation === 'map-image')
    return 'preview/sheet?' + new URLSearchParams({ ...params, width: 180 });
  return 'api/' + operation + '?' + new URLSearchParams(params);
}
async function request(op, params = {}, signal) {
  const r = await fetch(apiURL(op, params), { signal });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || 'Could not load Atlas data.');
  return data;
}
function showError(msg) {
  $('error').hidden = !msg;
  $('error').textContent = msg;
}
function action(fn) {
  return async () => {
    try {
      await fn();
    } catch (e) {
      if (e.name !== 'AbortError') showError(e.message);
    }
  };
}
function head(title, info = '') {
  const row = node('div', 'viewer-heading');
  row.append(node('h1', '', title));
  if (info) row.append(node('span', 'viewer-caption', info));
  return row;
}
function listRows(items, render, empty) {
  if (!items.length) return node('p', 'viewer-empty', empty);
  const ul = node('ul', 'viewer-results');
  for (const item of items) {
    const li = node('li');
    render(li, item);
    ul.append(li);
  }
  return ul;
}
function flag(reason) {
  return node('p', 'viewer-warning', reason);
}
function media(kind, id, download = false) {
  return 'media/' + kind + '/' + encodeURIComponent(id) + (download ? '?download=1' : '');
}
function mediaLink(label, kind, id, download = false) {
  const link = anchor(label, media(kind, id, download), 'button');
  if (download) link.download = '';
  else {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  return link;
}
function links(items) {
  const box = node('div');
  if (items?.length) {
    const rows = listRows(items, (li, i) => {
      const kind = { document: 'doc', map: 'map', wiki: 'wiki' }[i.kind];
      li.append(anchor(i.label, '#' + kind + '=' + encodeURIComponent(i.id)));
    });
    box.append(node('h2', '', 'Connections'), rows);
  }
  return box;
}
function formFor(key, placeholder, onSearch) {
  if (!filters.has(key)) filters.set(key, { q: '', county: '', offset: 0 });
  const f = filters.get(key);
  const bar = node('form', 'viewer-filters');
  const label = node('label', '', 'Search');
  const input = node('input');
  input.type = 'search';
  input.placeholder = placeholder;
  input.value = f.q;
  label.append(input);
  bar.append(label);
  const submit = button('Search', null, 'primary');
  submit.type = 'submit';
  const apply = (name, value) => {
    f[name] = value;
    f.q = input.value.trim();
    f.offset = 0;
    delete f.cursor;
    onSearch();
  };
  bar.onsubmit = (e) => {
    e.preventDefault();
    apply('q', input.value.trim());
  };
  return { bar, f, apply, submit };
}
function pager(data, f, refresh) {
  const row = node('div', 'viewer-pager');
  const prev = button('Previous', () => {
    f.offset = Math.max(0, data.offset - data.limit);
    refresh();
  });
  const next = button('Next', () => {
    f.offset = data.offset + data.limit;
    refresh();
  });
  prev.disabled = data.offset === 0;
  next.disabled = data.offset + data.limit >= data.total;
  row.append(
    prev,
    node(
      'span',
      '',
      data.total
        ? digits.format(data.offset + 1) +
            '–' +
            digits.format(Math.min(data.offset + data.limit, data.total)) +
            ' of ' +
            digits.format(data.total)
        : '0 results',
    ),
    next,
  );
  return row;
}
function symbol(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg'), use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}
function docTable(rows) {
  const list = node('div', 'document-table'), heading = node('div', 'table-heading');
  for (const label of ['Document', 'County', 'Pages', '']) heading.append(node('span', '', label));
  list.append(heading);
  for (const d of rows) {
    const row = node('article', 'document-row'), description = node('div', 'document-description');
    const mark = node('span', 'document-mark'), name = node('div', 'document-name');
    mark.append(symbol('doc'));
    name.append(node('div', 'document-title', (d.recording || d.document_id) + ' · ' + d.label),
      node('div', 'filename', d.filename), node('small', 'viewer-caption', digits.format(d.ocr_pages) + ' OCR pages'));
    if (d.review_required) name.append(node('span', 'flag-badge', 'PDF needs review'));
    if (!d.available) name.append(node('span', 'flag-badge', 'Viewing PDF unavailable'));
    description.append(mark, name);
    const open = anchor('Open', '#doc=' + d.id, 'button open-document');
    open.setAttribute('aria-label', 'Open ' + d.filename);
    open.append(symbol('right'));
    row.append(description, node('div', 'document-county', d.county),
      node('div', 'document-pages', digits.format(d.page_count)), open);
    list.append(row);
  }
  return list;
}
function mapGrid(sheets) {
  const grid = node('div', 'map-grid');
  for (const s of sheets) {
    const card = node('article', 'map-card'), preview = node('div', 'map-thumbnail');
    const img = node('img');
    img.loading = 'lazy';
    img.alt = '';
    img.onerror = () => preview.replaceChildren(node('span', 'map-thumbnail-message', 'Preview unavailable'));
    img.src = apiURL('map-image', { id: s.id });
    preview.append(img);
    const body = node('div', 'map-card-body');
    body.append(node('h2', '', s.recording || s.filename), node('p', 'map-filename', s.filename),
      node('p', 'map-card-meta', [s.county, s.pages?.length && 'Original PDF pages ' + s.pages.join(', ')].filter(Boolean).join(' · ')));
    if (s.review_choice) body.append(node('span', 'flag-badge', 'Review choice'));
    const open = anchor('Open map', '#map=' + s.id, 'button open-document');
    open.setAttribute('aria-label', 'Open map ' + s.filename);
    body.append(open);
    card.append(preview, body);
    grid.append(card);
  }
  return grid;
}
async function libraryView(name, signal, documentId) {
  const maps = name === 'maps',
    flags = name === 'flags';
  const { bar, f, apply, submit } = formFor(
    documentId ? 'maps-document-' + documentId : name,
    maps ? 'Filename or recording' : 'Recording, parcel, or filename',
    navigate,
  );
  bar.append(choice('County', [['', 'All counties'], ...counties], f.county, (v) => apply('county', v)));
  bar.className = 'search-toolbar';
  bar.setAttribute('role', 'search');
  const [search, county] = bar.children;
  search.className = 'search-field';
  const input = search.querySelector('input');
  input.setAttribute('aria-label', maps ? 'Find a map' : 'Find a document');
  search.replaceChildren(symbol('search'), input);
  county.className = 'county-field';
  const select = county.querySelector('select');
  select.setAttribute('aria-label', 'County');
  county.replaceChildren(select);
  const controls = node('div', 'list-toolbar document-controls');
  controls.append(choice('Match', [['', 'All searchable fields'], ['recording', 'Exact recording number']],
    f.match || '', value => apply('match', value)));
  if (maps)
    controls.append(
      choice(
        'Sheet type',
        [
          ['', 'All sheets'],
          ['maps', 'Map sheets'],
          ['review', 'Review choices'],
        ],
        f.kind || '',
        (v) => apply('kind', v),
      ),
    );
  else {
    controls.append(
      choice('Document type', [['', 'All types'], ...summary.types], f.type || '', (v) =>
        apply('type', v),
      ),
      choice(
        'OCR',
        [
          ['', 'All statuses'],
          ['ran', 'Ran'],
          ['not-run', 'Not run'],
        ],
        f.ocr || '',
        (v) => apply('ocr', v),
      ),
      choice(
        'Sort',
        [
          ['', 'Filename'],
          ['recording-asc', 'Recording ↑'],
          ['recording-desc', 'Recording ↓'],
        ],
        f.sort || '',
        (v) => apply('sort', v),
      ),
    );
  }
  for (const label of controls.children) label.className = 'sort-field';
  submit.textContent = maps ? 'Find map' : 'Find document';
  bar.append(submit);
  const data = await request(
    maps ? 'maps' : 'documents',
    { ...f, ...(documentId ? {document:documentId} : {}), flagged: flags ? '1' : '0', limit: maps ? 18 : 25 },
    signal,
  );
  if (signal.aborted) return;
  const section = node('section', maps ? 'maps-library' : '');
  section.id = maps ? 'maps-library' : 'library';
  const heading = node('div', 'library-heading');
  heading.append(node('h1', '', maps ? 'Maps' : flags ? 'PDF review flags' : 'Documents'));
  if (documentId) section.append(anchor('Back to document', '#doc='+documentId, 'button primary'));
  section.append(heading, bar, controls, pager(data, f, navigate));
  if (data.items.length) section.append(maps ? mapGrid(data.items) : docTable(data.items));
  else section.append(node('p', 'viewer-empty', 'No matching ' + (maps ? 'sheets' : 'documents') + '.'));
  section.append(pager(data, f, navigate));
  content.replaceChildren(section);
}
async function wikiView(id, params, signal) {
  if (id) {
    const d = await request('wiki', { id, rev: params.get('rev') || '' }, signal);
    if (signal.aborted) return;
    const p = d.page,
      bar = node('div', 'viewer-actions');
    bar.append(
      choice(
        'Revision',
        d.revisions.map((n) => [String(n), 'Revision ' + n]),
        String(p.revision ?? 0),
        (v) => (location.hash = '#wiki=' + encodeURIComponent(id) + '&rev=' + v),
      ),
    );
    const body = node('article', 'wiki-prose');
    if (id === 'gis-sources') bar.append(anchor('Open GIS reference', '#gis', 'button'));
    atlasWikiRich.render(body, p.body);
    const headings = [...body.querySelectorAll('h2,h3,h4')];
    if (headings.length > 1) {
      const jump = node('select');
      jump.setAttribute('aria-label', 'Jump to heading');
      jump.add(new Option('On this page', ''));
      headings.forEach((heading, i) => jump.add(new Option(heading.textContent, String(i))));
      jump.onchange = () => {
        const heading = headings[jump.value];
        if (heading) {
          heading.tabIndex = -1;
          heading.focus();
          heading.scrollIntoView({block: 'start'});
        }
        jump.value = '';
      };
      bar.append(jump);
    }
    content.replaceChildren(anchor('‹ Wiki', '#wiki', 'viewer-back'), head(p.title), bar);
    if (p.deleted) content.append(flag('This Wiki page is in Trash.'));
    content.append(body, links(d.links));
    return;
  }
  const { f, bar, apply, submit } = formFor('wiki', 'Page title or text', navigate);
  bar.append(
    choice(
      'Pages',
      [
        ['', 'Current'],
        ['1', 'Trash'],
      ],
      f.trash || '',
      (v) => apply('trash', v),
    ),
    submit,
  );
  const data = await request('wiki', f, signal);
  if (signal.aborted) return;
  content.replaceChildren(
    head('Collection Wiki', data.items.length + ' pages'),
    bar,
  );
  const pages = data.items;
  content.append(
    node('h2', 'wiki-group-heading', f.trash ? 'Trash' : f.q ? 'Search results' : 'Pages'),
    listRows(
      pages,
      (li, p) =>
        li.append(
          anchor(p.title, '#wiki=' + encodeURIComponent(p.id)),
          node('span', 'viewer-meta', 'Revision ' + (p.revision ?? 0)),
        ),
      'No matching Wiki pages.',
    ),
  );
}
async function textView(signal) {
  const { f, bar, apply, submit } = formFor('review', 'Word or phrase in saved OCR', navigate);
  bar.append(
    choice('County', [['', 'All counties'], ...counties], f.county, (v) => apply('county', v)),
    submit,
  );
  content.replaceChildren(head('OCR text search'), bar);
  if (!f.q) return;
  const data = await request('ocr-search', f, signal);
  if (signal.aborted) return;
  content.append(
    listRows(
      data.items,
      (li, h) =>
        li.append(
          anchor(
            h.filename + ' · OCR page ' + h.page,
            '#doc=' + h.id + '&ocr=' + encodeURIComponent(h.page),
          ),
          node('span', 'viewer-meta', h.county + ' · ' + h.kind),
          node('p', '', h.text),
        ),
      'No matching saved OCR.',
    ),
  );
  if (data.next)
    content.append(
      button('Next matches', () => {
        f.cursor = data.next;
        navigate();
      }),
    );
  if (f.cursor)
    content.append(
      button('First matches', () => {
        delete f.cursor;
        navigate();
      }),
    );
}
function setTheme(mode) {
  document.documentElement.dataset.theme =
    mode === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : mode;
}
async function settings(signal) {
  const info = await request('status', {}, signal);
  if (signal.aborted) return;
  summary = info;
  const dl = node('dl', 'settings-list');
  for (const [k, v] of [
    ['Version',info.app_version],
    ['Collection', info.collection],
    ['Database', info.database],
    ['Documents', digits.format(info.documents)],
    ['Map sheets', digits.format(info.maps)],
    [
      'Parcel index',
      info.index.ready ? 'Ready' : info.index.error || 'Building · ' + info.index.progress + '%',
    ],
  ])
    dl.append(node('dt', '', k), node('dd', '', v));
  const bar = node('div', 'viewer-actions');
  bar.append(
    choice('Appearance', ['system', 'light', 'dark'], info.theme || 'system', async (v) => {
      setTheme(v);
      const r = await fetch('api/theme', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: v }),
      });
      if (!r.ok) showError('Could not save appearance.');
    }),
    button(
      'Reload collection',
      action(async () => {
        const r = await fetch('api/reload', { method: 'POST' });
        const body = await r.json();
        if (!r.ok) throw Error(body.error);
        window.atlasParcels.invalidate();
        await loadSummary();
        navigate();
      }),
    ),
  );
  content.replaceChildren(
    head('Settings'),
    dl,
    bar,
  );
}
async function loadSummary() {
  summary = await request('status');
  counties = summary.counties;
  $('nav-import').hidden = !summary.importer;
  $('doc-count').textContent = digits.format(summary.documents);
  $('map-count').textContent = digits.format(summary.maps);
  $('flag-count').textContent = digits.format(summary.flags);
  setTheme(summary.theme || 'system');
}
async function navigate() {
  if (!atlasReaders.mayLeave()) return;
  const epoch = ++sequence;
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  const params = new URLSearchParams(location.hash.slice(1) || 'documents');
  const name = [...params.keys()][0] || 'documents';
  if (route === 'parcels' && name !== 'parcels') window.atlasParcels?.leave();
  atlasReaders.stop();
  route = name;
  showError('');
  content.replaceChildren();
  content.dataset.view = name;
  $('parcels-section').hidden = name !== 'parcels';
  const nav = { doc: 'documents', map: 'maps', gis: 'gis' }[name] || name;
  for (const b of document.querySelectorAll('.nav-button')) {
    const selected = b.id === 'nav-' + nav;
    b.classList.toggle('active', selected);
    if (selected) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  try {
    if (!summary) await loadSummary();
    if (epoch !== sequence) return;
    switch (name) {
      case 'documents':
      case 'flags':
      case 'maps':
        await libraryView(name, signal, name === 'maps' ? params.get('document') : null);
        break;
      case 'doc':
        await atlasReaders.openDocument(params.get('doc'), params, signal);
        break;
      case 'map':
        await atlasReaders.openMap(params.get('map'), signal);
        break;
      case 'parcels':
        window.atlasParcels.show(params);
        break;
      case 'review':
        await textView(signal);
        break;
      case 'wiki':
        await wikiView(params.get('wiki'), params, signal);
        break;
      case 'gis': {
        const sources = await request('gis-sources', {}, signal);
        if (signal.aborted) return;
        content.append(head('GIS Sources'));
        const list = node('ul');
        for (const source of sources) {
          if (typeof source?.title !== 'string' || typeof source.url !== 'string') continue;
          let url;
          try { url = new URL(source.url); } catch { continue; }
          if (url.protocol !== 'https:') continue;
          const link = anchor(source.title, url.href);
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          const item = node('li');
          item.append(link);
          list.append(item);
        }
        content.append(list.children.length ? list : node('p', '', 'No GIS sources in this collection.'));
        break;
      }
      case 'traverse':
        await traverseView(params, signal);
        break;
      case 'parcel-work':
        await parcelWork(params, signal);
        break;
      case 'import':
        if (summary.importer) showImport();
        else content.append(node('p', '', 'PDF import requires the installed OCR runtime.'));
        break;
      case 'settings':
        await settings(signal);
        break;
      default:
        location.hash = 'documents';
    }
  } catch (e) {
    if (!signal.aborted) showError(e.message);
  }
  document.title =
    (nav === 'doc' ? 'Documents' : nav.charAt(0).toUpperCase() + nav.slice(1)) + ' · Atlas Viewer';
}
for (const b of document.querySelectorAll('.nav-button'))
  b.onclick = () => {
    location.hash = b.id.slice(4);
  };
document.querySelector('.app-header').addEventListener('pointerdown', (e) => {
  if (e.button === 0) window.ipc?.postMessage('drag');
});
window.addEventListener('hashchange', event => {
  if (!history.state?.readerParent && /^#(?:doc|map)=/.test(location.hash)) {
    const parent = new URL(event.oldURL).hash || '#documents';
    history.replaceState({...history.state, readerParent:parent},'');
  }
  navigate();
});
window.addEventListener('DOMContentLoaded', navigate);
