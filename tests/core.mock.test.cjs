"use strict";
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
let inModal = false;
let disposed = 0;
const sourceDocument = { id: 7, width: 100, height: 80, selection: { bounds: { left: 10, top: 20, right: 60, bottom: 70 } } };
const otherDocument = { id: 8, width: 200, height: 150 };
const imageData = { dispose() { disposed++; } };
const psMock = {
  app: { documents: [sourceDocument, otherDocument], activeDocument: sourceDocument },
  core: { async executeAsModal(fn) { assert.equal(inModal, false); inModal = true; try { return await fn(); } finally { inModal = false; } } },
  imaging: {
    async getSelection(options) { assert.equal(inModal, true); assert.equal(options.documentID, 7); return { imageData, sourceBounds: { left: 10, top: 20, right: 60, bottom: 70 } }; },
    async getPixels(options) { assert.equal(options.documentID, 7); assert.equal(options.colorSpace, 'RGB'); return { imageData }; },
    async encodeImageData(options) { assert.equal(options.base64, true); return 'cmVmZXJlbmNl'; }
  }
};
const sandbox = { module: { exports: {} }, require: name => name === 'photoshop' ? psMock : { storage: { localFileSystem: {} } }, URL, AbortController, setTimeout, clearTimeout, fetch, atob, Uint8Array, console };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../uxp/index.js'), 'utf8'), sandbox);
const { validateConfig, buildPayload, requestImages, clipBounds, layerDescriptions, findDocument, capture, assertFreshResults, resolveSize, dimensionsForRatio } = sandbox.module.exports;
const plain = value => JSON.parse(JSON.stringify(value));
const config = validateConfig({ base: 'http://127.0.0.1:8200/v1/', key: 'user-api-key', size: 'auto', count: '2' });
assert.equal(config.base, 'http://127.0.0.1:8200/v1');
assert.equal(config.key, 'user-api-key');
assert.equal(buildPayload(config, '测试图像', undefined, 2).n, 2);
assert.equal(buildPayload(config, '测试图像', undefined, 1).size, undefined);
const edit = buildPayload({ ...config, size: '1024x1024' }, '局部编辑', ['aGVsbG8='], 1);
assert.deepEqual(plain(edit.images), ['aGVsbG8=']);
assert.equal(edit.size, '1024x1024');
assert.throws(() => validateConfig({ base: 'http://example.com/v1', key: 'x', size: 'auto', count: '1' }), /HTTPS/);
assert.throws(() => validateConfig({ base: 'https://example.com/v1', key: '', size: 'auto', count: '1' }), /API Key/);
assert.throws(() => buildPayload(config, 'x', undefined, 5), /1–4/);
assert.deepEqual(plain(clipBounds({ left: -5, top: 3, right: 70.2, bottom: 55.2 }, 60, 50)), { left: 0, top: 3, right: 60, bottom: 50 });
assert.throws(() => clipBounds(null, 100, 100), /选区/);
assert.deepEqual(layerDescriptions(2, [' 背景 ', '主体']), ['背景', '主体']);
assert.throws(() => layerDescriptions(2, ['背景', '']), /每一层/);
assert.throws(() => layerDescriptions(11, []), /1–10/);
// A response that merely echoes the uploaded reference must never be placed.
assert.throws(() => assertFreshResults(['QUJD'], ['QUJD']), /上传的原图/);
assert.throws(() => assertFreshResults(['data:image/png;base64,QUJD'], ['QUJD']), /上传的原图/);
assert.throws(() => assertFreshResults(['QUJD', 'QUJD'], []), /重复/);
assert.throws(() => assertFreshResults([''], []), /空图片/);
assert.doesNotThrow(() => assertFreshResults(['QUJD', 'REVG'], ['R0hJ']));

