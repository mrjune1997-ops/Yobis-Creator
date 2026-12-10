"use strict";
// 尺寸控制点（画布框 + 控制点 + 预设点选）的静态 + 行为验证。
// 重点：切换渠道 / 模型 / 清晰度 / 尺寸模式后，控制点位置、预设选中态、
// 尺寸读数必须同步，且回切后与之前完全一致。
// 用法：node size-pad.test.cjs
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DIR = path.join(__dirname, '../cep/com.yobis.creator');
const SRC_PATH = path.join(DIR, 'main.js');
const src = fs.readFileSync(SRC_PATH, 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(DIR, 'style.css'), 'utf8');

function grab(name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('找不到函数 ' + name);
  const end = src.indexOf('\n}\n', start);
  if (end < 0) throw new Error('函数 ' + name + ' 没有找到结尾');
  return src.slice(start, end + 3);
}
function grabVar(name) {
  const start = src.indexOf('var ' + name + ' = ');
  if (start < 0) throw new Error('找不到变量 ' + name);
  return src.slice(start, src.indexOf(';\n', start) + 2);
}

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

// ---- 极简 DOM stub：只需要 select / option / 尺寸读数这几个能力 ----
function makeEl(id) {
  return {
    id: id, value: '', textContent: '', hidden: false, className: '', innerHTML: '',
    style: {}, children: [], attrs: {}, listeners: {},
    get options() { return this._opts || []; },
    setAttribute: function (k, v) { this.attrs[k] = v; },
    getAttribute: function (k) { return this.attrs[k]; },
    appendChild: function (c) { this.children.push(c); return c; },
    addEventListener: function (ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); },
    removeEventListener: function () {},
    setPointerCapture: function () {}, releasePointerCapture: function () {},
    querySelectorAll: function (sel) {
      if (sel === '[data-size-value]') {
        return this.children.filter(function (c) { return c.getAttribute('data-size-value') !== undefined; });
      }
      return this.children;
    },
    getBoundingClientRect: function () { return { width: 100, height: 100, left: 0, top: 0 }; },
    clientWidth: 260, clientHeight: 128
  };
}

const SIZE_OPTIONS = ['auto', 'ratio:source', 'ratio:1:1', 'ratio:3:2', 'ratio:2:3', 'ratio:3:4',
  'ratio:4:3', 'ratio:9:16', 'ratio:16:9', 'ratio:9:21', 'ratio:21:9', 'custom-pixels', 'custom-ratio'];

const nodes = {};
['size', 'qualityTier', 'pixelWidth', 'pixelHeight', 'ratioWidth', 'ratioHeight',
  'sizePadStage', 'sizePadBox', 'sizePadPresets', 'sizePadReadout',
  'customPixels', 'customRatio', 'sizeSummary'].forEach(function (id) { nodes[id] = makeEl(id); });
nodes.size._opts = SIZE_OPTIONS.map(function (v) { return { value: v }; });

const sandbox = {
  window: { addEventListener: function () {} },
  document: { createElement: function () { return makeEl('x'); } },
  $: function (id) { return nodes[id] || null; },
  console: console,
  genReferences: [], wsReferences: [], sourceDocRatio: null,
  MAX_EDGE: 4096, MAX_PIXELS: 16777216
};

const code = grabVar('SIZE_PAD_PRESETS') + grabVar('SIZE_PAD_HANDLES') + '\n' +
  ['gcd', 'validateDimensions', 'parseDimension', 'dimensionsForRatio', 'ratioLabel',
    'activeTierEdge', 'resolveSize', 'refreshSizeSummary', 'approxRatio', 'sizePadConfig',
    'sizePadRatio', 'syncSizePad', 'applySizePadRatio', 'initSizePad'].map(grab).join('\n') +
  '\nthis.api={syncSizePad:syncSizePad,sizePadRatio:sizePadRatio,applySizePadRatio:applySizePadRatio,' +
  'initSizePad:initSizePad,approxRatio:approxRatio,refreshSizeSummary:refreshSizeSummary};';
