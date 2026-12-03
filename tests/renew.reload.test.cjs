"use strict";
// 续期「自动换发」判定与刷页重试的单测：
// 只抽 renewFmtExp / renewExpDecision 两个纯函数，不加载整个面板。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../cep/com.yobis.creator/main.js'), 'utf8').replace(/\r\n/g, '\n');

function grab(name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '找不到函数 ' + name);
  const end = src.indexOf('\n}\n', start);
  assert.ok(end > start, '函数 ' + name + ' 结尾未找到');
  return src.slice(start, end + 3);
}

const sandbox = {};
vm.runInNewContext(grab('renewFmtExp') + '\n' + grab('renewExpDecision') +
  '\nthis.renewFmtExp = renewFmtExp; this.renewExpDecision = renewExpDecision;', sandbox);
const { renewFmtExp, renewExpDecision } = sandbox;

// 有效期确实往后走 —— 正常换发
assert.equal(renewExpDecision(1000, 2000, 1700000000000, false), 'ok');
// 同一张、已过期、还没重试过 —— 应该刷页重试
assert.equal(renewExpDecision(1000, 1000, 1700000000000, false), 'reload');
// 同一张、已过期、已经重试过 —— 别再循环，报错让用户重登
assert.equal(renewExpDecision(1000, 1000, 1700000000000, true), 'fail');
// 同一张、还没到期 —— 浏览器没有换发动力，直接报错（不刷页，刷了也没用）
const future = 1800000000;
assert.equal(renewExpDecision(future, future, 1700000000000, false), 'fail');
assert.equal(renewExpDecision(future, future, 1700000000000, true), 'fail');
// 没有基线 / 服务没回有效期 —— 不误判为失败
assert.equal(renewExpDecision(0, 2000, 1700000000000, false), 'ok');
assert.equal(renewExpDecision(1000, 0, 1700000000000, false), 'ok');

// 时间格式化用于报错文案
assert.equal(renewFmtExp(0), '未知');
assert.match(renewFmtExp(1794465308), /^2026-11-12 \d{2}:\d{2}$/);

// 静态检查：刷页走真实 CDP Page.reload，且清缓存（否则拿到的还是旧页面缓存）
assert.ok(src.includes('"Page.reload"'), '缺少 Page.reload 调用');
assert.ok(src.includes('ignoreCache: true'), 'Page.reload 应忽略缓存');
assert.ok(/function cdpReloadPage\(/.test(src), '缺少 cdpReloadPage');
// 重试只允许一次，避免无限刷页
assert.ok(/if \(expired && !retried\)|verdict === "reload"/.test(src), '缺少重试闸门');

console.log('续期自动换发测试通过：换发判定 8 组、时间格式化、Page.reload 静态检查。');
