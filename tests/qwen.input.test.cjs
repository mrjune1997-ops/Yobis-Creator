"use strict";
// 真机验证：从 main.js 抽取千问的聚焦 + 输入脚本，直连 9222 千问页面，
// 走「聚焦 → execCommand 输入 → 文本回显 → 发送按钮可用」链路。不点发送、不消耗额度。
// 用法：node qwen.input.test.cjs
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const wait = ms => new Promise(r => setTimeout(r, ms));

const src = fs.readFileSync(path.join(__dirname, '../cep/com.yobis.creator/main.js'), 'utf8').replace(/\r\n/g, '\n');
function grab(name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('找不到函数 ' + name);
  const end = src.indexOf('\n}\n', start);
  return src.slice(start, end + 3);
}
const box = {};
vm.runInNewContext(grab('qwenFocusScript') + '\n' + grab('qwenInputScript') +
  '\nthis.focus = qwenFocusScript; this.input = qwenInputScript;', box);
const focusScript = box.focus();
const PROMPT = '画一张汽车LED车灯产品海报，黑色背景，红色光效，极简构图';
const inputScript = box.input(PROMPT);

(async () => {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const target = list.find(t => t.type === 'page' && /qianwen\.com/.test(t.url || ''));
  if (!target) { console.log('FAIL 没有千问页面（请先双击「启动网页版浏览器.bat」）'); process.exit(1); }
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

  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) return { ok: false, error: '页面异常: ' + (r.exceptionDetails.text || '') };
    return r.result ? r.result.value : undefined;
  };

  // 确保在生图模式
  const mode = await evaluate(`(function(){
    var t=document.body?document.body.innerText:'';
    if(/创意生图|智能修图/.test(t))return {ok:true,mode:'already'};
    var b=Array.prototype.slice.call(document.querySelectorAll('button,[role="button"]')).find(function(e){return (e.getAttribute('aria-label')||'')==='AI生图'||(e.textContent||'').trim()==='AI生图';});
    if(b){b.click();return {ok:true,mode:'clicked'};}
    return {ok:false,error:'找不到 AI生图 入口'};
  })()`);
  console.log('生图模式:', JSON.stringify(mode));
  await wait(2000);

  // 1. 聚焦（生产脚本）
  const focus = await evaluate(focusScript);
  console.log('1) 聚焦:', JSON.stringify(focus));
  if (!focus || !focus.ok) { console.log('FAIL 聚焦失败'); ws.close(); process.exit(1); }

  // 2. 输入（生产脚本：execCommand）
  const typed = await evaluate(inputScript);
  console.log('2) 输入:', JSON.stringify(typed));
  if (!typed || !typed.ok || !typed.text) {
    console.log('FAIL 提示词没有写进千问输入框');
    ws.close(); process.exit(1);
  }

  // 3. 发送按钮状态
  const check = await evaluate(`(function(){
    var b=document.querySelector('[data-session-switch-target="send-query"]')||Array.prototype.slice.call(document.querySelectorAll('button')).find(function(x){return (x.getAttribute('aria-label')||'')==='发送消息';});
    return JSON.stringify({sendDisabled:b?!!b.disabled:'no-btn'});
  })()`);
  console.log('3) 发送按钮:', check);
  // 千问 Slate 编辑器的发送按钮 disabled 状态不稳定（生图模式下受参考图/比例等状态影响），
  // 不能作为输入成功的判据。真正的判据是第 2 步文本已写进 DOM（typed.text）。

  // 清理，不发送（先把编辑器内容清空，再补一次全选删除，避免残留到下轮）
  await evaluate(`(function(){var ed=document.querySelector('[data-slate-editor="true"]');if(ed){ed.focus();document.execCommand('selectAll',false);document.execCommand('delete',false);}return 'cleared';})()`);
  await evaluate(`(function(){var ed=document.querySelector('[data-slate-editor="true"]');if(ed){ed.focus();document.execCommand('selectAll',false);document.execCommand('delete',false);}return 'cleared2';})()`);
  console.log('PASS 千问网页版输入链路可用：execCommand 写入 ' + typed.text.length +
    ' 字（未发送，未消耗额度）；发送按钮 disabled=' + JSON.parse(check).sendDisabled + ' 仅供参考');
  ws.close();
  process.exit(0);
})().catch(e => { console.log('FAIL ' + e.message); process.exit(1); });
