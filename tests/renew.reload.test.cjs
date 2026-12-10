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
vm.runInNewContext(grab('renewFmtExp') + '\n' + grab('renewExpDecision') + '\n' + grab('chatgptLoginDiagnosis') +
  '\nthis.renewFmtExp = renewFmtExp; this.renewExpDecision = renewExpDecision; this.chatgptLoginDiagnosis = chatgptLoginDiagnosis;', sandbox);
const { renewFmtExp, renewExpDecision, chatgptLoginDiagnosis } = sandbox;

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

// ---- 登录态诊断：读不到 accessToken 时必须分清原因，不能只报「尚未登录」 ----
const nowSec = 1800000000;
const diag = (cookies) => chatgptLoginDiagnosis(cookies, nowSec);

// 从未登录：只有未登录也会种的 csrf-token
assert.equal(diag([{ domain: 'chatgpt.com', name: '__Host-next-auth.csrf-token', expires: -1 }]).code, 'never');
// 会话被服务端终止：登录痕迹还在，session-token 没了（本次真实故障就是这个）
assert.equal(diag([
  { domain: 'auth.openai.com', name: '__Host-unified_session_manifest', expires: 9999999999 },
  { domain: 'chatgpt.com', name: '_account', expires: 9999999999 },
  { domain: 'chatgpt.com', name: '__Host-next-auth.csrf-token', expires: -1 }
]).code, 'revoked');
// 凭证已过期
assert.equal(diag([{ domain: 'chatgpt.com', name: '__Secure-next-auth.session-token', expires: nowSec - 100 }]).code, 'expired');
// 凭证未过期但服务端不认
assert.equal(diag([{ domain: 'chatgpt.com', name: '__Secure-next-auth.session-token', expires: nowSec + 86400 }]).code, 'stale');
// 分片 cookie 也要认
assert.equal(diag([{ domain: 'chatgpt.com', name: '__Secure-next-auth.session-token.0', expires: nowSec + 86400 }]).code, 'stale');
// 完全没有 chatgpt/openai cookie
assert.equal(diag([{ domain: 'example.com', name: 'x', expires: 1 }]).code, 'unknown');
// 非 chatgpt 域的同名 cookie 不能误判
assert.equal(diag([{ domain: 'evil.com', name: '__Secure-next-auth.session-token', expires: nowSec + 86400 }]).code, 'unknown');
// 每种诊断都要给出可操作建议
['never', 'revoked', 'stale', 'expired', 'unknown'].forEach((code) => {
  const sample = {
    never: [{ domain: 'chatgpt.com', name: '__Host-next-auth.csrf-token', expires: -1 }],
    revoked: [{ domain: 'chatgpt.com', name: '_account', expires: 9999999999 }],
    stale: [{ domain: 'chatgpt.com', name: '__Secure-next-auth.session-token', expires: nowSec + 86400 }],
    expired: [{ domain: 'chatgpt.com', name: '__Secure-next-auth.session-token', expires: nowSec - 1 }],
    unknown: []
  }[code];
  const d = diag(sample);
  assert.equal(d.code, code);
  assert.ok(d.title && d.title.length > 0, code + ' 缺少标题');
  assert.ok(d.detail && d.detail.length > 10, code + ' 缺少可操作建议');
});

// 静态检查：诊断必须走 CDP Storage.getCookies（session-token 是 httpOnly，页面 JS 读不到）
assert.ok(src.includes('"Storage.getCookies"'), '诊断必须用 Storage.getCookies');
assert.ok(/function diagnoseChatgptLogin\(wsUrl, done\)/.test(src), '缺少 diagnoseChatgptLogin');
// 读不到凭证的失败路径必须先诊断再报错
assert.ok(/diagnoseChatgptLogin\(page\.webSocketDebuggerUrl/.test(src), '失败路径未接入诊断');
// 不再使用笼统文案
assert.ok(!src.includes('网页版浏览器尚未登录 ChatGPT（未取到 accessToken）'), '旧的笼统文案应已替换');

console.log('续期自动换发测试通过：换发判定 8 组、时间格式化、Page.reload 静态检查、登录态诊断 7 组 + 文案完整性。');
