"use strict";
// 真机验证：用 main.js 里真实的两段页面脚本，直连 9222 里的豆包页面，
// 走「聚焦 → CDP 真输入 → 点发送 → 抓结果图」这条新链路。
// 用法：node doubao.web.test.cjs ["自定义提示词"]
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../cep/com.yobis.creator/main.js'), 'utf8').replace(/\r\n/g, '\n');

function grab(name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('找不到函数 ' + name);
  // 函数体里有 {"..."} 字符串，直接找到 "}\n\n" 结尾更稳
  const end = src.indexOf('\n}\n', start);
  return src.slice(start, end + 3);
}

const sandbox = {};
vm.runInNewContext(grab('doubaoFocusScript') + '\n' + grab('doubaoSubmitScript') +
  '\nthis.focus = doubaoFocusScript; this.submit = doubaoSubmitScript;', sandbox);
const focusScript = sandbox.focus();
const submitScript = sandbox.submit(0, 180000);

const PROMPT = process.argv[2] || '画一张汽车LED车灯产品海报，黑色背景，红色光效，极简构图';

(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const target = list.find(t => t.type === 'page' && /doubao\.com\/chat/.test(t.url || ''));
  if (!target) { console.log('FAIL 没有豆包对话页'); process.exit(1); }
  console.log('页面:', target.url);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const call = (method, params) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error(method + ' 超时')); } }, 240000);
  });
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    }
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('WS 连接失败')); });

  const evaluate = async (expression, awaitPromise) => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: !!awaitPromise });
    if (r.exceptionDetails) return { ok: false, error: '页面异常: ' + r.exceptionDetails.text };
    return r.result ? r.result.value : undefined;
  };

  // 1. 聚焦（清空残留）
  const focus = await evaluate(focusScript);
  console.log('1) 聚焦:', JSON.stringify(focus));
  if (!focus || !focus.ok) { console.log('FAIL 聚焦失败'); process.exit(1); }

  // 2. CDP 真输入（面板里由 cdpCommands 发同一条命令）
  await call('Input.insertText', { text: PROMPT });
  await new Promise(r => setTimeout(r, 500));
  const check = await evaluate(`(function(){
    var ed=document.querySelector('.ProseMirror')||document.querySelector('[contenteditable="true"]');
    var b=document.querySelector('[data-testid="chat_input_send_button"]');
    return JSON.stringify({text:(ed.innerText||'').trim().slice(0,50),sendDisabled:b?b.disabled:'no-btn'});
  })()`);
  console.log('2) 输入后:', check);
  if (JSON.parse(check).sendDisabled !== false) { console.log('FAIL 发送按钮仍不可点'); process.exit(1); }

  // 3. 发送 + 等图
  const t0 = Date.now();
  const result = await evaluate(submitScript, true);
  const used = ((Date.now() - t0) / 1000).toFixed(1);
  console.log('3) 结果(' + used + 's):', JSON.stringify(result).slice(0, 400));

  if (!result || !result.ok || !result.images || !result.images.length) {
    console.log('FAIL 豆包网页版链路仍然不通');
    ws.close(); process.exit(1);
  }
  console.log('PASS 抓到 ' + result.images.length + ' 张结果图，首张域名：' + new URL(result.images[0]).host);
  ws.close();
  process.exit(0);
})().catch(e => { console.log('FAIL ' + e.message); process.exit(1); });