vm.runInNewContext(code, sandbox);
const api = sandbox.api;

const cfg = {
  size: 'size', tier: 'qualityTier', pxW: 'pixelWidth', pxH: 'pixelHeight',
  rW: 'ratioWidth', rH: 'ratioHeight',
  refs: function () { return sandbox.genReferences; },
  tierEdge: function () { return Number(nodes.qualityTier.value) || 2048; },
  refresh: function () { api.refreshSizeSummary(); }
};

function snapshot() {
  const on = nodes.sizePadPresets.children
    .filter(function (c) { return c.className.indexOf('on') >= 0; })
    .map(function (c) { return c.getAttribute('data-size-value'); });
  return {
    w: nodes.sizePadBox.style.width,
    h: nodes.sizePadBox.style.height,
    cls: nodes.sizePadBox.className,
    on: on.join(','),
    readout: nodes.sizePadReadout.textContent
  };
}
function setMode(mode) { nodes.size.value = mode; api.refreshSizeSummary(); }
function setTier(edge) { nodes.qualityTier.value = String(edge); api.refreshSizeSummary(); }

console.log('== 1. 结构与接线 ==');
check('main.js 有 syncSizePad', /function syncSizePad\(scope\)/.test(src));
check('main.js 有 initSizePad', /function initSizePad\(scope\)/.test(src));
check('main.js 有 applySizePadRatio', /function applySizePadRatio\(cfg, ratio\)/.test(src));
check('文生图入口已初始化', /initSizePad\("gen"\)/.test(src));
check('工坊入口已初始化', /initSizePad\("ws"\)/.test(src));
check('refreshSizeSummary 末尾同步控制点',
  /function refreshSizeSummary\(\)[\s\S]{0,460}syncSizePad\("gen"\)\;\s*\n\}/.test(src));
check('wsRefreshSizeSummary 末尾同步控制点',
  /function wsRefreshSizeSummary\(\)[\s\S]{0,520}syncSizePad\("ws"\)\;\s*\n\}/.test(src));
check('工坊「原图比例」现场量画布',
  /\$\("wsSize"\)\.value === "ratio:source"\) refreshSourceRatio\(wsRefreshSizeSummary\)/.test(src));
