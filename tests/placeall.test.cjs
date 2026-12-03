"use strict";
// 「返回几张全部置入」裁剪逻辑单测：抽 fitRequestedCount + PLACE_ALL_MAX，log 打桩。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../cep/com.yobis.creator/main.js'), 'utf8').replace(/\r\n/g, '\n');

function grab(name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '找不到 ' + name);
  const end = src.indexOf('\n}\n', start);
  assert.ok(end > start, name + ' 结尾未找到');
  return src.slice(start, end + 3);
}

const logs = [];
const sandbox = { log: (m, c) => logs.push({ m, c }) };
vm.runInNewContext(
  'var PLACE_ALL_MAX = ' + /var PLACE_ALL_MAX = (\d+);/.exec(src)[1] + ';\n' +
  grab('fitRequestedCount') + '\nthis.fit = fitRequestedCount; this.max = PLACE_ALL_MAX;',
  sandbox
);
const { fit, max } = sandbox;

assert.equal(max, 8, '单次上限应为 8 张');

const imgs = n => Array.from({ length: n }, (_, i) => 'img' + i);

// 关闭：严格按请求张数裁剪，少给要如实报 missing
let r = fit(imgs(3), 2, false);
assert.equal(r.images.length, 2);
assert.equal(r.missing, 0);
r = fit(imgs(1), 3, false);
assert.equal(r.images.length, 1);
assert.equal(r.missing, 2, '少返回张数应记 missing');
r = fit(imgs(5), 9, false);
assert.equal(r.images.length, 4, '请求张数上限 4');
assert.equal(r.requested, 4);

// 开启：返回多少放多少，不看请求张数
r = fit(imgs(4), 1, true);
assert.equal(r.images.length, 4);
assert.equal(r.missing, 0);
r = fit(imgs(2), 4, true);
assert.equal(r.images.length, 2, '返回少于请求时也不能凭空补图');

// 上限保护
logs.length = 0;
r = fit(imgs(12), 1, true);
assert.equal(r.images.length, 8, '超过上限只取前 8 张');
assert.equal(r.missing, 0);
assert.equal(logs.length, 1, '截断时应提示一次');
assert.match(logs[0].m, /12 张.*8 张/);

// 顺序必须保持：置入顺序 = 返回顺序
assert.deepEqual(fit(imgs(3), 1, true).images, ['img0', 'img1', 'img2']);

// 静态检查：两个面板都接了开关，豆包取图也认开关
assert.equal((src.match(/fitRequestedCount\(images, count, placeAllEnabled\(\)\)/g) || []).length, 2, '两个面板都要传开关');
assert.ok(/var want = placeAllEnabled\(\) \? PLACE_ALL_MAX/.test(src), '豆包取图应认开关');
assert.ok(/bindPlaceAllToggles\(\)/.test(src), '应绑定开关事件');
assert.ok(/localStorage\.setItem\(PLACE_ALL_KEY/.test(src), '开关状态应持久化');

console.log('全部置入测试通过：裁剪/上限/顺序/两面板接线/持久化 全 PASS');
