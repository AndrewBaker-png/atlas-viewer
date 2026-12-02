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
  const county = node('select');
  county.add(new Option('Choose county', ''));
  for (const name of counties) county.add(new Option(name, name));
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
  review.append(evidence, save);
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
    const body = JSON.stringify({id: previewId, county: county.value, recording: recording.value.trim(), label: label.value.trim()});
    const fields = [file, preview, county, recording, label, save];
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