check('8 个控制点', /var SIZE_PAD_HANDLES = \["nw", "n", "ne", "e", "se", "s", "sw", "w"\]/.test(src));
['sizePadStage', 'sizePadBox', 'sizePadPresets', 'sizePadReadout',
  'wsSizePadStage', 'wsSizePadBox', 'wsSizePadPresets', 'wsSizePadReadout'].forEach(function (id) {
  check('index.html 有 ' + id, new RegExp('id="' + id + '"').test(html));
});
check('CSS 有画布框', /\.size-pad-box \{/.test(css));
check('CSS 有控制点', /\.size-handle \{/.test(css));
check('CSS 中性态隐藏控制点', /\.size-pad-box\.is-auto \.size-handle \{ display: none; \}/.test(css));
check('CSS 有预设选中态', /\.size-chip\.on \{/.test(css));

console.log('\n== 2. 初始化 ==');
api.initSizePad('gen');
check('生成 8 个控制点',
  nodes.sizePadBox.children.filter(function (c) { return c.className === 'size-handle'; }).length === 8);
check('生成 11 个预设', nodes.sizePadPresets.children.length === 11);
check('重复初始化不叠加', (function () {
  api.initSizePad('gen');
  return nodes.sizePadPresets.children.length === 11 &&
    nodes.sizePadBox.children.filter(function (c) { return c.className === 'size-handle'; }).length === 8;
})());

console.log('\n== 3. 切换尺寸模式：位置 / 选中态 / 读数同步 ==');
setMode('auto');
let s = snapshot();
check('auto 显示中性占位', s.cls.indexOf('is-auto') >= 0);
check('auto 选中「自动」', s.on === 'auto');
check('auto 读数说明由服务决定', /自动/.test(s.readout));

setMode('ratio:1:1');
s = snapshot();
check('1:1 退出中性态', s.cls.indexOf('is-auto') < 0);
check('1:1 选中态正确', s.on === 'ratio:1:1');
check('1:1 框为正方形', parseInt(s.w, 10) === parseInt(s.h, 10));
check('1:1 读数含像素', /1:1 · \d+×\d+ px/.test(s.readout));

setMode('ratio:16:9');
const wide = snapshot();
check('16:9 框宽大于高', parseInt(wide.w, 10) > parseInt(wide.h, 10));
check('16:9 选中态正确', wide.on === 'ratio:16:9');
check('16:9 读数 2048×1152', /16:9 · 2048×1152 px/.test(wide.readout));

setMode('ratio:9:16');
const tall = snapshot();
check('9:16 框高大于宽', parseInt(tall.h, 10) > parseInt(tall.w, 10));
check('9:16 选中态正确', tall.on === 'ratio:9:16');

console.log('\n== 4. 原图比例：缺少来源时中性，有来源后同步 ==');
sandbox.sourceDocRatio = null;
sandbox.genReferences = [];
setMode('ratio:source');
s = snapshot();
check('无画布无参考图时为中性态', s.cls.indexOf('is-auto') >= 0);
check('无来源时读数提示等待', /等待/.test(s.readout));
sandbox.sourceDocRatio = { width: 1200, height: 900 };
api.refreshSizeSummary();
s = snapshot();
check('有画布后退出中性态', s.cls.indexOf('is-auto') < 0);
check('有画布后按 4:3 渲染', /4:3/.test(s.readout));
sandbox.genReferences = [{ width: 800, height: 800 }];
sandbox.sourceDocRatio = null;
api.refreshSizeSummary();
s = snapshot();
check('无画布时回退到参考图比例', /1:1/.test(s.readout));

console.log('\n== 5. 切换清晰度：比例与选中态不变，读数更新 ==');
setMode('ratio:16:9');
setTier(1024);
const at1k = snapshot();
check('1K 读数 1024×576', /1024×576/.test(at1k.readout));
check('1K 比例不变', at1k.w === wide.w && at1k.h === wide.h);
check('1K 选中态不变', at1k.on === 'ratio:16:9');
setTier(4096);
const at4k = snapshot();
check('4K 读数 4096×2304', /4096×2304/.test(at4k.readout));
check('4K 比例不变', at4k.w === wide.w && at4k.h === wide.h);
setTier(2048);
const back = snapshot();
check('回切 2K 与最初完全一致',
  back.w === wide.w && back.h === wide.h && back.on === wide.on && back.readout === wide.readout);

console.log('\n== 6. 拖控制点 / 点预设写回 select ==');
api.applySizePadRatio(cfg, { w: 16, h: 9 });
check('命中预设时写回预设项', nodes.size.value === 'ratio:16:9');
api.applySizePadRatio(cfg, { w: 7, h: 3 });
check('非预设写回 custom-ratio', nodes.size.value === 'custom-ratio');
check('非预设写入比例宽', nodes.ratioWidth.value === '7');
check('非预设写入比例高', nodes.ratioHeight.value === '3');
api.applySizePadRatio(cfg, { w: 1, h: 1 });
check('回到 1:1 命中预设', nodes.size.value === 'ratio:1:1');

console.log('\n== 7. 比例收敛（避免拖出无法使用的值）==');
[[16, 9, '16:9'], [3840, 2160, '16:9'], [1, 1.6, '5:8'], [0.5, 1, '1:2']].forEach(function (item) {
  const r = api.approxRatio(item[0], item[1]);
  check(item[0] + ':' + item[1] + ' → ' + item[2], r.w + ':' + r.h === item[2], '实际 ' + r.w + ':' + r.h);
});
const big = api.approxRatio(1000, 3);
check('收敛后分母不超过 32', big.h <= 32 && big.w <= 64, '实际 ' + big.w + ':' + big.h);

console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
