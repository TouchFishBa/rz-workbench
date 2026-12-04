'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { app } = require('electron');
const { registerBrowserProtocol, runBrowserProbe, runImageProbe } = require('../electron/engineering-browser');

registerBrowserProtocol();
app.on('window-all-closed', () => {}); // The fixture runs successive hidden probes.

app.whenReady().then(async () => {
  const html = Buffer.from(`<!doctype html>
    <meta charset="utf-8">
    <style>body { margin: 1rem; } input { display: block; margin-bottom: 12px; }</style>
    <p id="status">原始文本</p>
    <script>document.querySelector('#status').textContent = 'script ran';</script>
    <input id="name" value="first">
    <input type="checkbox" id="agree">
    <input id="limited" maxlength="2">
    <p id="long">${'x'.repeat(4097)}</p>
    <label id="file-label" for="file">Choose file</label><input id="file" type="file">
    <a id="navigate" href="https://example.invalid/">external</a>`);
  const candidate = { revision: 1, candidateId: 'fixture', files: [
    { path: 'index.html', bytes: html, sha256: createHash('sha256').update(html).digest('hex') },
  ] };
  const result = await runBrowserProbe(candidate, { entry: 'index.html', steps: [
    { action: 'text', selector: '#status' },
    { action: 'fill', selector: '#name', value: '新文字' },
    { action: 'value', selector: '#name' },
    { action: 'click', selector: '#agree' },
    { action: 'text', selector: '#agree:checked' },
    { action: 'click', selector: '#navigate' },
    { action: 'text', selector: '#status' },
    { action: 'fill', selector: '#limited', value: 'abcdef' },
    { action: 'text', selector: '#long' },
    { action: 'click', selector: '#file-label' },
    { action: 'fill', selector: '#name', value: '' },
    { action: 'value', selector: '#name' },
  ] });
  assert.equal(result.backend, 'electron-chromium');
  assert.deepEqual(result.observations, [
    { ok: true, value: '原始文本' }, { ok: true }, { ok: true, value: '新文字' },
    { ok: true }, { ok: true, value: '' }, { ok: true }, { ok: true, value: '原始文本' },
    { ok: false, detail: '表单未接受完整的输入值' }, { ok: false, detail: '元素值超过探测上限' },
    { ok: false, detail: '探测不支持打开系统选择器' }, { ok: true }, { ok: true, value: '' },
  ]);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kZ0sAAAAASUVORK5CYII=', 'base64');
  const iconHeader = Buffer.from('00000100010001010000010020000000000016000000', 'hex');
  iconHeader.writeUInt32LE(png.length, 14);
  const imageCandidate = { files: [
    { path: 'images/像素.png', bytes: png },
    { path: 'images/icon.ico', bytes: Buffer.concat([iconHeader, png]) },
    { path: 'images/corrupt.png', bytes: png.subarray(0, 24) },
    { path: 'images/script.svg', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>') },
    { path: 'index.html', bytes: html },
  ] };
  const images = await runImageProbe(imageCandidate, [
    'images/像素.png', 'images/icon.ico', 'images/corrupt.png', 'images/script.svg', 'images/missing.png', '../forbidden.png',
  ]);
  assert.equal(images.backend, 'electron-chromium');
  assert.deepEqual(images.observations.slice(0, 2), [{ ok: true, width: 1, height: 1 }, { ok: true, width: 1, height: 1 }]);
  for (const observation of images.observations.slice(2)) {
    assert.equal(observation.ok, false);
    assert.equal(typeof observation.detail, 'string');
  }
  assert.equal(images.observations.length, 6);
  process.stdout.write('Electron browser and image probes passed.\n');
  app.exit(0);
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
