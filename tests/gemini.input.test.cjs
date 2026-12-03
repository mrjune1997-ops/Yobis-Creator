"use strict";
// 真机验证：抽取 Gemini 聚焦脚本，连 9222 的 Gemini 页面，
// 走「切 /images → 聚焦 → CDP 真输入 → 文本回显」链路。不点发送、不消耗额度。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const wait = ms => new Promise(r => setTimeout(r, ms));

const src = fs.readFileSync(path.join(__dirname, '../cep/com.yobis.creator/main.js'), 'utf8').replace(/\r\n/g, '\n');
function grab(name) {
  const start = src.indexOf('function ' + name + '(');
  const end = src.indexOf('\n}\n', start);
  return src.slice(start, end + 3);
}
const box = {};
vm.runInNewContext(grab('geminiFocusScript') + '\nthis.focus = geminiFocusScript;', box);
const focusScript = box.focus();
const TEXT = '画一张汽车LED车灯产品海报';

(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const t = list.find(x => x.type === 'page' && /gemini\.google\.com/.test(x.url || ''));
  if (!t) { console.log('FAIL 没有 Gemini 页面'); process.exit(1); }
  console.log('页面:', t.url);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  let seq = 0; const p = new Map();
  const call = (m, params) => new Promise((res, rej) => {
    const id = ++seq; p.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method: m, params: params || {} }));
    setTimeout(() => { if (p.has(id)) { p.delete(id); rej(new Error(m + ' 超时')); } }, 20000);
  });
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { const q = p.get(m.id); p.delete(m.id); m.error ? q.rej(new Error(JSON.stringify(m.error))) : q.res(m.result); } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('WS')); });
  const ev = async e => { const r = await call('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) return { ok: false, error: r.exceptionDetails.text }; return r.result ? r.result.value : undefined; };

  // mode 脚本：切到 /images（与 WEB_CHANNELS.gemini_web.mode 同逻辑）
  const mode = await ev(`(function(){if(/\\/images/.test(location.pathname))return {ok:true,mode:'already'};var a=Array.prototype.slice.call(document.querySelectorAll('a')).find(function(e){return (e.getAttribute('href')||'').indexOf('/images')>=0;});if(a){a.click();return {ok:true,mode:'clicked'};}return {ok:false,error:'no /images link'};})()`);
  console.log('mode:', JSON.stringify(mode));
  await wait(3000);

  const focus = await ev(focusScript);
  console.log('focus:', JSON.stringify(focus));
  if (!focus || !focus.ok) { console.log('FAIL 聚焦失败'); ws.close(); process.exit(1); }

  await call('Input.insertText', { text: TEXT });
  await wait(800);
  const st = await ev(`(function(){
    var ed=document.querySelector('.ql-editor[contenteditable=true]')||document.querySelector('[contenteditable=true]');
    var bs=Array.prototype.slice.call(document.querySelectorAll('button'));
    var send=bs.filter(function(b){var a=(b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'');return /send|发送/i.test(a);});
    return JSON.stringify({path:location.pathname,txt:(ed&&ed.innerText||'').trim().slice(0,60),sendBtns:send.map(function(b){return {aria:b.getAttribute('aria-label')||'',testid:b.getAttribute('data-testid')||'',disabled:!!b.disabled};})});
  })()`);
  console.log('after input:', st);

  const parsed = JSON.parse(st);
  if (!parsed.txt) { console.log('FAIL 提示词没写进 Gemini 输入框'); ws.close(); process.exit(1); }

  await ev(`(function(){var ed=document.querySelector('.ql-editor[contenteditable=true]');if(ed){ed.focus();document.execCommand('selectAll',false);document.execCommand('delete',false);}return 'c';})()`);
  console.log('PASS Gemini 输入链路可用：CDP Input.insertText 写入 ' + parsed.txt.length + ' 字（未发送，未消耗额度）');
  ws.close();
  process.exit(0);
})().catch(e => { console.log('FAIL ' + e.message); process.exit(1); });
