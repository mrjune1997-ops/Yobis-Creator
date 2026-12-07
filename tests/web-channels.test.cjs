"use strict";
// 千问网页版 / Gemini 网页版渠道的静态 + 页面脚本验证（不消耗额度、不依赖登录）。
// 用法：node web-channels.test.cjs
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC_PATH = path.join(__dirname, '../cep/com.yobis.creator/main.js');
const src = fs.readFileSync(SRC_PATH, 'utf8').replace(/\r\n/g, '\n');

function grab(name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('找不到函数 ' + name);
  const end = src.indexOf('\n}\n', start);
  if (end < 0) throw new Error('函数 ' + name + ' 没有找到结尾');
  return src.slice(start, end + 3);
}

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

console.log('== 1. 全局配置/版本号 ==');
check('版本 2.7.5', /var PLUGIN_VERSION = "2\.7\.5"/.test(src));
check('BUILD 已更新', /var BUILD = "2026-12-07 11:55"/.test(src));
check('index.html 有 qwen_web option',
  /<option value="qwen_web">千问 网页版<\/option>/.test(fs.readFileSync(path.join(__dirname, '../cep/com.yobis.creator/index.html'), 'utf8')));
check('index.html 有 gemini_web option',
  /<option value="gemini_web">Gemini 网页版<\/option>/.test(fs.readFileSync(path.join(__dirname, '../cep/com.yobis.creator/index.html'), 'utf8')));

console.log('\n== 2. isWebChannel 覆盖三个网页版渠道 ==');
const sandbox = { document: {}, window: {}, console };
vm.runInNewContext(grab('isWebChannel') +
  '\nthis.isWebChannel = isWebChannel;', sandbox);
['doubao_web', 'qwen_web', 'gemini_web'].forEach(function (name) {
  check('isWebChannel(' + name + ') = true', sandbox.isWebChannel(name) === true);
});
['chatgpt', 'ark', 'qwen'].forEach(function (name) {
  check('isWebChannel(' + name + ') = false', sandbox.isWebChannel(name) === false);
});

console.log('\n== 3. providerShortLabel 中文标签 ==');
const box2 = {};
vm.runInNewContext(grab('providerShortLabel') + '\nthis.label = providerShortLabel;', box2);
check('qwen_web → 千问 网页版', box2.label('qwen_web') === '千问 网页版');
check('gemini_web → Gemini 网页版', box2.label('gemini_web') === 'Gemini 网页版');
check('doubao_web 保持原样', box2.label('doubao_web') === '豆包 网页版');

console.log('\n== 4. 页面脚本生成（千问）==');
const box3 = {};
vm.runInNewContext(grab('qwenFocusScript') + '\n' + grab('qwenInputScript') + '\n' + grab('qwenFileScript') + '\n' + grab('qwenSubmitScript') +
  '\nthis.focus = qwenFocusScript; this.input = qwenInputScript; this.file = qwenFileScript; this.submit = qwenSubmitScript;', box3);