// 比例与自定义尺寸
const ratioCases = [
  ['ratio:1:1', 1536, 1536],
  ['ratio:3:2', 1536, 1024],
  ['ratio:2:3', 1024, 1536],
  ['ratio:3:4', 1152, 1536],
  ['ratio:4:3', 1536, 1152],
  ['ratio:9:16', 864, 1536],
  ['ratio:16:9', 1536, 864],
  ['ratio:9:21', 624, 1456],
  ['ratio:21:9', 1456, 624],
];
for (const [mode, expectW, expectH] of ratioCases) {
  const resolved = resolveSize({ size: mode });
  assert.equal(resolved.size, `${expectW}x${expectH}`, `比例 ${mode} 生成尺寸不符`);
  assert.equal(expectW % 16, 0, `${mode} 宽须为 16 的倍数`);
  assert.equal(expectH % 16, 0, `${mode} 高须为 16 的倍数`);
}
assert.equal(resolveSize({ size: 'custom-pixels', pixelWidth: '1200', pixelHeight: '1600' }).size, '1200x1600');
assert.equal(resolveSize({ size: 'custom-pixels', pixelWidth: '1201', pixelHeight: '1603' }).size, '1201x1603');
// 客户端上限：单边 8192、总像素 16,000,000（4000×4000 正好等于上限，仍应放行）
assert.equal(resolveSize({ size: 'custom-pixels', pixelWidth: '4000', pixelHeight: '4000' }).size, '4000x4000');
assert.throws(() => resolveSize({ size: 'custom-pixels', pixelWidth: '4096', pixelHeight: '4096' }), /尺寸无效/);
assert.equal(resolveSize({ size: 'custom-ratio', ratioWidth: '4', ratioHeight: '5', ratioLongEdge: '1536' }).size, '1216x1520');
assert.equal(resolveSize({ size: 'auto' }).size, 'auto');
assert.equal(resolveSize({ size: '1024x1536' }).size, '1024x1536');
assert.throws(() => resolveSize({ size: 'ratio:5:1' }), /不支持的预设比例/);
assert.throws(() => resolveSize({ size: 'custom-pixels', pixelWidth: '0', pixelHeight: '10' }), /正整数/);
assert.throws(() => resolveSize({ size: 'custom-pixels', pixelWidth: '8193', pixelHeight: '10' }), /尺寸无效/);
assert.throws(() => dimensionsForRatio(1, 5, 1024), /1:3/);
assert.throws(() => resolveSize({ size: 'custom-ratio', ratioWidth: '5', ratioHeight: '1', ratioLongEdge: '1024' }), /1:3/);
(async () => {
  const snapshot = await capture('edit');
  assert.equal(snapshot.documentID, 7);
  assert.equal(snapshot.images.length, 2);
  assert.equal(snapshot.mask, imageData);
  assert.equal(disposed, 2);
  psMock.app.activeDocument = otherDocument;
  assert.equal(findDocument(snapshot), sourceDocument);
  sourceDocument.width = 101;
  assert.throws(() => findDocument(snapshot), /画布尺寸/);
  sourceDocument.width = 100;
  psMock.app.documents = [otherDocument];
  assert.throws(() => findDocument(snapshot), /关闭/);
  psMock.app.documents = [sourceDocument, otherDocument];
  snapshot.mask.dispose();
  let captured;
  const generated = await requestImages(config, '花瓶', undefined, 2, async (url, options) => {
    assert.equal(inModal, false, '网络请求不得处于 modal 内');
    captured = { url, options };
    return { ok: true, json: async () => ({ data: [{ b64_json: 'YQ==' }, { b64_json: 'Yg==' }] }) };
  });
  assert.equal(captured.url, config.base + '/images/generations');
  assert.equal(captured.options.redirect, 'error');
  assert.equal(captured.options.headers.Authorization, 'Bearer user-api-key');
  assert.match(captured.options.headers['X-Yobis-Session'], /^yobis-[0-9a-f]{24}$/);
  assert.equal(JSON.parse(captured.options.body).n, 2);
  assert.deepEqual(generated, ['YQ==', 'Yg==']);
  let editUrl;
  await requestImages(config, '局部编辑', ['YQ=='], 1, async (url) => {
    editUrl = url;
    return { ok: true, json: async () => ({ data: [{ b64_json: 'Yw==' }] }) };
  });
  assert.equal(editUrl, config.base + '/images/edits');
  await assert.rejects(requestImages(config, 'x', undefined, 1, async () => ({ ok: false, status: 401 })), /HTTP 401/);
  await assert.rejects(requestImages(config, 'x', undefined, 2, async () => ({ ok: true, json: async () => ({ data: [{ b64_json: 'YQ==' }] }) })), /完整 b64_json/);
  console.log('核心 mock 测试通过：URL/API Key 校验、请求路由、JSON payload、图片数量、选区边界与分层描述。');
})().catch(error => { console.error(error); process.exitCode = 1; });
