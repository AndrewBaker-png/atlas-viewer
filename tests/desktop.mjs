// Exercise the actual WebView2 desktop window with an isolated WebView profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';


const root = process.cwd();
const collection = process.env.ATLAS_TEST_COLLECTION;
assert.ok(collection, 'Use tests/run.ps1 to create an isolated collection.');
const cache = path.join(path.dirname(collection), 'profile');
delete process.env.ATLAS_EDITOR_ROOT;
delete process.env.ATLAS_PARCEL_MAP;
const reserve = createServer();
reserve.listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = reserve.address().port;
await new Promise((resolve) => reserve.close(resolve));
const proc = spawn(path.join(root, 'target/release/atlas-viewer.exe'), ['--collection', collection, '--cache', cache], {
  cwd: root,
  windowsHide: true,
  stdio: ['ignore', 'ignore', 'pipe'],
  env: {
    ...process.env, LOCALAPPDATA: cache,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      '--remote-debugging-address=127.0.0.1 --remote-debugging-port=' + port,
  },
});
let diagnostics = '';
proc.stderr.on('data', (chunk) => (diagnostics += chunk));
const exit = once(proc, 'exit');
let socket;
try {
  let target;
  for (let n = 0; n < 150 && !target; n++) {
    assert.equal(proc.exitCode, null, 'Native window exited. ' + diagnostics);
    try {
      const tabs = await fetch('http://127.0.0.1:' + port + '/json/list').then((r) => r.json());
      target = tabs.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1:'));
    } catch {}
    if (!target) await delay(200);
  }
  assert.ok(target, 'The test WebView did not start. ' + diagnostics);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, 'open');
  const pending = new Map(),
    exceptions = [];
  let seq = 0;
  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(Error(msg.error.message));
      else resolve(msg.result);
    }
    if (msg.method === 'Runtime.exceptionThrown')
      exceptions.push(
        msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text,
      );
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      pending.set(++seq, { resolve, reject });
      socket.send(JSON.stringify({ id: seq, method, params }));
    });
  const evaluate = async (expression) => {
    const v = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (v.exceptionDetails)
      throw Error(v.exceptionDetails.exception?.description || v.exceptionDetails.text);
    return v.result.value;
  };
  const until = async (expression, label, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await evaluate(expression)) return;
      await delay(100);
    }
    throw Error(
      label +
        ' timed out. ' +
        (await evaluate("document.getElementById('error')?.textContent")) +
        ' ' +
        exceptions.join('\n') + ' ' + await evaluate("document.body.innerText.slice(-600)"),
    );
  };
  await send('Runtime.enable');
  const click = (sel) => evaluate('document.querySelector(' + JSON.stringify(sel) + ').click()');
  await until("document.querySelectorAll('.document-row').length>0", 'Documents');

  assert.equal(await evaluate("document.querySelector('.brand-title').textContent"),'Atlas Viewer');
  assert.equal(await evaluate("request('status').then(r => r.run)"), 'example-run');
  await evaluate("setTheme('dark')");
  await send('Emulation.setDeviceMetricsOverride', {width: 1380, height: 880, deviceScaleFactor: 1, mobile: false});
  await click('#nav-traverse');
  await until("document.querySelector('.tr-item')", 'Worksheet queue');
  await click('.tr-item');
  await until("$('tr-text')?.value.includes('Fictional') && document.querySelector('.tr-preview img')?.naturalWidth", 'Source and OCR');
  const calls = 'N   80.00 ft\nE  120.00 ft\nS   80.00 ft\nW  120.00 ft';
  const enter = (sel, value, event = 'input') => evaluate(`(() => {
    const el=document.querySelector(${JSON.stringify(sel)});
    el.value=${JSON.stringify(value)};
    el.dispatchEvent(new Event('${event}'));
  })()`);
  await enter('#tr-calls', calls);
  await evaluate('showWorksheetDrafts()');
  await until("$('worksheet-dialog')?.open", 'Unsaved draft guard');
  await click('#worksheet-dialog button');
  await click('#nav-documents');
  await until("document.querySelector('.document-row')", 'Leave draft');
  await click('#nav-traverse');
  await until("document.querySelector('.tr-item')?.textContent.includes('Unsaved draft')", 'Resume draft');
  await click('.tr-item');
  await until("$('tr-calls')", 'Recovered worksheet');
  assert.equal(await evaluate("$('tr-calls').value"), calls);
  await enter('.tr-editor select', 'Completed', 'change');
  await click('.tr-save');
  await until("document.querySelector('.tr-editor')?.innerText.includes('revision 1')", 'Save worksheet');
  await click('#nav-traverse');
  await until("document.querySelector('.tr-tag')?.textContent==='Completed'", 'Ready for GIS');
  await click('.tr-item');
  await until("document.querySelector('.tr-preview img')?.naturalWidth", 'Reopen saved page');
  assert.equal(await evaluate("$('tr-calls').value"), calls);
  if (process.argv.includes('--screenshot')) {
    await evaluate("document.activeElement.blur(); document.fonts.ready.then(()=>true)");
    await delay(350);
    const shot = await send('Page.captureScreenshot', {format:'png'});
    await writeFile('docs/traverse-review.png', Buffer.from(shot.data,'base64'));
  }
  const update = (revision, replace = false) => evaluate(`(async () => {
    const {id,page,binding,text,calls}=await request('worksheet',{id:1000000001,page:1});
    return (await fetch('api/worksheet-save',{method:'POST',headers:{'Content-Type':'application/json'},
      body: JSON.stringify({id,page,binding:${replace}?'wrong-source':binding,revision:${revision},text,calls,status:'On hold'})})).status;
  })()`);
  assert.equal(await update(1, true), 409);
  assert.equal(await update(1), 200);
  assert.equal(await update(1), 409);
  await enter('#tr-calls','Preserve me');
  await click('.tr-save');
  await until("$('error').textContent.includes('changed')", 'Stale write rejected');
  assert.equal(await evaluate("$('tr-calls').value"), 'Preserve me');
  await evaluate('window.confirm=()=>true');
  await click('.tr-editor button:not(.tr-save)');
  await until("document.querySelector('.tr-editor select')?.value==='On hold'", 'Reload winning revision');
  assert.equal(await evaluate("$('tr-calls').value"), calls);
  console.log('Worksheet preview, OCR, drafts, status, reopen, conflict and discard passed.');
  await click('#nav-parcels');
  await until("document.querySelector('#parcel-county').value==='Example'",'County from catalog');
  assert.equal(await evaluate("document.querySelector('#parcel-geometry').hidden"),true);
  await evaluate("document.querySelector('#parcel-pin').value='0000000001'; document.querySelector('#parcel-form').requestSubmit()");
  await until("document.querySelector('#parcel-results').textContent.includes('Example_Plot_001.pdf')",'Offline parcel research');
  await click('#nav-wiki');
  await until("document.querySelector('#content').textContent.includes('No matching Wiki pages')",'Empty Wiki');
  await click('#nav-gis');
  await until("document.querySelector('#content').textContent.includes('No GIS sources')",'Empty GIS directory');
  await evaluate("location.hash='parcel-work&status=all'");
  await until("document.querySelector('.parcel-entry-grid')!=null",'Review grid');
  await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='Add parcel link').click()");
  await until("document.querySelectorAll('.parcel-entry-grid tbody tr').length>0",'Parcel review');
  await click('#nav-documents');
  await until("document.querySelectorAll('.document-row').length>0",'Documents');
  await evaluate("location.hash='doc=1000000001'");
  await until("document.querySelector('#reader').checkVisibility() && document.querySelector('.doc-image')?.naturalWidth>0",'Document preview');
  const checks = await evaluate(`(async () => {
    const get=async route=>{const r=await fetch('api/'+route);if(!r.ok)throw Error(await r.text());return r.json()};
    const status=await get('status'), maps=await get('maps'), ocr=await get('ocr-search?q=fictional');
    const id=maps.items[0].id;
    const image=await fetch('media/sheet/'+id);
    return [status.documents,status.maps,status.editor,ocr.items.length,image.headers.get('content-type')];
  })()`);
  assert.deepEqual(checks, [1,1,false,1,'image/png']);
  assert.deepEqual(exceptions, []);
  console.log('Desktop navigation, local parcel lookup, document rendering, map streaming, OCR search and source branding passed.');
} finally {
  socket?.close();
  proc.kill();
  await exit;
}