const qFocus = box3.focus();
const qInput = box3.input('测试提示词');
const qSubmit = box3.submit(0, 180000);
check('千问聚焦脚本用 contenteditable=true', qFocus.indexOf('contenteditable="true"') >= 0);
check('千问输入脚本用 execCommand insertText', /execCommand\(.insertText/.test(qInput));
check('千问输入脚本选择器正确转义', /data-slate-editor=\\"true\\"/.test(qInput));
check('千问输入脚本注入提示词', /测试提示词/.test(qInput));
check('千问上传入口脚本点击「参考图」', /参考图/.test(box3.file()) && /click\(\)/.test(box3.file()));
check('千问上传入口脚本优先复用已有 input', /input\[type=file\]/.test(box3.file()));
check('千问上传入口检测参考图按钮禁用', /参考图/.test(box3.file()) && /disabled/.test(box3.file()) && /未开通/.test(box3.file()));
check('千问提交脚本兜底检测参考图禁用', /参考图/.test(qSubmit) && /disabled/.test(qSubmit) && /未开通/.test(qSubmit));
check('千问脚本检测未登录', /扫码登录|登录后继续/.test(qSubmit));
check('千问发送按钮匹配 send-query', /send-query/.test(qSubmit));
check('千问结果过滤排除 alicdn 图标域名', /alicdn/.test(qSubmit));
check('千问结果图上限 6', /slice\(-6\)/.test(qSubmit));
check('千问提交是 async IIFE', /^\(async \(\) =>/.test(qSubmit));

console.log('\n== 5. 页面脚本生成（Gemini）==');
const box4 = {};
vm.runInNewContext(grab('geminiFocusScript') + '\n' + grab('geminiFileScript') + '\n' + grab('geminiSubmitScript') +
  '\nthis.focus = geminiFocusScript; this.file = geminiFileScript; this.submit = geminiSubmitScript;', box4);
const gFocus = box4.focus();
const gSubmit = box4.submit(0, 180000);
check('Gemini 聚焦脚本优先 .ql-editor', /\.ql-editor/.test(gFocus));
check('Gemini 脚本检测未登录', /Sign in|登录/.test(gSubmit));
check('Gemini 发送按钮按 aria-label/testid 匹配', /aria-label/.test(gSubmit) && /data-testid/.test(gSubmit));
check('Gemini 结果图域名过滤 gstatic', /gstatic/.test(gSubmit));
check('Gemini 结果图允许 blob/data URL', /blob:\|data:image/.test(gSubmit));
check('Gemini 结果图排除上传预览图', /preview-image/.test(gSubmit) && /所上传图片/.test(gSubmit));
check('Gemini 结果图排除 lightbox 重复图', /lightbox/.test(gSubmit));
check('Gemini 结果图用 canvas 转 dataURL', /toDataURL\('image\/jpeg'/.test(gSubmit));
check('Gemini 不把 body 的 loading 类当占位图', !/closest\('\[class\*="loading"\]/.test(gSubmit));
check('Gemini 结果图上限 6', /slice\(-6\)/.test(gSubmit));
check('Gemini 上传入口脚本点击「上传和工具」', /上传和工具/.test(box4.file()));
check('Gemini 上传入口用 image accept 选择器', box4.file().indexOf('input[accept*="image/"]') >= 0);
check('Gemini 不代用户点「同意」条款', /请在浏览器里点一次/.test(box4.file()) && !/find\('同意'\)\.click/.test(box4.file()));

console.log('\n== 6. WEB_CHANNELS 注册表结构 ==');
// 注册表含 function 引用与正则，需要在带 DOM stub 的沙箱中运行两段脚本后取用。
const box5 = { document: {}, window: {}, console };
vm.runInNewContext(
  grab('qwenFocusScript') + '\n' + grab('qwenInputScript') + '\n' + grab('qwenFileScript') + '\n' + grab('qwenSubmitScript') + '\n' +
  grab('geminiFocusScript') + '\n' + grab('geminiFileScript') + '\n' + grab('geminiSubmitScript') + '\n' +
  grab('isWebChannel') + '\n' +
  src.slice(src.indexOf('var WEB_CHANNELS = {'), src.indexOf('// 通用执行器')) + '\n' +
  '\nthis.WEB = WEB_CHANNELS;', box5);
const WEB = box5.WEB;
check('注册表包含 qwen_web', !!WEB.qwen_web);
check('注册表包含 gemini_web', !!WEB.gemini_web);
check('千问 URL 正则匹配 qianwen.com', WEB.qwen_web.urlRe.test('https://www.qianwen.com/'));
check('千问 URL 正则不匹配豆包', !WEB.qwen_web.urlRe.test('https://www.doubao.com/chat/123'));
check('Gemini URL 正则匹配 gemini.google.com', WEB.gemini_web.urlRe.test('https://gemini.google.com/app?pli=1'));
check('Gemini URL 正则不匹配千问', !WEB.gemini_web.urlRe.test('https://www.qianwen.com/'));
check('每个渠道都有 focus/submit/mode', ['qwen_web', 'gemini_web'].every(function (k) {
  return typeof WEB[k].focus === 'function' && typeof WEB[k].submit === 'function' && typeof WEB[k].mode === 'function';
}));
check('千问使用 exec 输入模式', WEB.qwen_web.inputMode === 'exec' && typeof WEB.qwen_web.inputScript === 'function');
check('Gemini 使用默认 CDP 输入', !WEB.gemini_web.inputMode);
check('千问 mode 脚本含 AI生图 入口', /AI生图/.test(WEB.qwen_web.mode()));
check('Gemini mode 脚本含 /images 入口', /\/images/.test(WEB.gemini_web.mode()));
check('千问配置含 fileScript/fileSelector', typeof WEB.qwen_web.fileScript === 'function' && /input\[type=.file/.test(WEB.qwen_web.fileSelector));
check('Gemini 配置含 fileScript/image 选择器', typeof WEB.gemini_web.fileScript === 'function' && /image\//.test(WEB.gemini_web.fileSelector));

console.log('\n== 7. 入口分派接线 ==');
check('文生图/工坊改用 runWebGenerate', (src.match(/runWebGenerate\(/g) || []).length >= 4);
check('isWebChannel 分派条件存在', (src.match(/isWebChannel\(selectedProvider\(\)\)/g) || []).length >= 2);
check('runWebGenerate 分派到 runWebChannelMulti', /WEB_CHANNELS\[provider\]/.test(src));
check('保存的 provider 恢复排除网页版', /!isWebChannel\(savedProvider\)/.test(src));
check('CDP 页面优先级含 qianwen.com', /qianwen\.com/.test(src));
check('CDP 页面优先级含 gemini.google.com', /gemini\.google\.com/.test(src));
check('cdpSetFiles 支持自定义选择器', /function cdpSetFiles\(wsUrl, files, done, selector, attempt\)/.test(src));
check('cdpSetFiles 对失效 nodeId 自动重试', /Could not find node with given id/.test(src) && /tries < 3/.test(src));
check('downloadImageBase64 支持 dataURL', /var dataMatch = \/\^data:image/.test(src));
check('抓取最后一张图支持 Gemini blob', /AI 生成/.test(src) && /toDataURL\('image\/jpeg'/.test(src));
check('通用引擎按 inputMode 分派输入', /cfg\.inputMode === "exec" && cfg\.inputScript/.test(src));
check('通用引擎先准备上传入口再注入参考图', /cfg\.fileScript \? cfg\.fileScript\(\) : ""/.test(src));
check('参考图逐张注入', /var one = \[files\[idx\+\+\]\]/.test(src));
check('新渠道不再用 input.files 判断上传成功', (src.match(/if\(E>0\)await sleep\(1200\);/g) || []).length === 2);

console.log('\n== 8. 网页版渠道网络检测（面板侧 CDP）==');
check('存在 runWebChannelNetworkCheck', /function runWebChannelNetworkCheck\(provider, out\)/.test(src));
check('网络检测对网页版渠道分流', /if \(WEB_CHANNELS\[provider\]\) \{ runWebChannelNetworkCheck\(provider, out\); return; \}/.test(src));
check('分流在 configKey 检查之前', src.indexOf('runWebChannelNetworkCheck(provider, out); return;') < src.indexOf('if (!configKey())', src.indexOf('function runNetworkCheck')));
check('用 cdpListPages 列页面', /cdpListPages\(function \(listErr, pages\)/.test(src.slice(src.indexOf('function runWebChannelNetworkCheck'), src.indexOf('function runNetworkCheck'))));
check('按渠道 urlRe 匹配目标页', /cfg && cfg\.urlRe\.test\(pages\[i\]\.url/.test(src));
check('缺页时提示用户打开页面', /cfg \? cfg\.noPage/.test(src));
check('检测地区限制并明确提示切换节点', /当前节点\/地区不可用/.test(src));
check('检测未登录', /页面已打开但未登录/.test(src));
check('地区限制用固定句式而非裸 Gemini 关键词', /不支持\|无法使用\|尚未推出\|不可用/.test(src));
check('不点击、不消耗额度（只读 innerText）', /document\.body\?document\.body\.innerText\.slice\(0,1200\)/.test(src));
// 探针可执行文件化验证：地区限制命中、历史对话不误判、未登录命中
const netStart = src.indexOf('function runWebChannelNetworkCheck(');
const netSeg = src.slice(netStart, src.indexOf('\nfunction runNetworkCheck()', netStart));
let ps = netSeg.indexOf('var probe = ') + 'var probe = '.length;
let pe = netSeg.indexOf('\n    cdpEvaluate(', ps);
let expr = netSeg.slice(ps, pe).replace(/\/\/[^\n]*/g, '').trim();
if (expr.endsWith(';')) expr = expr.slice(0, -1);
const pbox = {};
vm.runInNewContext('this.probe = ' + expr + ';', pbox);
const probe = pbox.probe;
function runProbe(title, body, hasEditor) {
  const sb = { document: { title: title, body: { innerText: body }, querySelector: function (s) { return hasEditor && /contenteditable|slate-editor/.test(s) ? {} : null; } } };
  vm.runInNewContext('this.r = ' + probe + ';', sb);
  return sb.r;
}
[
  'Gemini 目前不支持你所在的国家/地区。',
  'Gemini在您所在的国家/地区尚未推出。敬请期待!',
  'Gemini is not available in your country.',
  'Gemini is not supported in your location'
].forEach(function (t) { check('探针命中地区限制：' + t.slice(0, 20), runProbe('Google Gemini', t, false).region === true); });
['生成Gemini参考资料文件\nM9pro\n查询比例', '你好！有什么可以帮你的？\nE-Commerce Product Image Generation'].forEach(function (t) {
  check('探针不误判历史对话：' + t.slice(0, 14), runProbe('Google Gemini', t, true).region === false);
});
check('探针识别未登录', runProbe('Google Gemini', 'Sign in to continue to Gemini', false).login === true);
check('探针识别输入框就绪', runProbe('Google Gemini', '你好', true).editor === true);

console.log('\n== 9. 生产代码未破坏 ==');
check('runDoubaoWebMulti 保留', /function runDoubaoWebMulti\(/.test(src));
check('CDP 注释完整', /\/\/ CDP 的 Runtime\.evaluate 只能走 WebSocket。/.test(src));
check('无 CRCRLF 损坏', !/\r\r\n/.test(fs.readFileSync(SRC_PATH, 'utf8')));
const bridgeSrc = fs.readFileSync(path.join(__dirname, '../cep/com.yobis.creator/cdp-bridge.ps1'), 'utf8');
check('桥接 nodeId 用 $null 判断（不再吞掉 0）', /\$null -ne \$result\.nodeId/.test(bridgeSrc));
check('桥接宏无法解析时给明确错误', /CDP node macro/.test(bridgeSrc));

console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
