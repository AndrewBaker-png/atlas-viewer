'use strict';
// Keep the selected file, reviewed edits and pending status when switching Atlas views.
let importPanel;
function showImport() {
  if (!importPanel) importPanel = createImportPanel();
  content.append(head('Import a PDF'), importPanel);
}

function createImportPanel() {
  const panel = node('div', 'pdf-import');
  const file = node('input');
  file.type = 'file';
  file.accept = 'application/pdf,.pdf';
  const fileLabel = node('label', '', 'New document');
  fileLabel.append(file);
  const status = node('p');
  status.setAttribute('role', 'status');
  const review = node('form', 'import-review');
  const county = node('input');
  county.maxLength = 100;
  county.placeholder = 'Enter county';
  county.required = true;
  const recording = node('input'), label = node('input');
  recording.maxLength = label.maxLength = 100;
  label.required = true;
  for (const [caption, field] of [['County', county], ['Recording number', recording], ['Document type', label]]) {
    const wrapper = node('label', '', caption);
    wrapper.append(field);
    review.append(wrapper);
  }
  const evidence = node('details');
  const save = node('button', '', 'Import document');
  save.type = 'submit';
  const scan = node('details'), controls = node('fieldset');
  scan.append(node('summary', '', 'Review a scanned page'), controls);
  const page = node('input'), rotation = node('select'), expand = node('input');
  page.type = 'number';
  page.min = page.value = '1';
  for (const degrees of [0, 90, 180, 270]) {
    const option = node('option', '', degrees + '°');
    option.value = degrees;
    rotation.append(option);
  }
  expand.type = 'checkbox';
  for (const [caption, field] of [['Original page', page], ['Clockwise rotation', rotation], ['Include cropped margins', expand]]) {
    const wrapper = node('label', '', caption);
    wrapper.append(field);
    controls.append(wrapper);
  }
  const image = node('img'), transcript = node('textarea');
  image.alt = 'Page as submitted to OCR';
  image.style.maxWidth = '100%';
  transcript.setAttribute('aria-label', 'Reviewed page text');
  transcript.rows = 8;
  const corrections = new Map();
  let inspectedPage = 0;
  const apply = button('Use reviewed text', () => {
    corrections.set(inspectedPage, transcript.value);
    status.textContent = 'Reviewed text for page ' + inspectedPage + ' will be indexed on import.';
  });
  function clearScan() {
    inspectedPage = 0;
    image.hidden = transcript.hidden = apply.hidden = true;
    image.removeAttribute('src');
  }
  for (const control of [page, rotation, expand]) control.oninput = clearScan;
  const inspect = button('Read page with OCR', async () => {
    const number = Number(page.value);
    if (!Number.isInteger(number) || number < 1 || number > Number(page.max)) {
      status.textContent = 'Choose a page between 1 and ' + page.max + '.';
      return;
    }
    clearScan();
    controls.disabled = file.disabled = preview.disabled = save.disabled = true;
    status.textContent = 'Reading page ' + number + '…';
    try {
      const result = await post('import-scan', JSON.stringify({id: previewId, page: number,
        rotation: Number(rotation.value), expand: expand.checked}), 'application/json');
      inspectedPage = number;
      image.src = 'data:image/png;base64,' + result.image;
      transcript.value = result.text;
      image.hidden = transcript.hidden = apply.hidden = false;
      status.textContent = 'Check the text against the scan before applying it.';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      controls.disabled = file.disabled = preview.disabled = save.disabled = false;
    }
  });
  controls.append(inspect, image, transcript, apply);
  review.append(evidence, scan, save);
  let previewId = '';

  async function post(operation, body, type, params = {}) {
    const response = await fetch(apiURL(operation, params), {
      method: 'POST', headers: {'Content-Type': type}, body,
    });
    if (response.status === 413) throw Error('Choose a PDF of up to 128 MiB.');
    const data = await response.json();
    if (!response.ok) throw Error(data.error || 'Atlas could not complete the import.');
    return data;
  }

  function done(result) {
    previewId = '';
    review.hidden = true;
    status.textContent = result.state === 'duplicate' ? 'This PDF is already in Atlas.' : 'Document imported.';
    if (result.warning) status.append(' ' + result.warning);
    else if (result.document) status.append(' ', anchor('Open document', '#doc=' + result.document));
  }

  const preview = button('Preview PDF', async () => {
    const pdf = file.files[0];
    if (!pdf || !pdf.size || pdf.size > 128 * 1024 * 1024) {
      status.textContent = 'Choose a PDF of up to 128 MiB.';
      return;
    }
    preview.disabled = file.disabled = true;
    review.hidden = true;
    previewId = '';
    status.textContent = 'Reading the PDF and checking scanned pages with Tesseract…';
    try {
      const result = await post('import-preview', pdf, 'application/pdf', {filename: pdf.name});
      if (result.state === 'duplicate') return done(result);
      previewId = result.id;
      clearScan();
      corrections.clear();
      page.value = '1';
      page.max = result.pages;
      rotation.value = '0';
      expand.checked = scan.open = false;
      county.value = result.suggestions.county || '';
      recording.value = result.suggestions.recording || '';
      label.value = result.suggestions.label || 'Document';
      const count = result.pages;
      const scanned = result.methods.filter(method => method.includes('OCR')).length;
      status.textContent = count + (count === 1 ? ' page read' : ' pages read') + ' · ' + scanned + ' with OCR. '
        + (result.empty_pages ? result.empty_pages + ' with no readable text. ' : '')
        + 'Review the fields before importing.';
      evidence.replaceChildren(node('summary', '', 'Attribute evidence'));
      const names = {county:'County', label:'Document type', recording:'Recording number',
                     parcel:'Parcel candidate', project_rw:'Project R/W candidate'};
      const rows = listRows(result.candidates, (li, c) => {
        li.append(node('strong', '', names[c.field] + ' · ' + c.value),
          node('div', '', (c.page ? 'Page ' + c.page : 'Filename') + ' · ' + c.excerpt));
      }, 'No attribute candidates found.');
      evidence.append(rows);
      evidence.open = false;
      review.hidden = false;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      preview.disabled = file.disabled = false;
    }
  });

  review.onsubmit = async event => {
    event.preventDefault();
    if (!previewId || save.disabled) return;
    const body = JSON.stringify({id: previewId, county: county.value, recording: recording.value.trim(), label: label.value.trim(),
      corrections: Object.fromEntries(corrections)});
    const fields = [file, preview, county, recording, label, controls, save];
    fields.forEach(field => field.disabled = true);
    status.textContent = 'Saving the original PDF and its searchable text…';
    try {
      const result = await post('import-save', body, 'application/json');
      done(result);
      window.atlasParcels?.invalidate();
      await loadSummary().catch(() => {});
    } catch (error) {
      status.textContent = error.message;
    } finally {
      fields.forEach(field => field.disabled = false);
    }
  };

  file.onchange = () => {
    previewId = '';
    preview.disabled = !file.files.length;
    review.hidden = true;
    status.textContent = '';
  };
  preview.disabled = review.hidden = true;
  panel.append(fileLabel, preview, status, review);
  return panel;
}
