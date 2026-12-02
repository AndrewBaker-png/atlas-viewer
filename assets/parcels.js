'use strict';
window.atlasParcels = (() => {
  let basemap, service, layers = {}, centers = {};
  let selectedRings = [];
  function hasMap() { return service && Object.hasOwn(layers, county.value); }
  const map = $('parcel-map'),
    county = $('parcel-county'),
    input = $('parcel-pin');
  const status = $('parcel-map-status'),
    identity = $('parcel-identity'),
    results = $('parcel-results');
  const origin = Math.PI * 6378137;
  const tiles = $('parcel-basemap');
  const tileImages = new Map(),
    locationCache = new Map();
  const scene = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  for (const child of [...map.children]) scene.append(child);
  map.append(scene);
  let overlayController, overlayTimer;
  let countySearch,
    locator,
    located = [];
  const pinShapes = new Map();
  let x,
    y,
    zoom,
    drag,
    selection,
    active = false,
    dragFrame = 0;
  function resolution() {
    return (2 * origin) / (256 * 2 ** zoom);
  }
  function reset() {
    $('parcel-geometry').hidden = !hasMap();
    if (!hasMap()) { stopHighlights(); return; }
    [x, y] = centers[county.value];
    zoom = 17;
    draw();
  }
  function makeTile(level, row, col) {
    const ns = 'http://www.w3.org/2000/svg';
    const viewport = document.createElementNS(ns, 'svg'),
      image = document.createElementNS(ns, 'image');
    image.setAttribute('width', 256);
    image.setAttribute('height', 256);
    viewport.append(image);
    let parentLevel = level;
    function load() {
      const factor = 2 ** (level - parentLevel),
        size = 256 / factor;
      viewport.setAttribute(
        'viewBox',
        [(col % factor) * size, (row % factor) * size, size, size].join(' '),
      );
      image.setAttribute(
        'href',
        basemap +
          '/tile/' +
          [parentLevel, Math.floor(row / factor), Math.floor(col / factor)].join('/') +
          '?blankTile=false',
      );
    }
    image.addEventListener('error', () => {
      if (viewport.parentNode !== tiles) return;
      if (parentLevel > Math.max(0, level - 3)) {
        parentLevel--;
        load();
      } else
        status.textContent =
          'The gray basemap could not load. You can still search Atlas by parcel number.';
    });
    load();
    return viewport;
  }
  function draw() {
    endDrag();
    if (!hasMap()) return;
    const scale = resolution(),
      left = x - 400 * scale,
      top = y + 180 * scale;
    // Enlarge the last supported tile while retaining parcel geometry at higher zooms.
    const level = Math.min(zoom, 16),
      tileSize = 256 * 2 ** (zoom - level),
      span = tileSize * scale,
      count = 2 ** level;
    const firstCol = Math.floor((origin + left) / span),
      firstRow = Math.floor((origin - top) / span);
    const visible = new Set();
    status.textContent = '';
    for (let row = Math.max(0, firstRow); row < count; row++) {
      const py = (top - origin + row * span) / scale;
      if (py >= 360) break;
      for (let col = Math.max(0, firstCol); col < count; col++) {
        const px = (col * span - origin - left) / scale;
        if (px >= 800) break;
        const key = [level, row, col].join('/');
        visible.add(key);
        let tile = tileImages.get(key);
        if (!tile) {
          tile = makeTile(level, row, col);
          tileImages.set(key, tile);
          tiles.append(tile);
        }
        tile.setAttribute('width', tileSize);
        tile.setAttribute('height', tileSize);
        tile.setAttribute('x', Math.round(px));
        tile.setAttribute('y', Math.round(py));
      }
    }
    for (const [key, image] of tileImages)
      if (!visible.has(key)) {
        image.remove();
        tileImages.delete(key);
      }
    const boundaries = $('parcel-boundaries');
    if (zoom >= 16) {
      const params = new URLSearchParams({
        bbox: [left, top - 360 * scale, left + 800 * scale, top].join(','),
        bboxSR: 3857,
        imageSR: 3857,
        size: '800,360',
        layers: 'show:' + layers[county.value],
        transparent: true,
        format: 'png32',
        f: 'image',
      });
      boundaries.setAttribute('href', service + '/export?' + params);
    } else {
      boundaries.removeAttribute('href');
      status.textContent = 'Zoom in to see parcel boundaries.';
    }
    drawSelection();
    drawOverview();
    scheduleHighlights();
    $('parcel-in').disabled = zoom === 19;
    $('parcel-out').disabled = zoom === 5;
  }
  function ringPath(rings) {
    const scale = resolution();
    return rings.map(
      (ring) =>
        ring
          .map(
            ([px, py], index) =>
              (index ? 'L' : 'M') +
              ((px - x) / scale + 400).toFixed(2) +
              ' ' +
              ((y - py) / scale + 180).toFixed(2),
          )
          .join(' ') + 'Z',
    );
  }
  function drawSelection() {
    $('parcel-highlight').setAttribute('d', ringPath(selectedRings).join(' '));
  }
  function stopHighlights() {
    clearTimeout(overlayTimer);
    overlayController?.abort();
    $('parcel-connections').replaceChildren();
    $('parcel-coverage-status').textContent = '';
  }
  function scheduleHighlights() {
    stopHighlights();
    if (!active || zoom < 16) return;
    const controller = new AbortController();
    overlayController = controller;
    overlayTimer = setTimeout(() => loadHighlights(controller.signal), 200);
  }
  async function loadHighlights(signal) {
    const currentCounty = county.value,
      scale = resolution();
    const bbox = [x - 400 * scale, y - 180 * scale, x + 400 * scale, y + 180 * scale].join(',');
    const message = $('parcel-coverage-status'),
      group = $('parcel-connections');
    const fills = {};
    for (const kind of ['document', 'map', 'footprint']) {
      fills[kind] = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      group.append(fills[kind]);
    }
    const query = (parameters) => countyQuery(currentCounty, parameters, signal);
    message.textContent = 'Checking visible parcels for Atlas records…';
    try {
      let offset = 0;
      const known = new Map();
      while (!signal.aborted) {
        const page = await query({
          geometry: bbox,
          geometryType: 'esriGeometryEnvelope',
          inSR: 3857,
          spatialRel: 'esriSpatialRelIntersects',
          outFields: 'OBJECTID,PIN',
          returnGeometry: false,
          orderByFields: 'OBJECTID',
          resultOffset: offset,
          resultRecordCount: 256,
        });
        if (signal.aborted) return;
        const features = page.features.map((f) => f.attributes);
        const pins = [
          ...new Set(
            features
              .map((f) => String(f.PIN ?? '').trim())
              .filter((pin) => valid(pin) && !known.has(pin)),
          ),
        ];
        for (let i = 0; i < pins.length; i += 256) {
          const batch = pins.slice(i, i + 256);
          const data = await request(
            'parcel-highlights',
            { county: currentCounty, pins: batch.join(',') },
            signal,
          );
          if (signal.aborted) return;
          if (!data.index.ready) {
            message.textContent =
              data.index.error || 'Building the local parcel index · ' + data.index.progress + '%';
            if (!data.index.error) overlayTimer = setTimeout(scheduleHighlights, 1500);
            return;
          }
          for (const pin of batch) known.set(pin, data.matches[pin]);
        }
        const matches = features.filter((f) => known.get(String(f.PIN).trim()));
        if (matches.length) {
          const shapes = await query({
            objectIds: matches.map((f) => f.OBJECTID).join(','),
            outFields: 'PIN',
            returnGeometry: true,
            outSR: 3857,
            maxAllowableOffset: scale / 3,
          });
          if (signal.aborted) return;
          for (const f of shapes.features) {
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            const kind = known.get(String(f.attributes.PIN).trim());
            path.setAttribute('class', 'parcel-' + kind);
            path.setAttribute('d', ringPath(f.geometry?.rings || []).join(' '));
            fills[kind].append(path);
          }
        }
        if (!page.exceededTransferLimit) break;
        if (!features.length) throw Error();
        offset += features.length;
      }
      if (!signal.aborted) message.textContent = '';
    } catch {
      if (!signal.aborted)
        message.textContent = 'Could not check all visible parcels. Pan or zoom to retry.';
    }
  }
  async function countyQuery(name, parameters, signal) {
    const url =
      service + '/' + layers[name] + '/query?' + new URLSearchParams({ f: 'json', ...parameters });
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    const data = await response.json();
    if (!response.ok || !Array.isArray(data.features)) throw Error();
    return data;
  }
  function extend(bounds, px, py) {
    bounds[0] = Math.min(bounds[0], px);
    bounds[1] = Math.min(bounds[1], py);
    bounds[2] = Math.max(bounds[2], px);
    bounds[3] = Math.max(bounds[3], py);
  }
  function fitBounds(bounds) {
    x = (bounds[0] + bounds[2]) / 2;
    y = (bounds[1] + bounds[3]) / 2;
    const scale = Math.max((bounds[2] - bounds[0]) / 720, (bounds[3] - bounds[1]) / 300, 0.001);
    zoom = Math.max(5, Math.min(19, Math.floor(Math.log2((2 * origin) / (256 * scale)))));
    draw();
  }
  function markerPoint(item) {
    const b = item.bounds,
      s = resolution();
    return { x: 400 + ((b[0] + b[2]) / 2 - x) / s, y: 180 + (y - (b[1] + b[3]) / 2) / s };
  }
  function openLocated(item) {
    const signal = begin();
    fitBounds(item.bounds);
    input.value = item.pin;
    research(item.pin, signal);
    locatePin(item.pin);
  }
  function drawOverview() {
    const group = $('parcel-overview');
    group.replaceChildren();
    if (zoom >= 16) return;
    for (const item of located) {
      const p = markerPoint(item);
      if (p.x < -6 || p.x > 806 || p.y < -6 || p.y > 366) continue;
      const marker = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      marker.setAttribute('cx', p.x);
      marker.setAttribute('cy', p.y);
      marker.setAttribute('r', 5);
      marker.setAttribute('class', 'parcel-' + item.kind);
      marker.setAttribute('tabindex', '0');
      marker.setAttribute('role', 'button');
      marker.setAttribute('aria-label', 'Open parcel ' + item.pin);
      marker.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openLocated(item);
        }
      });
      group.append(marker);
    }
  }
  function cancelCountySearch() {
    if (countySearch) $('parcel-fit-status').textContent = '';
    countySearch?.abort();
    countySearch = null;
    $('parcel-fit').textContent = 'Zoom to connected parcels';
  }
  async function zoomConnected(force = false) {
    if (countySearch) {
      cancelCountySearch();
      return;
    }
    locator?.abort();
    const controller = new AbortController(),
      signal = controller.signal,
      name = county.value;
    countySearch = controller;
    $('parcel-fit').textContent = 'Cancel county search';
    const message = $('parcel-fit-status'),
      pins = new Set(),
      found = new Map();
    try {
      message.textContent = 'Checking ' + name + ' County documents…';
      for (;;) {
        const state = await request('index', {}, signal);
        if (state.ready) break;
        if (state.error) throw Error(state.error);
        message.textContent = 'Building the local parcel index · ' + state.progress + '%';
        await new Promise((resolve) => setTimeout(resolve, 750));
        if (signal.aborted) return;
      }
      const memory = locationCache.get(name);
      if (!force && memory && Date.now() - memory.fetched < 86400000) {
        located = memory.items;
        showLocated(memory.fetched);
        return;
      }
      const cached = await request('county-overview', { county: name }, signal);
      if (!force && cached.items) {
        located = cached.items;
        locationCache.set(name, { items: located, fetched: cached.fetched * 1000 });
        showLocated(cached.fetched * 1000);
        return;
      }
      const data = await request('county-parcel-candidates', { county: name }, signal);
      for (const pin of data.pins) if (valid(pin)) pins.add(pin);
      // Request public PIN prefixes first. Exact matches and document evidence stay local.
      const prefixes = [...new Set([...pins].map((pin) => pin.slice(0, 6)))];
      const objects = new Map();
      let cursor = 0,
        checked = 0;
      async function locatePrefixes() {
        while (cursor < prefixes.length) {
          const start = cursor;
          cursor += 24;
          const where = prefixes
            .slice(start, start + 24)
            .map((prefix) => "PIN LIKE '" + prefix + "%'")
            .join(' OR ');
          let offset = 0;
          while (true) {
            const page = await countyQuery(
              name,
              {
                where,
                outFields: 'OBJECTID,PIN',
                returnGeometry: false,
                orderByFields: 'OBJECTID',
                resultOffset: offset,
                resultRecordCount: 1000,
              },
              signal,
            );
            if (signal.aborted) return;
            for (const { attributes: a } of page.features) {
              const pin = String(a.PIN ?? '').trim();
              if (pins.has(pin)) objects.set(a.OBJECTID, pin);
            }
            if (!page.exceededTransferLimit) break;
            if (!page.features.length) throw Error();
            offset += page.features.length;
          }
          checked += Math.min(24, prefixes.length - start);
          message.textContent =
            'Locating parcels in ' +
            name +
            ' County… ' +
            Math.floor((100 * checked) / prefixes.length) +
            '%';
        }
      }
      await Promise.all(Array.from({ length: 3 }, locatePrefixes));
      const ids = [...objects.keys()];
      for (let start = 0; start < ids.length; start += 64) {
        message.textContent = 'Checking connections and parcel boundaries…';
        const batch = ids.slice(start, start + 64);
        const keys = [...new Set(batch.map((id) => objects.get(id)))];
        const data = await request('parcel-highlights', { county: name, pins: keys.join(',') }, signal);
        if (signal.aborted) return;
        const matched = batch.filter((id) => data.matches[objects.get(id)]);
        if (!matched.length) continue;
        const shapes = await countyQuery(
          name,
          {
            objectIds: matched.join(','),
            outFields: 'PIN',
            returnGeometry: true,
            outSR: 3857,
            maxAllowableOffset: 2,
          },
          signal,
        );
        if (signal.aborted) return;
        for (const feature of shapes.features) {
          const pin = String(feature.attributes.PIN).trim();
          const item = found.get(pin) || {
            pin,
            kind: data.matches[pin],
            bounds: [Infinity, Infinity, -Infinity, -Infinity],
          };
          for (const ring of feature.geometry?.rings || []) {
            for (const [px, py] of ring) extend(item.bounds, px, py);
          }
          if (Number.isFinite(item.bounds[0])) found.set(pin, item);
        }
      }
      located = [...found.values()];
      const fetched = Date.now();
      locationCache.set(name, { items: located, fetched });
      showLocated();
      try {
        const saved = await fetch('api/county-overview', {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            county: name,
            version: cached.version,
            items: located.map(({ pin, bounds }) => ({ pin, bounds })),
          }),
        });
        if (!saved.ok) throw Error();
      } catch {
        if (!signal.aborted)
          message.append(document.createTextNode(' This overview is available for this session.'));
      }
      function showLocated(fetched) {
        if (!located.length) {
          drawOverview();
          message.textContent = 'No connected parcels could be located in ' + name + ' County.';
        } else {
          const bounds = [Infinity, Infinity, -Infinity, -Infinity];
          for (const { bounds: b } of located) {
            extend(bounds, b[0], b[1]);
            extend(bounds, b[2], b[3]);
          }
          fitBounds(bounds);
          message.textContent =
            located.length +
            ' connected parcel' +
            (located.length === 1 ? '' : 's') +
            ' in ' +
            name +
            ' County.' +
            (zoom < 16 ? ' Click a marker to open its parcel.' : '');
        }
        if (fetched) {
          message.append(
            document.createTextNode(' Cached ' + new Date(fetched).toLocaleString() + '. '),
          );
          const refresh = node('button', '', 'Refresh county locations');
          refresh.type = 'button';
          refresh.onclick = () => zoomConnected(true);
          message.append(refresh);
        }
      }
    } catch {
      if (!signal.aborted) {
        controller.abort();
        message.textContent = 'Could not finish locating connected parcels. Try again.';
      }
    } finally {
      if (countySearch === controller) {
        countySearch = null;
        $('parcel-fit').textContent = 'Zoom to connected parcels';
      }
    }
  }
  $('parcel-fit').onclick = () => zoomConnected();
  $('parcel-boundaries').addEventListener('error', () => {
    status.textContent = 'Parcel boundaries could not load. You can still search by parcel number.';
  });
  function point(event) {
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(map.getScreenCTM().inverse());
  }
  function startSelection() {
    locator?.abort();
    selection?.abort();
    selection = new AbortController();
    return selection.signal;
  }
  function clearSelection() {
    selectedRings = [];
    drawSelection();
    identity.textContent = 'No parcel selected';
    $('parcel-history').replaceChildren();
    results.replaceChildren();
    $('parcel-choices').replaceChildren();
  }
  function begin() {
    const signal = startSelection();
    clearSelection();
    return signal;
  }
  function resultLink(text, hash) {
    const link = node('a', '', text);
    link.href = '#' + hash;
    return link;
  }
  function showHistory(records) {
    $('parcel-history').textContent = records.map(row => 'Parcel ' + row.PIN).join(', ');
  }
  function previewCard(title, hash, preview, caption, reviewed = []) {
    const card = node('article', 'parcel-card'),
      link = hash ? resultLink('', hash) : node('span');
    const frame = node('div', 'parcel-thumb');
    if (preview) {
      const image = node('img');
      image.loading = 'lazy';
      image.alt = '';
      image.onerror = () => frame.replaceChildren(node('span', '', 'Preview unavailable'));
      frame.append(image);
      image.src = preview;
    } else frame.append(node('span', '', 'Preview unavailable'));
    link.append(frame, node('span', '', title));
    card.append(link, node('small', '', caption), ...reviewed.map(parcelEvidence));
    return card;
  }
  async function research(pin, signal, commitSelection) {
    function showIdentity() {
      commitSelection?.();
      identity.textContent = 'Parcel ' + pin + ' · ' + county.value + ' County';
    }
    if (!commitSelection) {
      showIdentity();
      results.textContent = 'Searching Atlas…';
    }
    try {
      const data = await request('parcel-research', { county: county.value, pin }, signal);
      if (signal.aborted) return;
      if (commitSelection) showIdentity();
      const byDocument = new Map(data.documents.map((doc) => [doc.id, doc.filename]));
      const documentsSection = node('section', 'parcel-detail-section');
      documentsSection.append(node('h2', '', 'Documents (' + data.documents.length + ')'));
      if (!data.documents.length)
        documentsSection.append(node('p', '', 'No matching parcel number in the indexed documents.'));
      const docs = node('div', 'parcel-item-grid');
      for (const doc of data.documents) {
        const e = doc.evidence;
        const reviewed = doc.reviewed_links[0];
        const manualPage = reviewed?.source_hash && /^(?:original PDF page\s+)?(\d+)\b/i.exec(reviewed.page);
        const ocrPage = reviewed?.source_hash && /^OCR page\s+(\d+)$/i.exec(reviewed.page);
        const locator = reviewed?.source_hash ? (manualPage ? {originalPage:manualPage[1]} : ocrPage ? {ocr:ocrPage[1]} : {related:1}) : reviewed ? {
          [reviewed.basis === 'assessor field and repeated labeled OCR' ? 'ocr' : 'originalPage']: reviewed.page.split(',')[0],
        } : e.page ? { [e.source === 'Verified original PDF' ? 'originalPage' : 'ocr']: e.page } : null;
        const sourceLabel = {'Reviewed document link':'Document parcel link', 'Source of reviewed sheet':'Sheet source document'}[e.source] || e.source;
        docs.append(
          previewCard(
            doc.filename,
            'doc=' + doc.id + (locator ? '&' + new URLSearchParams(locator) : ''),
            doc.available && apiURL('document-page', { id: doc.id, page: 1, width: 180 }),
            [sourceLabel, e.page && 'page ' + e.page, e.text].filter(Boolean).join(' · '),
            doc.reviewed_links,
          ),
        );
      }
      if (data.documents.length) documentsSection.append(docs);
      const mapsSection = node('section', 'parcel-detail-section');
      mapsSection.append(node('h2', '', 'Map sheets (' + data.maps.length + ')'));
      if (!data.maps.length)
        mapsSection.append(node('p', '', data.notice || 'No maps linked to the matching documents.'));
      const reviewedSheets = node('div', 'parcel-item-grid');
      const relatedSheets = node('div', 'parcel-item-grid');
      for (const sheet of data.maps) {
        const group = sheet.footprint_links.length ? reviewedSheets : relatedSheets;
        group.append(
          previewCard(
            sheet.filename,
            sheet.document !== null && 'map=' + sheet.id,
            sheet.document !== null && apiURL('map-image', { id: sheet.id }),
            [...sheet.matching_documents.map(id =>
              (id === sheet.document ? 'Source document: ' : 'Linked document: ') + byDocument.get(id)),
             sheet.warning]
              .filter(Boolean)
              .join(' · '),
            sheet.footprint_links,
          ),
        );
      }
      for (const [label, grid] of [['Sheets linked to this parcel', reviewedSheets], ['Related through documents', relatedSheets]]) {
        if (grid.childElementCount) mapsSection.append(node('h3', '', label + ' (' + grid.childElementCount + ')'), grid);
      }
      results.replaceChildren(documentsSection, mapsSection);
      if(data.historical_links){
        const links=historicalParcelLinks(data.historical_links,county.value);
        links.open=true;results.prepend(links);
      }
    } catch (error) {
      if (!signal.aborted) {
        if (commitSelection) showIdentity();
        results.textContent = 'Atlas search failed. ' + error.message;
      }
    }
  }
  async function identify(p, corner) {
    if (zoom < 16) {
      if (corner) {
        status.textContent = 'Zoom in to parcel boundaries to select by rectangle.';
        return;
      }
      let closest = null,
        distance = 9;
      for (const item of located) {
        const q = markerPoint(item),
          d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < distance) {
          closest = item;
          distance = d;
        }
      }
      if (closest) openLocated(closest);
      return;
    }
    input.setCustomValidity('');
    const signal = startSelection(),
      scale = resolution();
    const world = (q) => [x + (q.x - 400) * scale, y - (q.y - 180) * scale];
    const [ax, ay] = world(p), [bx, by] = world(corner || p);
    const geometry = corner
      ? [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)]
      : [ax, ay];
    const params = {
      geometry: geometry.join(','),
      geometryType: corner ? 'esriGeometryEnvelope' : 'esriGeometryPoint',
      spatialRel: 'esriSpatialRelIntersects',
      inSR: 3857,
      outSR: 3857,
      outFields: 'PIN',
      returnGeometry: true,
      orderByFields: 'OBJECTID',
      resultRecordCount: 128,
    };
    status.textContent = 'Selecting parcels…';
    try {
      const parcels = new Map();
      let offset = 0;
      for (;;) {
        const page = await countyQuery(county.value, { ...params, resultOffset: offset }, signal);
        if (signal.aborted) return;
        for (const feature of page.features) {
          const pin = String(feature.attributes.PIN ?? '').trim();
          if (!pin) continue;
          if (!parcels.has(pin)) parcels.set(pin, { rings: [], records: [] });
          const parcel = parcels.get(pin);
          parcel.rings.push(...(feature.geometry?.rings || []));
          parcel.records.push(feature.attributes);
        }
        if (!page.exceededTransferLimit) break;
        if (!page.features.length) throw Error();
        offset += page.features.length;
      }
      function select(pin) {
        const signal = startSelection();
        status.textContent = 'Looking up parcel ' + pin + '…';
        research(pin, signal, () => {
          input.value = pin;
          showHistory(parcels.get(pin).records, county.value);
          if (parcels.size === 1) $('parcel-choices').replaceChildren();
          if (!corner || parcels.size === 1) {
            selectedRings = parcels.get(pin).rings;
            drawSelection();
          }
          status.textContent = '';
        });
      }
      if (parcels.size === 1) {
        select(parcels.keys().next().value);
        return;
      }
      const choices = $('parcel-choices');
      clearSelection();
      input.value = '';
      status.textContent = '';
      selectedRings = Array.from(parcels.values()).flatMap(parcel => parcel.rings);
      drawSelection();
      choices.textContent = parcels.size
        ? parcels.size + ' parcels selected. Choose a parcel to view its records. '
        : 'No parcel found here in ' + county.value + ' County.';
      for (const pin of parcels.keys()) {
        const button = node('button', '', pin);
        button.onclick = () => select(pin);
        choices.append(button);
      }
    } catch {
      if (!signal.aborted)
        status.textContent = 'Could not identify the parcel. Try again or search by parcel number.';
    }
  }
  function valid(pin) {
    return typeof pin === 'string' && /^(?:\d{8,16}|\d{6}[A-Z]{4})$/.test(pin);
  }
  async function locatePin(pin) {
    locator?.abort();
    locator = new AbortController();
    const signal = locator.signal,
      name = county.value,
      key = name + '/' + pin;
    try {
      status.textContent = 'Locating parcel on the county map…';
      let shape = pinShapes.get(key);
      if (!shape) {
        const ids = [];
        let offset = 0;
        for (;;) {
          const page = await countyQuery(
            name,
            {
              where: "PIN LIKE '" + pin.slice(0, 6) + "%'",
              outFields: 'OBJECTID,PIN',
              returnGeometry: false,
              orderByFields: 'OBJECTID',
              resultOffset: offset,
              resultRecordCount: 1000,
            },
            signal,
          );
          for (const f of page.features)
            if (String(f.attributes.PIN).trim() === pin) ids.push(f.attributes.OBJECTID);
          if (!page.exceededTransferLimit) break;
          if (!page.features.length) throw Error('County search stopped early');
          offset += page.features.length;
        }
        if (!ids.length) {
          if (signal.aborted) return;
          $('parcel-history').textContent = 'No matching polygon found.';
          status.textContent = 'No current county geometry was found for ' + pin + '.';
          return;
        }
        shape = { rings: [], records: [], bounds: [Infinity, Infinity, -Infinity, -Infinity] };
        for (let start = 0; start < ids.length; start += 64) {
          const data = await countyQuery(
            name,
            {
              objectIds: ids.slice(start, start + 64).join(','),
              outFields: 'PIN',
              returnGeometry: true,
              outSR: 3857,
            },
            signal,
          );
          for (const f of data.features) {
            if (String(f.attributes.PIN).trim() !== pin) continue;
            shape.records.push(f.attributes);
            for (const ring of f.geometry?.rings || []) {
              for (const [px, py] of ring) extend(shape.bounds, px, py);
              shape.rings.push(ring);
            }
          }
        }
        if (!shape.rings.length) throw Error('Geometry unavailable');
        if (pinShapes.size >= 128) pinShapes.delete(pinShapes.keys().next().value);
        pinShapes.set(key, shape);
      }
      if (signal.aborted) return;
      selectedRings = shape.rings;
      showHistory(shape.records, name);
      fitBounds(shape.bounds);
      status.textContent = 'Selected ' + name + ' parcel ' + pin + '.';
    } catch {
      if (!signal.aborted) {
        $('parcel-history').textContent = 'County parcel history could not load.';
        status.textContent =
          'County geometry could not load. Atlas document results are available below.';
      }
    }
  }
  $('parcel-form').onsubmit = (event) => {
    event.preventDefault();
    const pin = input.value.toUpperCase().replace(/[\s\-\u2010-\u2014]/g, '');
    if (valid(pin)) {
      cancelCountySearch();
      input.value = pin;
      research(pin, begin());
      if (hasMap()) locatePin(pin);
    } else {
      input.setCustomValidity('Enter a complete parcel number.');
      input.reportValidity();
    }
  };
  input.oninput = () => input.setCustomValidity('');
  const tool = $('parcel-tool'), box = $('parcel-box');
  tool.onchange = () => {
    endDrag();
    map.style.cursor = tool.value === 'box' ? 'crosshair' : '';
    $('parcel-hint').textContent = tool.value === 'box'
      ? 'Drag across parcels to select them. Esc cancels the drag.'
      : 'Click a parcel or drag to pan.';
  };
  $('parcel-clear').onclick = () => {
    endDrag();
    begin();
    input.value = '';
    input.setCustomValidity('');
    status.textContent = 'Selection cleared.';
  };
  document.addEventListener('keydown', (event) => {
    if (active && event.key === 'Escape' && drag) endDrag();
  });
  county.onchange = () => {
    cancelCountySearch();
    located = [];
    $('parcel-fit-status').textContent = '';
    begin();
    input.value = '';
    input.setCustomValidity('');
    reset();
  };
  $('parcel-in').onclick = () => {
    locator?.abort();
    cancelCountySearch();
    zoom = Math.min(19, zoom + 1);
    draw();
  };
  $('parcel-out').onclick = () => {
    locator?.abort();
    cancelCountySearch();
    zoom = Math.max(5, zoom - 1);
    draw();
  };
  map.addEventListener(
    'wheel',
    (event) => {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      const next = Math.max(5, Math.min(19, zoom + (event.deltaY < 0 ? 1 : -1)));
      if (next === zoom) return;
      locator?.abort();
      cancelCountySearch();
      const p = point(event),
        before = resolution();
      zoom = next;
      const delta = before - resolution();
      x += (p.x - 400) * delta;
      y -= (p.y - 180) * delta;
      draw();
    },
    { passive: false },
  );
  map.onpointerdown = (e) => {
    if (e.button !== 0) return;
    locator?.abort();
    cancelCountySearch();
    drag = { id: e.pointerId, p: point(e) };
    map.setPointerCapture(e.pointerId);
  };
  map.onpointermove = (e) => {
    if (drag?.id !== e.pointerId) return;
    const p = point(e);
    if (tool.value === 'box') {
      box.setAttribute('x', Math.min(drag.p.x, p.x));
      box.setAttribute('y', Math.min(drag.p.y, p.y));
      box.setAttribute('width', Math.abs(drag.p.x - p.x));
      box.setAttribute('height', Math.abs(drag.p.y - p.y));
      return;
    }
    drag.dx = p.x - drag.p.x;
    drag.dy = p.y - drag.p.y;
    if (!map.classList.contains('dragging') && Math.hypot(drag.dx, drag.dy) < 4) return;
    if (!dragFrame)
      dragFrame = requestAnimationFrame(() => {
        dragFrame = 0;
        if (drag) {
          scene.setAttribute('transform', 'translate(' + drag.dx + ' ' + drag.dy + ')');
          map.classList.add('dragging');
        }
      });
  };
  function endDrag() {
    cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    if (drag && map.hasPointerCapture(drag.id)) map.releasePointerCapture(drag.id);
    drag = null;
    box.setAttribute('width', 0);
    scene.removeAttribute('transform');
    map.classList.remove('dragging');
  }
  map.onpointercancel = endDrag;
  map.onpointerup = (e) => {
    if (drag?.id !== e.pointerId) return;
    const p = point(e),
      start = drag.p,
      dx = p.x - drag.p.x,
      dy = p.y - drag.p.y;
    endDrag();
    if (tool.value === 'box') {
      if (Math.abs(dx) >= 2 && Math.abs(dy) >= 2) identify(p, start);
      return;
    }
    if (Math.hypot(dx, dy) >= 4) {
      const scale = resolution();
      x -= dx * scale;
      y += dy * scale;
      draw();
    } else identify(p);
  };
  return {
    show(params) {
      active = true;
      const selected = params.get('county') || county.value;
      const config = summary.parcel_map;
      service = config?.service;
      basemap = config?.basemap;
      layers = Object.fromEntries(Object.entries(config?.counties || {}).map(([k, v]) => [k, v.layer]));
      centers = Object.fromEntries(Object.entries(config?.counties || {}).map(([k, v]) => [k, v.center]));
      const names = [...new Set([...summary.counties, ...Object.keys(layers)])].sort();
      county.replaceChildren(...names.map(name => new Option(name, name)));
      if (names.includes(selected)) county.value = selected;
      $('map-attribution').textContent = config?.attribution || '';
      input.disabled = !names.length;
      $('parcel-form').querySelector('button').disabled = !names.length;
      county.onchange();
      if (!names.length) identity.textContent = 'No parcels in this collection';
      const pin = params.get('pin');
      if (names.length && valid(pin)) {
        input.value = pin;
        $('parcel-form').requestSubmit();
      }
    },
    invalidate() {
      locationCache.clear();
      pinShapes.clear();
      located = [];
    },
    leave() {
      active = false;
      locator?.abort();
      cancelCountySearch();
      stopHighlights();
      selection?.abort();
      endDrag();
    },
  };
})();
