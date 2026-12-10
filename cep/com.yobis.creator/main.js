"use strict";
// YOBIS Creator — CEP panel logic. ES5 only: the CEP runtime in Photoshop is older
// than a modern browser, so avoid optional chaining, modules and top-level await.

var $ = function (id) { return document.getElementById(id); };

// 绑定事件时若元素不存在就跳过：曾因删掉一个按钮导致后续所有初始化都不执行。
function bind(id, event, handler) {
  var node = $(id);
  if (!node) return false;
  node.addEventListener(event, handler);
  return true;
}

// 每次改动脚本都更新时间，便于确认面板是否真的加载了新代码
var BUILD = "2026-12-10 17:30";
var PLUGIN_VERSION = "2.16.0";
var SESSION_ID = createSessionId();
var lastCleanup = null;
var currentXhr = null;
var lastEnhancedPath = "";
var lastEnhancedSize = null;
var lastGeneratedBase64 = "";
var stopRequested = false;
var jobTimer = null;
var jobStart = 0;
var jobSeq = 0;
var hasNode = false;
var apiKeyLoaded = false;
var configLoadInFlight = false;
var docInfoInFlight = false;
var promptOverwriteArmedUntil = 0;
var prepInFlight = false;
var lastModels = [];
var lastProviders = [];
var lastServedProvider = "";
// A job that stops reporting progress for this long is treated as dead so the
// panel is never left permanently locked with every control disabled. This is an
// idle timeout, not a total time budget: a 10-layer job may legitimately run long.
var JOB_IDLE_TIMEOUT_MS = 6.5 * 60 * 1000;
var lastProgressAt = 0;

// CEP 在不同版本里把 Node 放在 window.require 或 window.cep_node.require，
// 两种都试一遍，避免因为取不到 Node 而退回受同源限制的 XHR。
function nodeRequire(name) {
  var reasons = [];
  if (window.cep_node && typeof window.cep_node.require === "function") {
    try { return window.cep_node.require(name); }
    catch (e1) { reasons.push("cep_node:" + (e1 && e1.message)); }
  } else {
    reasons.push("cep_node:无");
  }
  if (typeof require === "function") {
    try { return require(name); }
    catch (e2) { reasons.push("require:" + (e2 && e2.message)); }
  } else {
    reasons.push("require:未定义");
  }
  throw new Error("取不到模块 " + name + "（" + reasons.join(" / ") + "）");
}

try {
  hasNode = !!nodeRequire("fs");
} catch (e) {
  hasNode = false;
}

// 出问题时把这一行发回来，就能定位是 CEP 没给 Node，还是某个模块取不到
function nodeEnvInfo() {
  return "hasNode=" + hasNode +
    " cep_node=" + (window.cep_node ? "有" : "无") +
    " require=" + (typeof require) +
    " process=" + (typeof process);
}

function createSessionId() {
  var text = "yobis-";
  for (var i = 0; i < 12; i++) {
    text += Math.floor(Math.random() * 16).toString(16);
  }
  return text;
}

// ---------- Photoshop bridge ----------

function evalJSX(script, done) {
  if (window.__adobe_cep__ && typeof window.__adobe_cep__.evalScript === "function") {
    window.__adobe_cep__.evalScript(script, function (result) { done(null, result); });
    return;
  }
  done(new Error("当前不在 Photoshop 面板中运行，请通过安装脚本装到 Photoshop 后使用"));
}

function hostScriptPath() {
  var path = decodeURIComponent(String(window.location.pathname || ""));
  path = path.replace(/^\/([A-Za-z]:\/)/, "$1");
  if (!/\/[^/]+$/.test(path)) throw new Error("无法定位 Photoshop 宿主脚本，请从 CEP 面板打开");
  return path.replace(/\/[^/]+$/, "/host.jsx");
}

function jsxCall(call, done) {
  var script;
  try {
    // Reload JSX as well as HTML: refreshing CEF alone leaves old host functions
    // in Photoshop, where newly added functions would otherwise be undefined.
    // Suppress PS dialogs for every host call: some installs otherwise show an
    // interactive "Save a Copy" dialog and block the panel until the user saves.
    script = '(function(){var __d=null;try{__d=app.displayDialogs;app.displayDialogs=DialogModes.NO;}catch(e0){}' +
      'try{$.evalFile(new File(' + JSON.stringify(hostScriptPath()) + '));return ' + call + ';}' +
      'catch(e){if(typeof _yobisFail==="function")return _yobisFail("宿主调用失败："+e.message+" (line "+e.line+")");return \'{"ok":false,"error":"无法加载 Photoshop 宿主脚本，请重启 Photoshop"}\';}' +
      'finally{try{if(__d!==null)app.displayDialogs=__d;}catch(e5){}}})()';
  } catch (error) { done(error); return; }
  evalJSX(script, function (err, raw) {
    if (err) { done(err); return; }
    var data;
    try {
      data = JSON.parse(raw);
    } catch (parseError) {
      done(new Error("Photoshop 返回无法解析：" + String(raw).slice(0, 120)));
      return;
    }
    if (!data || typeof data !== "object") { done(new Error("Photoshop 未返回有效结果，请重新加载面板后重试")); return; }
    if (!data.ok) { done(new Error(data.error || "Photoshop 操作失败")); return; }
    done(null, data);
  });
}

function refreshDocPill() {
  // Do not invoke Photoshop/evalFile while the user is typing or composing IME,
  // and not while another host call is already resolving the target document.
  if (docInfoInFlight || prepInFlight || jobTimer || isPanelTextField(document.activeElement)) return;
  docInfoInFlight = true;
  jsxCall("YOBIS_docInfo()", function (err, info) {
    docInfoInFlight = false;
    var pill = $("docPill");
    if (err) {
      pill.innerHTML = "<i></i> 未连接";
      return;
    }
    if (!info.hasDoc) {
      pill.innerHTML = "<i></i> 无文档";
      return;
    }
    var text = info.hasSelection
      ? "选区 " + info.selectionWidth + "×" + info.selectionHeight
      : info.width + "×" + info.height;
    pill.innerHTML = "<i></i> " + escapeHtml(text);
  });
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, function (ch) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
  });
}

// ---------- 任务目标快照 ----------

// 记录任务开始时的文档与选区。后续每次置入都会用这份快照校验，
// 任务中途切换/关闭文档或改动选区时直接停止，避免把生成的像素写进错误的文件。
// 每种置入方式的后果不同，选到就说明一句，避免“以为会新建文档结果铺满了画布”。
function placementHint(mode) {
  if (mode === "selection") return "结果贴进当前选区，超出部分用蒙版裁掉；使用前需要先框选区域。";
  if (mode === "newdoc") return "按生成图原始像素新建文档并放入该图层，比例与像素都不变，不看当前文档。";
  if (mode === "openfile") return "以独立文档直接打开生成图，不加入当前文档，适合先看图；不做任何缩放。";
  return "把结果缩放到当前文档尺寸并铺满，作为新图层；原图比例会随之改变。";
}

function refreshPlaceModeHint() {
  var node = $("placeMode");
  var hint = $("placeModeHint");
  if (!node || !hint) return;
  hint.textContent = placementHint(node.value);
}

// 四种置入方式：前两种作用于当前文档，后两种各自新建文档。
function modeNeedsDocument(mode) {
  return mode === "canvas" || mode === "selection";
}

function placementText(mode, placed) {
  if (mode === "selection") return "已置入选区（带蒙版）· " + placed + " 层";
  if (mode === "newdoc") return "已放入新建文档（保持原比例）· " + placed + " 层";
  if (mode === "openfile") return "已在新文档中打开";
  return "已置入当前画布 · " + placed + " 层";
}

// 需要当前文档的方式先做校验；新建/独立打开不需要，直接放行。
function prepareTarget(mode, done) {
  if (!modeNeedsDocument(mode)) { done(null, null); return; }
  captureTargetDoc(done);
}

function captureTargetDoc(done) {
  jsxCall("YOBIS_docInfo()", function (error, info) {
    if (error) { done(error); return; }
    if (!info.hasDoc) { done(new Error("请先在 Photoshop 中打开或新建一个文档")); return; }
    done(null, {
      docId: String(info.docId || ""),
      width: Number(info.width) || 0,
      height: Number(info.height) || 0,
      hasSelection: !!info.hasSelection,
      selection: info.hasSelection
        ? [info.selectionLeft, info.selectionTop,
           Number(info.selectionLeft) + Number(info.selectionWidth),
           Number(info.selectionTop) + Number(info.selectionHeight)].join(",")
        : ""
    });
  });
}

// 读取本地临时图：优先 Node，其次 CEP 桥，任何一条路径都给出可读错误，
// 不会因为缺少接口在回调里抛异常把面板卡住。
function readLocalFileBase64(filePath, done) {
  var normalized = String(filePath).replace(/\\/g, "/");
  if (hasNode) {
    try {
      var fs = nodeRequire("fs");
      var stat = fs.statSync(normalized);
      if (!stat.isFile() || stat.size < 1) throw new Error("文件为空");
      done(null, fs.readFileSync(normalized).toString("base64"));
      return;
    } catch (nodeError) {}
  }
  try {
    if (!window.cep || !window.cep.fs || typeof window.cep.fs.readFile !== "function" ||
        !window.cep.encoding || window.cep.encoding.Base64 === undefined) {
      done(new Error("当前 CEP 无法读取本地临时文件，请完全重启 Photoshop 后重试"));
      return;
    }
    var read = window.cep.fs.readFile(normalized, window.cep.encoding.Base64);
    if (!read || read.err !== 0 || !read.data) { done(new Error("读取临时图片失败")); return; }
    done(null, read.data);
  } catch (error) {
    done(new Error("读取临时图片失败：" + error.message));
  }
}

function deleteLocalFile(filePath) {
  var normalized = String(filePath).replace(/\\/g, "/");
  if (hasNode) {
    try {
      var fs = nodeRequire("fs");
      if (fs.existsSync(normalized)) { fs.unlinkSync(normalized); return; }
    } catch (e) {}
  }
  try {
    if (window.cep && window.cep.fs && typeof window.cep.fs.deleteFile === "function") {
      window.cep.fs.deleteFile(normalized);
    }
  } catch (e2) {}
}

// 服务/网页端有时一次返回的张数多于请求值（豆包经常一次出 2–4 张）。
// 默认按请求张数裁剪；开启「返回几张全部置入」后，返回多少就放多少（上限 8 张），
// 由 placeNext 逐张新建图层/文档，交给用户自己挑。
var PLACE_ALL_KEY = "yobis.cep.placeAll";
var PLACE_ALL_MAX = 8;

function placeAllEnabled() {
  var boxes = document.querySelectorAll(".place-all-toggle");
  for (var i = 0; i < boxes.length; i++) { if (boxes[i].checked) return true; }
  return false;
}

function setPlaceAll(on) {
  var boxes = document.querySelectorAll(".place-all-toggle");
  for (var i = 0; i < boxes.length; i++) boxes[i].checked = !!on;
}

function bindPlaceAllToggles() {
  var boxes = document.querySelectorAll(".place-all-toggle");
  for (var i = 0; i < boxes.length; i++) {
    boxes[i].addEventListener("change", function (event) {
      var on = !!(event && event.target && event.target.checked);
      setPlaceAll(on);
      try { window.localStorage.setItem(PLACE_ALL_KEY, on ? "1" : "0"); } catch (e) {}
      log(on ? "已开启：返回几张就置入几张（单次最多 " + PLACE_ALL_MAX + " 张）" : "已关闭：按所选张数置入", "ok");
    });
  }
}

function fitRequestedCount(images, count, all) {
  if (all) {
    var take = Math.min(PLACE_ALL_MAX, images.length);
    var extra = images.length - take;
    if (extra > 0) log("返回 " + images.length + " 张，超过单次上限 " + PLACE_ALL_MAX + " 张，只置入前 " + take + " 张", "err");
    return { images: images.slice(0, take), requested: take, missing: 0 };
  }
  var wanted = Math.max(1, Math.min(4, Number(count) || 1));
  var used = images.slice(0, wanted);
  return { images: used, requested: wanted, missing: Math.max(0, wanted - used.length) };
}

// ---------- size helpers ----------

var MAX_EDGE = 4096;
var MAX_PIXELS = 16777216;

function gcd(a, b) { while (b) { var t = a % b; a = b; b = t; } return a; }

function validateDimensions(width, height) {
  if (!isFinite(width) || !isFinite(height) || width < 1 || height < 1 ||
      width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) {
    throw new Error("尺寸无效：宽高需为 1–4096 px，且总像素不超过 16,777,216");
  }
  return Math.round(width) + "x" + Math.round(height);
}

function parseDimension(value, label) {
  var text = String(value === null || value === undefined ? "" : value).replace(/^\s+|\s+$/g, "");
  if (!/^\d+$/.test(text)) throw new Error(label + "必须是正整数");
  var number = parseInt(text, 10);
  if (number < 1) throw new Error(label + "必须是正整数");
  return number;
}

function dimensionsForRatio(width, height, longEdge) {
  if (!isFinite(width) || !isFinite(height) || width < 1 || height < 1) {
    throw new Error("自定义比例的宽和高必须为正整数");
  }
  if (longEdge < 1 || longEdge > MAX_EDGE) throw new Error("长边需在 1–4096 之间");
  var divisor = gcd(width, height);
  var unitW = width / divisor;
  var unitH = height / divisor;
  var scale = longEdge / Math.max(unitW, unitH);
  var outW = Math.max(1, Math.round(unitW * scale));
  var outH = Math.max(1, Math.round(unitH * scale));
  if (outW > MAX_EDGE || outH > MAX_EDGE || outW * outH > MAX_PIXELS) {
    throw new Error("该比例对应的像素尺寸超过 4K 限制");
  }
  return { width: outW, height: outH };
}

// 原图比例的画布尺寸缓存：面板初始化与尺寸切换时刷新；生成前若拿到实时
// 文档快照，会用快照覆盖，避免用户改了画布尺寸后比例过期。
var sourceDocRatio = null;

function applySourceRatio(width, height) {
  if (width > 0 && height > 0) sourceDocRatio = { width: width, height: height };
}

function refreshSourceRatio(done) {
  jsxCall("YOBIS_docInfo()", function (error, info) {
    if (!error && info && info.hasDoc) {
      applySourceRatio(Number(info.width) || 0, Number(info.height) || 0);
    }
    if (done) done();
  });
}

// 把比例/清晰度/张数写进提示词，所有通道统一生效：参数通道是双保险，
// 网页版这类不认参数的通道则完全靠这段文字约束画面。
function enrichPromptWithSpecs(prompt, resolved, count, tierEdge) {
  var parts = [];
  if (resolved && resolved.size && resolved.size !== "auto") {
    var wh = String(resolved.size).split("x");
    var width = Number(wh[0]) || 0;
    var height = Number(wh[1]) || 0;
    if (width > 0 && height > 0) {
      parts.push("画面比例 " + ratioLabel(width, height) + "（约 " + width + "×" + height + " 像素）");
    }
  }
  parts.push("清晰度 " + ((tierEdge || activeTierEdge()) / 1024) + "K");
  parts.push("共 " + count + " 张图");
  return String(prompt).replace(/\s+$/g, "") + "\n\n【输出要求】" + parts.join("，") + "。";
}

function resolveSize() {
  var mode = $("size").value;
  if (mode === "auto") return { size: "auto", label: "自动尺寸由服务决定。" };
  if (mode === "ratio:source") {
    // 原图比例：优先当前画布，其次第一张参考图，都没有就提示用户。
    var src = sourceDocRatio ||
      (genReferences.length && genReferences[0].width > 0 ? genReferences[0] : null);
    if (!src) throw new Error("「原图比例」需要先打开文档，或先添加参考图");
    var preset = dimensionsForRatio(src.width, src.height, activeTierEdge());
    return {
      size: validateDimensions(preset.width, preset.height),
      label: "原图比例 " + ratioLabel(src.width, src.height) + " → " + preset.width + "×" + preset.height + " px"
    };
  }
  if (mode.indexOf("ratio:") === 0) {
    var parts = mode.slice(6).split(":").map(Number);
    var preset = dimensionsForRatio(parts[0], parts[1], activeTierEdge());
    return {
      size: validateDimensions(preset.width, preset.height),
      label: "发送尺寸 " + preset.width + "×" + preset.height + " px"
    };
  }
  if (mode === "custom-pixels") {
    var width = parseDimension($("pixelWidth").value, "宽度");
    var height = parseDimension($("pixelHeight").value, "高度");
    var size = validateDimensions(width, height);
    return { size: size, label: "发送尺寸 " + width + "×" + height + " px（按输入像素发送）" };
  }
  if (mode === "custom-ratio") {
    var rw = parseDimension($("ratioWidth").value, "比例宽");
    var rh = parseDimension($("ratioHeight").value, "比例高");
    var edge = parseDimension($("ratioLongEdge").value, "长边");
    var out = dimensionsForRatio(rw, rh, edge);
    return {
      size: validateDimensions(out.width, out.height),
      label: "发送尺寸 " + out.width + "×" + out.height + " px · 实际比例 " +
        out.width / gcd(out.width, out.height) + ":" + out.height / gcd(out.width, out.height)
    };
  }
  throw new Error("请选择有效的尺寸");
}

// 清晰度档位决定长边像素：1K/2K/4K。比例与档位组合出最终像素。
function activeTierEdge() {
  var node = $("qualityTier");
  var edge = node ? Number(node.value) : 2048;
  return edge === 1024 || edge === 2048 || edge === 4096 ? edge : 2048;
}

function selectedModel() {
  var node = $("modelSelect");
  return node && node.value ? node.value : "";
}

function modelStoreKey() {
  return "yobis.cep.model." + selectedProvider();
}

// 通道上限不同：豆包/即梦 5.0 最高 2K，因此 4K 档位要直接禁用而不是等报错。
function applyTierLimit(maxEdge) {
  var select = $("qualityTier");
  if (!select) return;
  var limit = Number(maxEdge) || 4096;
  var changed = false;
  for (var i = 0; i < select.options.length; i++) {
    var value = Number(select.options[i].value);
    var disabled = value > limit;
    select.options[i].disabled = disabled;
    if (disabled && select.value === select.options[i].value) changed = true;
  }
  if (changed) select.value = String(limit);
  // 工坊共用同一套清晰度档位，通道上限变化时同步禁用超限档位。
  var wsSelect = $("wsQualityTier");
  if (wsSelect) {
    for (var k = 0; k < wsSelect.options.length; k++) {
      var wsValue = Number(wsSelect.options[k].value);
      wsSelect.options[k].disabled = wsValue > limit;
      if (wsValue > limit && wsSelect.value === wsSelect.options[k].value) wsSelect.value = String(limit);
    }
  }
  refreshSizeSummary();
  if (typeof wsRefreshSizeSummary === "function") wsRefreshSizeSummary();
}

// 模型来源：本机服务（EXE）只认识 chatgpt / ark / qwen / doubao_web，
// 对其余渠道一律返回 400/502。旧实现遇到错误直接 return，下拉框会残留上一个渠道
// （通常是 GPT）的模型，看起来就像「假的模型」。
function channelModelSource(name) {
  if (name === "gemini_api") return "panel-api";
  if (isWebChannel(name)) return "web";
  return "service";
}

// 网页渠道的模型由网站决定：面板读不到，也不该替它选。这里只做说明，不编造模型名。
function webModelNote(name) {
  if (name === "gemini_web") {
    return "Gemini 网页版：模型由网页决定（当前为 Nano Banana 3 时代，在网页 Images 页面选择）。面板不能切换模型，如需指定请在网页里选。";
  }
  if (name === "doubao_web") {
    return "豆包网页版：模型由网页决定，面板不能切换；如需指定请在网页里选择。";
  }
  if (name === "qwen_web") {
    return "千问网页版：模型由网页决定，面板不能切换；如需指定请在网页里选择。";
  }
  if (name === "jimeng_web") {
    return "即梦网页版：模型由网页决定（在图片生成页切换模型与比例），面板不能切换。";
  }
  if (name === "lovart_web") {
    return "Lovart 网页版：由 Agent 自动选择模型，面板不能切换。";
  }
  return "网页版渠道：模型由网站决定，面板不能切换。";
}

// 网页渠道 / Gemini API 的模型栏由面板直接渲染，不请求本机服务。
function renderPanelModels(select, provider, source) {
  while (select.firstChild) select.removeChild(select.firstChild);
  var option = document.createElement("option");
  if (source === "panel-api") {
    var conf = loadGeminiApiConf();
    var model = conf.model || GEMINI_API.model;
    option.value = model;
    option.textContent = model;
    select.appendChild(option);
    select.disabled = true;
    lastModels = [{ id: model, name: model }];
    applyTierLimit(4096);
    $("modelNote").textContent = "Gemini API 使用本地配置的模型 " + model +
      "（在扩展目录 gemini-api.json 里改 model 字段）。";
    return;
  }
  option.value = "";
  option.textContent = "网页端当前模型（由网站决定）";
  select.appendChild(option);
  select.disabled = true;
  lastModels = [];
  applyTierLimit(4096);
  $("modelNote").textContent = webModelNote(provider);
}

// 即梦的模型选择器 class 带哈希后缀（model-label-zZCLJy / model-row-OGkrDE），
// 改版会变，所以一律用前缀匹配。只读：不展开下拉、不点击，避免干扰用户正在操作的页面。
function jimengModelProbeScript() {
  return "(function(){" +
    "var cur=document.querySelector('span[class*=\"model-label\"]');" +
    "var rows=Array.prototype.slice.call(document.querySelectorAll('div[class*=\"model-row\"]'));" +
    "var list=[];" +
    "for(var i=0;i<rows.length;i++){" +
      "var name=rows[i].querySelector('span[class*=\"name-\"]');" +
      "if(!name)continue;" +
      "var btn=rows[i].querySelector('button');" +
      "list.push({name:(name.textContent||'').trim(),selected:!!(btn&&/selected/.test(String(btn.className||'')))});" +
    "}" +
    "return {ok:!!cur,current:cur?(cur.textContent||'').trim():'',models:list};" +
  "})()";
}

// 读网页当前模型：目前只有即梦的模型选择器可读，其余渠道页面没有可靠标识。
function webModelProbe(provider, done) {
  if (provider !== "jimeng_web") { done(null); return; }
  cdpListPages(function (err, pages) {
    if (err) { done(null); return; }
    var target = null;
    for (var i = 0; i < pages.length; i++) {
      if (/jimeng\.jianying\.com/i.test(pages[i].url || "")) { target = pages[i]; break; }
    }
    if (!target) { done(null); return; }
    cdpEvaluate(target.webSocketDebuggerUrl, jimengModelProbeScript(), 12000, function (evalErr, value) {
      if (evalErr || !value || !value.ok) { done(null); return; }
      done(value);
    });
  });
}

// 探测是异步的：期间用户可能已切走渠道，必须复核后再改 UI。
// 所有选项 value 留空：面板不替用户切换模型，出图也不传模型参数。
function probeWebModels(select, provider) {
  webModelProbe(provider, function (info) {
    if (!info || !info.current) return;
    if (selectedProvider() !== provider) return;
    while (select.firstChild) select.removeChild(select.firstChild);
    var current = document.createElement("option");
    current.value = "";
    current.textContent = info.current + "（网页端当前模型）";
    select.appendChild(current);
    var seen = {};
    seen[info.current] = true;
    for (var i = 0; i < info.models.length; i++) {
      var name = info.models[i].name;
      if (!name || seen[name]) continue;
      seen[name] = true;
      var option = document.createElement("option");
      option.value = "";
      option.textContent = name;
      select.appendChild(option);
    }
    select.disabled = true;
    $("modelNote").textContent = webModelNote(provider) +
      "已读到当前模型：" + info.current +
      (select.children.length > 1 ? "；下拉里另有 " + (select.children.length - 1) + " 个可选模型。" : "。") +
      "面板只读展示，切换请在网页里点。";
  });
}

function refreshModels() {
  var select = $("modelSelect");
  if (!select) return;
  var provider = selectedProvider();
  var source = channelModelSource(provider);
  // 网页渠道与 Gemini API 不走本机服务：服务不认识它们，会返回 400/502。
  if (source !== "service") {
    renderPanelModels(select, provider, source);
    if (source === "web") probeWebModels(select, provider);
    return;
  }
  if (!configKey()) return;
  select.disabled = false;
  xhrJson("GET", serviceUrl("/providers/models", false) + "&provider=" + encodeURIComponent(provider), {}, null, function (err, data) {
    if (err || !data || !data.models) {
      // 必须清空：否则下拉框会残留上一个渠道的模型，看起来像「假模型」。
      while (select.firstChild) select.removeChild(select.firstChild);
      var empty = document.createElement("option");
      empty.value = "";
      empty.textContent = "通道默认模型";
      select.appendChild(empty);
      lastModels = [];
      applyTierLimit(4096);
      $("modelNote").textContent = "暂时无法读取该通道的模型列表（" +
        (err ? err.message : "服务未返回模型") + "），将使用通道默认模型。";
      return;
    }
    var saved = null;
    try { saved = window.localStorage.getItem(modelStoreKey()); } catch (e) { saved = null; }
    while (select.firstChild) select.removeChild(select.firstChild);
    var fallback = document.createElement("option");
    fallback.value = "";
    fallback.textContent = "通道默认模型";
    select.appendChild(fallback);

    lastModels = data.models;
    var found = false;
    for (var i = 0; i < data.models.length; i++) {
      var model = data.models[i];
      var option = document.createElement("option");
      option.value = model.id;
      option.textContent = model.name || model.id;
      if (model.status && String(model.status).toLowerCase() !== "published") {
        option.textContent += "（" + model.status + "）";
      }
      select.appendChild(option);
      if (saved === model.id) { select.value = saved; found = true; }
    }
    // 通道整体上限取所选模型的限制，未选则用该通道最大能力。
    if (!found && saved) { select.value = ""; }
    var active = null;
    for (var j = 0; j < data.models.length; j++) {
      if (data.models[j].id === select.value) { active = data.models[j]; break; }
    }
    var limit = active && active.max_long_edge ? active.max_long_edge : channelMaxEdge(data.models);
    applyTierLimit(limit);
    $("modelNote").textContent = data.source === "live"
      ? "已从通道读取 " + data.models.length + " 个图片模型，当前上限长边 " + limit + " px。"
      : "使用内置模型表（" + data.models.length + " 个），当前上限长边 " + limit + " px。";
  });
}

function limitForSelectedModel() {
  for (var i = 0; i < lastModels.length; i++) {
    if (lastModels[i].id === selectedModel() && lastModels[i].max_long_edge) {
      return Number(lastModels[i].max_long_edge);
    }
  }
  return channelMaxEdge(lastModels);
}

function channelMaxEdge(models) {
  var max = 0;
  for (var i = 0; i < models.length; i++) {
    if (models[i].max_long_edge) max = Math.max(max, Number(models[i].max_long_edge));
  }
  return max || 4096;
}

function refreshSizeSummary() {
  $("customPixels").hidden = $("size").value !== "custom-pixels";
  $("customRatio").hidden = $("size").value !== "custom-ratio";
  try {
    $("sizeSummary").textContent = resolveSize().label +
      " 客户端上限：单边 4096 px（4K），总像素 16,777,216；尺寸按实际像素提交，上游兼容范围由服务决定。";
  } catch (error) {
    $("sizeSummary").textContent = error.message;
  }
  syncSizePad("gen");
}

// ---------- 尺寸控制点（画布框 + 控制点 + 预设点选） ----------
// 数据源始终是 <select id="size"> / <select id="wsSize">，控制点只是它的可视化层，
// 双向绑定：拖控制点写回 select，点预设也写回 select。
// 这样渠道 / 模型 / 清晰度 / 参考图任一变化只要走一遍 refreshSizeSummary，
// 控制点位置、预设选中态、像素读数就一定同步——不存在第二份状态可以漂移。

var SIZE_PAD_PRESETS = [
  { value: "auto", label: "自动" },
  { value: "ratio:source", label: "原图" },
  { value: "ratio:1:1", label: "1:1" },
  { value: "ratio:3:2", label: "3:2" },
  { value: "ratio:2:3", label: "2:3" },
  { value: "ratio:3:4", label: "3:4" },
  { value: "ratio:4:3", label: "4:3" },
  { value: "ratio:9:16", label: "9:16" },
  { value: "ratio:16:9", label: "16:9" },
  { value: "ratio:9:21", label: "9:21" },
  { value: "ratio:21:9", label: "21:9" }
];

var SIZE_PAD_HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

function sizePadConfig(scope) {
  if (scope === "ws") {
    return {
      size: "wsSize", tier: "wsQualityTier",
      pxW: "wsPixelWidth", pxH: "wsPixelHeight",
      rW: "wsRatioWidth", rH: "wsRatioHeight",
      stage: "wsSizePadStage", box: "wsSizePadBox",
      presets: "wsSizePadPresets", readout: "wsSizePadReadout",
      refs: function () { return wsReferences; },
      tierEdge: function () { return wsActiveTierEdge(); },
      refresh: function () { wsRefreshSizeSummary(); }
    };
  }
  return {
    size: "size", tier: "qualityTier",
    pxW: "pixelWidth", pxH: "pixelHeight",
    rW: "ratioWidth", rH: "ratioHeight",
    stage: "sizePadStage", box: "sizePadBox",
    presets: "sizePadPresets", readout: "sizePadReadout",
    refs: function () { return genReferences; },
    tierEdge: function () { return activeTierEdge(); },
    refresh: function () { refreshSizeSummary(); }
  };
}

// 把任意实数比例收敛成小整数比：分子 ≤ 64、分母 ≤ 32，避免拖出 1234:5678 这种没法用的值。
// 初值也必须落在上限内，否则极端比例（如 1000:3）会因为初值误差最小而永远不收敛。
function approxRatio(w, h) {
  if (!(w > 0 && h > 0)) return { w: 1, h: 1 };
  var target = w / h;
  var initW = Math.min(64, Math.max(1, Math.round(w)));
  var initH = Math.min(32, Math.max(1, Math.round(h)));
  var best = { w: initW, h: initH, err: Math.abs(initW / initH - target) };
  for (var d = 1; d <= 32; d++) {
    var n = Math.round(target * d);
    if (n < 1 || n > 64) continue;
    var err = Math.abs(n / d - target);
    if (err < best.err - 1e-9) best = { w: n, h: d, err: err };
  }
  var g = gcd(best.w, best.h) || 1;
  return { w: best.w / g, h: best.h / g };
}

// 从当前表单状态读出比例；auto 或缺少画布/参考图时返回 null（控制点显示为中性占位）。
function sizePadRatio(cfg) {
  var mode = $(cfg.size).value;
  if (mode === "auto") return null;
  if (mode === "ratio:source") {
    var list = cfg.refs();
    var src = sourceDocRatio || (list.length && list[0].width > 0 ? list[0] : null);
    if (!src) return null;
    return { w: src.width, h: src.height };
  }
  if (mode.indexOf("ratio:") === 0) {
    var parts = mode.slice(6).split(":").map(Number);
    return parts[0] > 0 && parts[1] > 0 ? { w: parts[0], h: parts[1] } : null;
  }
  if (mode === "custom-pixels") {
    var pw = Number($(cfg.pxW).value), ph = Number($(cfg.pxH).value);
    return pw > 0 && ph > 0 ? { w: pw, h: ph } : null;
  }
  if (mode === "custom-ratio") {
    var rw = Number($(cfg.rW).value), rh = Number($(cfg.rH).value);
    return rw > 0 && rh > 0 ? { w: rw, h: rh } : null;
  }
  return null;
}

// 唯一同步入口：预览框形状、控制点位置、预设选中态、像素读数一起更新。
function syncSizePad(scope) {
  var cfg = sizePadConfig(scope);
  var stage = $(cfg.stage), box = $(cfg.box);
  if (!stage || !box) return;
  var mode = $(cfg.size).value;
  var ratio = sizePadRatio(cfg);

  var chips = $(cfg.presets) ? $(cfg.presets).querySelectorAll("[data-size-value]") : [];
  for (var i = 0; i < chips.length; i++) {
    var on = chips[i].getAttribute("data-size-value") === mode;
    chips[i].className = "size-chip" + (on ? " on" : "");
    chips[i].setAttribute("aria-pressed", on ? "true" : "false");
  }

  var availW = Math.max(24, stage.clientWidth - 28);
  var availH = Math.max(24, stage.clientHeight - 28);
  var bw, bh;
  if (!ratio) {
    bw = availW * 0.62;
    bh = availH * 0.62;
    box.className = "size-pad-box is-auto";
  } else {
    var k = Math.min(availW / ratio.w, availH / ratio.h);
    bw = Math.max(14, ratio.w * k);
    bh = Math.max(14, ratio.h * k);
    box.className = "size-pad-box";
  }
  box.style.width = Math.round(bw) + "px";
  box.style.height = Math.round(bh) + "px";

  var readout = $(cfg.readout);
  if (readout) {
    if (!ratio) {
      readout.textContent = mode === "auto" ? "自动尺寸由服务决定" : "等待画布或参考图";
    } else {
      var px = "";
      try {
        var out = dimensionsForRatio(ratio.w, ratio.h, cfg.tierEdge());
        px = " · " + out.width + "×" + out.height + " px";
      } catch (err) { px = ""; }
      readout.textContent = ratioLabel(ratio.w, ratio.h) + px;
    }
  }
}

// 拖控制点 / 点预设都只写回 select，再走统一刷新，不直接改 DOM 状态。
function applySizePadRatio(cfg, ratio) {
  var sel = $(cfg.size);
  var value = "ratio:" + ratio.w + ":" + ratio.h;
  var matched = false;
  for (var i = 0; i < sel.options.length; i++) {
    if (sel.options[i].value === value) { matched = true; break; }
  }
  if (matched) {
    sel.value = value;
  } else {
    sel.value = "custom-ratio";
    $(cfg.rW).value = String(ratio.w);
    $(cfg.rH).value = String(ratio.h);
  }
  cfg.refresh();
}

function initSizePad(scope) {
  var cfg = sizePadConfig(scope);
  var stage = $(cfg.stage), box = $(cfg.box), presets = $(cfg.presets);
  if (!stage || !box || !presets || box.getAttribute("data-ready") === "1") return;
  box.setAttribute("data-ready", "1");
  box.innerHTML = "";
  for (var i = 0; i < SIZE_PAD_HANDLES.length; i++) {
    var handle = document.createElement("span");
    handle.className = "size-handle";
    handle.setAttribute("data-handle", SIZE_PAD_HANDLES[i]);
    handle.title = "拖动调整比例";
    box.appendChild(handle);
  }

  presets.innerHTML = "";
  for (var p = 0; p < SIZE_PAD_PRESETS.length; p++) {
    (function (preset) {
      var chip = document.createElement("button");
      chip.type = "button";
      chip.className = "size-chip";
      chip.setAttribute("data-size-value", preset.value);
      chip.textContent = preset.label;
      chip.addEventListener("click", function () {
        var sel = $(cfg.size);
        sel.value = preset.value;
        // 「原图」要现场量一次画布，别拿上次的旧比例。
        if (preset.value === "ratio:source" && typeof refreshSourceRatio === "function") {
          refreshSourceRatio(cfg.refresh);
        } else {
          cfg.refresh();
        }
      });
      presets.appendChild(chip);
    })(SIZE_PAD_PRESETS[p]);
  }

  var handles = box.querySelectorAll("[data-handle]");
  for (var h = 0; h < handles.length; h++) {
    (function (handle) {
      handle.addEventListener("pointerdown", function (ev) {
        var ratio = sizePadRatio(cfg);
        // auto 或缺少画布/参考图时没有比例可调，拖动无意义。
        if (!ratio) return;
        ev.preventDefault();
        var kind = handle.getAttribute("data-handle");
        var rect = box.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0)) return;
        try { handle.setPointerCapture(ev.pointerId); } catch (e) {}
        var startX = ev.clientX, startY = ev.clientY;
        var startW = ratio.w, startH = ratio.h;
        var baseW = rect.width, baseH = rect.height;

        function onMove(mv) {
          var dx = mv.clientX - startX, dy = mv.clientY - startY;
          var nw = startW, nh = startH;
          // 角点同时改宽高，边点只改一个维度。
          if (kind.indexOf("e") >= 0) nw = startW * (baseW + dx) / baseW;
          if (kind.indexOf("w") >= 0) nw = startW * (baseW - dx) / baseW;
          if (kind.indexOf("s") >= 0) nh = startH * (baseH + dy) / baseH;
          if (kind.indexOf("n") >= 0) nh = startH * (baseH - dy) / baseH;
          if (!(nw > 0 && nh > 0)) return;
          applySizePadRatio(cfg, approxRatio(nw, nh));
        }
        function onUp() {
          handle.removeEventListener("pointermove", onMove);
          handle.removeEventListener("pointerup", onUp);
          handle.removeEventListener("pointercancel", onUp);
          try { handle.releasePointerCapture(ev.pointerId); } catch (e2) {}
        }
        handle.addEventListener("pointermove", onMove);
        handle.addEventListener("pointerup", onUp);
        handle.addEventListener("pointercancel", onUp);
      });
    })(handles[h]);
  }

  syncSizePad(scope);
  window.addEventListener("resize", function () { syncSizePad(scope); });
}

// ---------- service ----------

// ---------- network ----------
// CEP 页面是 file:// 源，CEF 对跨源 XHR 很严格（预检失败会立刻 onerror）。
// 面板已开启 --enable-nodejs，这里优先用 Node 的 http 模块直连，绕开同源策略。

// 报错里只保留路径，不带 api_key，避免把密钥打进面板日志
function shortUrl(url) {
  return String(url).replace(/\?.*$/, "");
}

function nodeRequest(method, url, headers, body, done, rawBody) {
  var http = nodeRequire("http");
  var https = nodeRequire("https");
  var urlLib = nodeRequire("url");
  var parsed = urlLib.parse(url);
  var lib = parsed.protocol === "https:" ? https : http;
  var payload = rawBody != null ? rawBody : (body ? JSON.stringify(body) : null);
  var options = {
    method: method,
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
    path: parsed.path,
    headers: {}
  };
  for (var name in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, name)) options.headers[name] = headers[name];
  }
  if (payload) options.headers["Content-Length"] = Buffer.byteLength(payload);

  var finished = false;
  function fail(message) {
    if (finished) return;
    finished = true;
    done(new Error(message));
  }

  var req = lib.request(options, function (res) {
    var chunks = [];
    res.on("data", function (chunk) { chunks.push(chunk); });
    res.on("end", function () {
      if (finished) return;
      finished = true;
      var text = Buffer.concat(chunks).toString("utf8");
      var data = null;
      try { data = JSON.parse(text); } catch (parseError) { data = null; }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        var detail = data && data.error ? (data.error.message || data.error) : ("HTTP " + res.statusCode);
        done(new Error(serviceErrorMessage(res.statusCode, detail)));
        return;
      }
      if (!data) { done(new Error("服务响应不是有效 JSON")); return; }
      done(null, data);
    });
  });
  req.on("error", function (error) { fail("无法连接 " + shortUrl(url) + "（" + error.message + "）"); });
  req.setTimeout(300000, function () { try { req.destroy(); } catch (e) {} fail("请求超时（5 分钟）"); });
  if (payload) req.write(payload);
  req.end();

  return {
    abort: function () {
      if (finished) return;
      finished = true;
      try { req.destroy(); } catch (e) {}
      done(new Error("已停止"));
    }
  };
}

function xhrRequest(method, url, headers, body, done, rawBody) {
  var req = new XMLHttpRequest();
  req.open(method, url, true);
  req.timeout = 300000;
  for (var key in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, key)) req.setRequestHeader(key, headers[key]);
  }
  req.onload = function () {
    var data = null;
    try { data = JSON.parse(req.responseText); } catch (e) { data = null; }
    if (req.status < 200 || req.status >= 300) {
      var detail = data && data.error ? (data.error.message || data.error) : ("HTTP " + req.status);
      done(new Error(serviceErrorMessage(req.status, detail)));
      return;
    }
    if (!data) { done(new Error("服务响应不是有效 JSON")); return; }
    done(null, data);
  };
  req.onerror = function () { done(new Error("无法连接 " + shortUrl(url) + "（浏览器拦截或服务未响应）")); };
  req.ontimeout = function () { done(new Error("请求超时（5 分钟）")); };
  req.onabort = function () { done(new Error("已停止")); };
  req.send(rawBody != null ? rawBody : (body ? JSON.stringify(body) : null));
  return req;
}

function xhrJson(method, url, headers, body, done, rawBody) {
  var handle;
  function wrapped(error, data) {
    if (currentXhr === handle) currentXhr = null;
    done(error, data);
  }
  handle = hasNode ? nodeRequest(method, url, headers, body, wrapped, rawBody) : xhrRequest(method, url, headers, body, wrapped, rawBody);
  // Background account/config checks must not replace the cancellable image job.
  if (/\/images\/|\/session\/cleanup(?:\?|$)/.test(url)) currentXhr = handle;
  return handle;
}

// ---------- 进度与停止 ----------

function setStep(text, ratio) {
  lastProgressAt = new Date().getTime();
  $("progressStep").textContent = text;
  var bar = $("progressBar");
  if (ratio === null || ratio === undefined) {
    bar.className = "indeterminate";
    return;
  }
  bar.className = "";
  bar.style.width = Math.max(0, Math.min(100, Math.round(ratio * 100))) + "%";
}

function setGenerationAura(active) {
  var aura = $("generationAura");
  if (aura) aura.className = "generation-aura" + (active ? " active" : "");
}

function startJob(title) {
  setGenerationAura(true);
  stopRequested = false;
  jobSeq++;
  jobStart = new Date().getTime();
  lastProgressAt = jobStart;
  $("progressCard").hidden = false;
  $("progressCard").className = "card progress-card";
  $("progressTitle").textContent = title;
  $("progressTime").textContent = "0.0s";
  $("btnStop").disabled = false;
  setStep("准备中…", 0);
  if (jobTimer) window.clearInterval(jobTimer);
  jobTimer = window.setInterval(function () {
    var elapsed = new Date().getTime() - jobStart;
    $("progressTime").textContent = (elapsed / 1000).toFixed(1) + "s";
    // Idle watchdog: no step update for a long time means the callback chain died.
    if (!stopRequested && elapsed > 5000 &&
        new Date().getTime() - lastProgressAt > JOB_IDLE_TIMEOUT_MS) {
      stopRequested = true;
      if (currentXhr) { try { currentXhr.abort(); } catch (e) {} currentXhr = null; }
      failJob("任务已 " + Math.round(JOB_IDLE_TIMEOUT_MS / 60000) + " 分钟没有进展，已自动释放面板；服务端可能仍在生成");
    }
  }, 100);
}

function currentJobSeq() { return jobSeq; }

// 过期回调守卫：任务结束后残留的异步回调不再改动界面。
function isJobStale(seq) { return seq !== jobSeq; }

function endJob(title, text, ok) {
  setGenerationAura(false);
  if (jobTimer) { window.clearInterval(jobTimer); jobTimer = null; }
  currentXhr = null;
  $("progressTitle").textContent = title;
  $("progressTime").textContent = ((new Date().getTime() - jobStart) / 1000).toFixed(1) + "s";
  $("btnStop").disabled = true;
  setStep(text, 1);
  $("progressCard").className = "card progress-card" + (ok ? "" : " err-card");
}

function requestStop() {
  if ($("btnStop").disabled) return;
  stopRequested = true;
  $("btnStop").disabled = true;
  setStep("正在停止…（服务端可能仍在生成，已发出无法撤回）", null);
  if (currentXhr) {
    try { currentXhr.abort(); } catch (e) {}
    currentXhr = null;
  }
}

function failJob(message) {
  if (!jobTimer) return; // 已经结束，避免停止回调与失败回调重复收尾
  log("停止 · " + message, "err");
  endJob("已停止", message, false);
  setBusy(false);
  updateCleanupState();
}

function finishJob(message) {
  if (!jobTimer) return;
  log(message, "ok");
  endJob("完成", message, true);
  setBusy(false);
  updateCleanupState();
}

// ---------- 连接测试 ----------

// 网络检测：只看三个通道的出口能不能连上，不消耗额度。
// 面板里显示一行摘要，完整结果写进日志，便于判断是代理问题还是密钥问题。
// 404 几乎总是“服务程序是旧版本”，直接翻译成可执行的提示，
// 比让用户看到裸状态码更有用；其它错误保留服务返回的原文。
function serviceErrorMessage(status, detail) {
  if (status === 404) {
    return "本机服务缺少这个接口（HTTP 404）：服务程序很可能是旧版本，请关掉服务窗口，重新双击安装目录里的「修复网络并启动.bat」";
  }
  return "图片服务返回错误：" + detail;
}

// 读取服务自述（版本 + 能力列表）：面板新、服务旧时接口会回 404，
// 先问清能力就能直接告诉用户“该重启哪个程序”，而不是只吐一个状态码。
var serviceInfo = null;

function loadServiceInfo(done) {
  xhrJson("GET", serviceOrigin() + "/health", {}, null, function (err, data) {
    serviceInfo = (!err && data && data.status === "ok") ? data : null;
    if (done) done(err, serviceInfo);
  });
}

function serviceMissing(feature) {
  if (!serviceInfo) return false;
  if (!serviceInfo.features) return true; // 没有 features 字段 = 旧版服务
  for (var i = 0; i < serviceInfo.features.length; i++) {
    if (serviceInfo.features[i] === feature) return false;
  }
  return true;
}

function outdatedServiceHint() {
  var version = serviceInfo && serviceInfo.version ? serviceInfo.version : "未知";
  return "本机服务版本过旧（" + version + "），缺少这个功能需要的接口：请关掉服务窗口，重新双击安装目录里的「修复网络并启动.bat」";
}

// 把检测结果整理成一行摘要：只用“选中通道”判定成败，其余作为参考。
// 抽成纯函数，方便无头测试，也避免以后又把别的通道算成失败。
function summarizeNetwork(data) {
  var results = (data && data.results) || [];
  if (!results.length) return { reachable: false, line: "没有拿到检测结果", primaryText: "", otherText: "" };

  var primary = null;
  var others = [];
  for (var i = 0; i < results.length; i++) {
    if (results[i].selected) primary = results[i];
    else others.push(results[i]);
  }
  if (!primary) primary = results[0];

  var routeOf = function (item) {
    if (item.name === "doubao_web") return "浏览器";
    return item.via_proxy ? "代理" : "直连";
  };

  var primaryText = primary.reachable
    ? primary.label + " · " + primary.latency_ms + "ms · " + routeOf(primary)
    : primary.label + " 不通：" + (primary.error || "无法连接");

  var otherParts = [];
  for (var j = 0; j < others.length; j++) {
    var item = others[j];
    otherParts.push(item.label + (item.reachable ? " " + item.latency_ms + "ms" : " 不通"));
  }
  var otherText = otherParts.length ? " ｜ 其他：" + otherParts.join(" · ") : "";

  return {
    reachable: !!primary.reachable,
    primaryText: primaryText,
    otherText: otherText,
    line: (primary.reachable ? "✓ " : "✕ ") + primaryText + otherText
  };
}

// 代理诊断：分层看清是“代理没开”“隧道被拒”还是“TLS 无响应”。
// 和网络检测的区别是它专门盯 ChatGPT 这条出口，并给出该改哪里。
var proxyStageText = {
  "proxy-tcp": "连不上代理端口",
  "connect": "代理拒绝建立隧道",
  "tls": "隧道通了但 TLS 无响应",
  "http": "握手成功但无 HTTP 响应",
  "ok": "正常"
};

function runProxyDiagnose() {
  var out = $("testResult");
  if (!configKey()) {
    loadPanelConfig(function (error) {
      if (error) { if (out) { out.textContent = "\u2715 " + error.message; out.className = "test-result err"; } return; }
      runProxyDiagnose();
    });
    return;
  }
  if (serviceMissing("proxy-diagnose")) {
    if (out) { out.textContent = "\u2715 " + outdatedServiceHint(); out.className = "test-result err"; }
    return;
  }
  if (out) { out.textContent = "代理诊断中（约 10 秒）…"; out.className = "test-result"; }

  xhrJson("GET", serviceUrl("/network/proxy", false), {}, null, function (err, data) {
    if (err) {
      var text = String(err.message);
      if (/HTTP 404/.test(text)) text = outdatedServiceHint();
      if (out) { out.textContent = "\u2715 " + text; out.className = "test-result err"; }
      return;
    }
    var results = (data && data.results) || [];
    var verdict = (data && data.verdict) || "没有诊断结果";
    var ok = verdict.indexOf("出口正常") >= 0;

    if (out) {
      out.textContent = (ok ? "\u2713 " : "\u2715 ") + verdict;
      out.className = "test-result" + (ok ? " ok" : " err");
    }
    if (data.proxy) log("代理 · " + data.proxy, "");
    for (var i = 0; i < results.length; i++) {
      var item = results[i];
      var stage = proxyStageText[item.stage] || item.stage;
      var line = item.host + " · " + stage + " · " + item.latency_ms + "ms" +
        (item.http_status ? " · HTTP " + item.http_status : "") +
        (item.error ? " · " + item.error : "");
      log("诊断 · " + line, item.stage === "ok" ? "ok" : "err");
    }
  });
}

// 网页版渠道的网络检测：服务端（chatgpt2api.exe 2026-11-06）的 /network/check
// 只认识 4 个老渠道，传 gemini_web / qwen_web 时所有 result 的 selected 都是 false，
// summarizeNetwork 会回退把 ChatGPT 当成“当前通道”，等于根本没测到这两个渠道。
// 所以这两个渠道改由面板直连调试端口自己检测：端口 → 目标页面 → 登录/地区限制。
// 只读页面标题和文本，不点击、不消耗额度。
function runWebChannelNetworkCheck(provider, out) {
  var cfg = WEB_CHANNELS[provider];
  var label = cfg ? cfg.label : provider;
  if (out) { out.textContent = label + " 检测中…"; out.className = "test-result"; }
  cdpListPages(function (listErr, pages) {
    function fail(text) {
      if (out) { out.textContent = "\u2715 " + text; out.className = "test-result err"; }
      log("网络 · " + label + " · " + text, "err");
    }
    if (listErr) { fail(listErr.message); return; }
    var target = null;
    for (var i = 0; i < pages.length; i++) {
      if (cfg && cfg.urlRe.test(pages[i].url || "")) { target = pages[i]; break; }
    }
    if (!target) { fail(cfg ? cfg.noPage : "浏览器里没有打开该网页版页面"); return; }

    // 读页面状态：标题 + 正文前 1200 字。地区限制用“整句/固定搭配”匹配，
    // 不能只匹配 "Gemini" 这种词——历史对话标题里也会出现 Gemini，会误报。
    var probe = "(function(){var t=document.title||'';var b=document.body?document.body.innerText.slice(0,1200):'';" +
      "var s=t+'\\n'+b;" +
      // 中文：目前不支持你所在的国家/地区、Gemini在您所在的国家/地区尚未推出、在此国家/地区无法使用Gemini、你所在的位置不可用
      // 英文：is not available in your country / not supported in your location / isn't currently supported in your country
      "var region=/(不支持|无法使用|尚未推出|不可用|Restricted|restricted)[^\\n。]{0,30}(国家|地区|location|country)|(国家|地区|location|country)[^\\n。]{0,30}(不支持|无法使用|尚未推出|不可用)|is not (available|supported) in your (country|region|location)|not (available|supported) in your (country|region|location)|isn't (currently )?supported in your country|not available in your location|所在(国家|地区|位置).{0,12}(不支持|不可用)/i.test(s);" +
      "var login=/扫码登录|登录后继续|请登录|Sign in|Log in|登录 Google|sign in to continue/i.test(b.slice(0,500));" +
      "var editor=!!(document.querySelector('[data-slate-editor=\\\"true\\\"]')||document.querySelector('.ql-editor[contenteditable=true]')||document.querySelector('[contenteditable=true]'));" +
      "return {ok:true,region:region,login:login,editor:editor,title:t};})()";
    cdpEvaluate(target.webSocketDebuggerUrl, probe, 12000, function (evalErr, st) {
      if (evalErr) { fail("页面已打开，但读取状态失败：" + evalErr.message); return; }
      if (!st || st.ok === false) { fail("页面状态读取异常，请刷新该网页后重试"); return; }
      if (st.region) {
        fail("当前节点/地区不可用：Gemini 提示所在国家或地区不受支持。请切换可用的代理节点后重试");
        return;
      }
      if (st.login) { fail("页面已打开但未登录：请在该浏览器里登录账号后重试"); return; }
      var note = st.editor ? " · 输入框就绪" : " · 未检测到输入框，请确认页面加载完成";
      var line = "✓ " + label + " · 页面已打开" + note + " · 调试端口正常";
      if (out) { out.textContent = line; out.className = "test-result" + (st.editor ? " ok" : ""); }
      log("网络 · " + line, st.editor ? "ok" : "err");
    });
  });
}

function runNetworkCheck() {
  var out = $("testResult");
  // 网页版渠道（千问/Gemini）由面板直连浏览器检测，不走服务端 /network/check。
  var provider = selectedProvider();
  if (isPanelApiChannel(provider)) { runGeminiApiCheck(out); return; }
  if (WEB_CHANNELS[provider]) { runWebChannelNetworkCheck(provider, out); return; }
  if (!configKey()) {
    loadPanelConfig(function (error) {
      if (error) { if (out) { out.textContent = "\u2715 " + error.message; out.className = "test-result err"; } return; }
      runNetworkCheck();
    });
    return;
  }
  if (serviceMissing("network-check")) {
    if (out) { out.textContent = "\u2715 " + outdatedServiceHint(); out.className = "test-result err"; }
    return;
  }
  if (out) { out.textContent = "网络检测中…"; out.className = "test-result"; }

  // 只用“当前选中的通道”判定成败：选了豆包网页版时，ChatGPT 不走代理本来就不通，
  // 把它算成整体失败会误导人。其余通道降级为参考信息。
  var url = serviceUrl("/network/check", false) + "&provider=" + encodeURIComponent(provider);
  xhrJson("GET", url, {}, null, function (err, data) {
    if (err) {
      var text = String(err.message);
      if (/HTTP 404/.test(text)) text = outdatedServiceHint();
      if (out) { out.textContent = "\u2715 " + text; out.className = "test-result err"; }
      return;
    }
    var results = (data && data.results) || [];
    if (!results.length) {
      if (out) { out.textContent = "没有拿到检测结果，请确认服务版本"; out.className = "test-result err"; }
      return;
    }

    var summary = summarizeNetwork(data);
    if (out) {
      out.textContent = summary.line;
      out.className = "test-result" + (summary.reachable ? " ok" : " err");
    }
    log("网络 · " + summary.primaryText + "（当前通道）", summary.reachable ? "ok" : "err");
    if (summary.otherText) log("网络 · 其它通道仅供参考：" + summary.otherText.replace(/^ \uFF5C 其他：/, ""), "");
  });
}

function testConnection() {
  var out = $("testResult");
  var base = $("apiBase").value.replace(/^\s+|\s+$/g, "").replace(/\/+$/, "");
  out.className = "test-result";
  try {
    if (!base) throw new Error("请填写本机服务地址");
    var protocol = base.split("://")[0];
    if (protocol !== "http" && protocol !== "https") throw new Error("服务地址需以 http(s):// 开头");
    if (protocol === "http" && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(base)) {
      throw new Error("远程地址请使用 HTTPS");
    }
  } catch (error) {
    out.textContent = "✕ " + error.message;
    out.className = "test-result err";
    return;
  }

  out.textContent = "正在获取服务密钥…";
  loadServiceInfo();
  loadPanelConfig(function (configError) {
    if (configError) {
      out.textContent = "✕ " + configError.message;
      out.className = "test-result err";
      return;
    }
    var started = new Date().getTime();
    xhrJson("GET", serviceUrl("/models", false), {}, null, function (err) {
      var ms = new Date().getTime() - started;
      if (err) {
        var message = String(err.message).replace(/^图片服务返回错误：/, "");
        if (/HTTP 401/.test(message)) message = "服务认证失败";
        if (/HTTP 404/.test(message)) message = outdatedServiceHint();
        out.textContent = "✕ " + message + " · " + ms + " ms";
        out.className = "test-result err";
        return;
      }
      out.textContent = "✓ 服务连通 · " + ms + " ms" + (hasNode ? "（Node 直连）" : "（浏览器 XHR）");
      out.className = "test-result ok";
    });
  });
}

function loadPanelConfig(done) {
  if (apiKeyLoaded && configKey()) { done(null); return; }
  if (configLoadInFlight) { window.setTimeout(function () { loadPanelConfig(done); }, 120); return; }
  configLoadInFlight = true;
  var url = serviceOrigin() + "/v1/panel/config";
  xhrJson("GET", url, {}, null, function (err, data) {
    configLoadInFlight = false;
    if (err || !data || !data.api_key) {
      apiKeyLoaded = false;
      done(new Error("连不上本机服务（" + serviceOrigin() +
        "）：请双击 YOBIS 安装目录里的「修复网络并启动.bat」，看到服务窗口后再点「测试连接」"));
      return;
    }
    $("apiKey").value = data.api_key;
    apiKeyLoaded = true;
    done(null);
  });
}

// ---------- 一键获取浏览器账号 ----------

function serviceOrigin() {
  var base = configBase();
  if (!base) base = "http://127.0.0.1:8200";
  return base.replace(/\/v1\/?$/i, "");
}

// ---------- 图片通道 ----------

function selectedProvider() {
  var node = $("providerMode");
  return node && node.value ? node.value : "chatgpt";
}

// 只有国产通道才追加 provider 参数；chatgpt 走原有链路，保持行为不变。
function providerQuery() {
  var name = selectedProvider();
  return name && name !== "chatgpt" ? "&provider=" + encodeURIComponent(name) : "";
}

function modelQuery() {
  var model = selectedModel();
  return model ? "&model=" + encodeURIComponent(model) : "";
}

function providerNoteText(list, name) {
  var info = null;
  for (var i = 0; i < list.length; i++) {
    if (list[i].name === name) { info = list[i]; break; }
  }
  // 即梦 / Lovart 是面板侧新渠道，本机服务的 /providers 不认识它们，必须在
  // 「找不到 info」之前先给文案，否则会误报「无法识别当前通道」。
  if (name === "jimeng_web") {
    return "即梦网页版：直连浏览器在 jimeng.jianying.com 完成生图（国内可直连）。请先点「启动网页版浏览器」，在 Edge 里登录一次并进入「图片生成」页面；比例 / 清晰度 / 张数会写进提示词。免费层输出带水印，消耗积分。";
  }
  if (name === "lovart_web") {
    return "Lovart 网页版：直连浏览器在 lovart.ai 的 ChatCanvas 完成设计生成（需要能访问海外网络）。请先登录一次 Google 或邮箱账号；Lovart 是 Agent + 画布型产品，结果可能渲染在画布上，若抓不到图需要单独适配。";
  }
  if (name === "gemini_api") {
    return "Gemini API（Nano Banana 3）：面板直连 generativelanguage.googleapis.com，不经过本机服务。需要在下方粘贴付费 API Key（无免费额度）并保存到本地；支持透明 PNG、分层 PNG、分层 SVG 与 4K/8K 放大。";
  }
  if (!info) return "无法识别当前通道，请重新选择。";
  if (name === "chatgpt") {
    return "ChatGPT 通道需要特殊网络环境（代理），并使用已同步账号的额度。";
  }
  if (name === "doubao_web") {
    if (!info.configured) {
      return "网页版还未启动浏览器：点上方「启动网页版浏览器」，或直接点生成（会自动拉起 Edge）。输出带平台水印。";
    }
    return "网页版已就绪 · 比例、清晰度、张数会写进提示词（网页没有独立尺寸参数），豆包按比例出图但具体像素由它决定；输出带平台水印。";
  }
  if (name === "qwen_web") {
    return "千问网页版：直连浏览器在 qianwen.com 完成生图。请先在「启动网页版浏览器」打开的 Edge 里登录一次千问，之后会话会复用；比例 / 清晰度 / 张数会写进提示词。注意：带参考图需要千问账号已开通图生图权益，否则「参考图」按钮为禁用状态，只能用纯文生图。";
  }
  if (name === "gemini_web") {
    return "Gemini 网页版：直连浏览器在 gemini.google.com 完成生图（需要能访问 Google 的网络环境）。请先登录一次 Google 账号，之后会话会复用；建议把图片入口设为 /images。";
  }
  if (!info.configured) {
    return info.label + " 尚未配置 API Key：在 service/data/config.toml 的 [providers." + name +
      "].api_key 填入后重启服务。";
  }
  return info.label + " · 官方 Key 直连，无需代理" + (info.text_model ? " · 模型 " + info.text_model : "");
}

// 网页版渠道共用一套：不填 API Key，靠浏览器登录态；只有豆包网页版需要 HAR/cURL 会话配置。
function isWebChannel(name) {
  return name === "doubao_web" || name === "qwen_web" || name === "gemini_web" ||
    name === "jimeng_web" || name === "lovart_web";
}

function providerKeyRowVisible() {
  var name = selectedProvider();
  var keyRow = $("providerKeyRow");
  if (keyRow) keyRow.hidden = name === "chatgpt" || isWebChannel(name);
  var webRow = $("webSessionRow");
  if (webRow) webRow.hidden = name !== "doubao_web";
  var browserRow = $("browserRow");
  if (browserRow) browserRow.hidden = !isWebChannel(name);
}

// 一键准备网页版：由服务启动带调试端口的 Edge（独立配置，不影响日常浏览器）。
function launchWebBrowser() {
  var out = $("browserResult");
  if (out) { out.textContent = "正在启动 Edge…"; out.className = "test-result"; }
  if (serviceMissing("browser-launch")) {
    if (out) { out.textContent = "\u2715 " + outdatedServiceHint(); out.className = "test-result err"; }
    return;
  }
  xhrJson("POST", serviceUrl("/browser/launch", false), {}, {}, function (err, data) {
    if (err) {
      var text = String(err.message);
      if (/HTTP 404/.test(text)) text = outdatedServiceHint();
      if (out) { out.textContent = "\u2715 " + text; out.className = "test-result err"; }
      return;
    }
    if (out) { out.textContent = "\u2713 浏览器已就绪（端口 9222）"; out.className = "test-result ok"; }
    log("网页版浏览器已启动，可直接生成", "ok");
    refreshProviders();
  });
}

// 首选路径：选一个 HAR 文件，插件自己挑出那条生图请求。
function uploadHarFile(file) {
  if (!file) return;
  if (file.size > 32 * 1024 * 1024) { log("HAR 文件超过 32 MB，请在导出前先清空网络记录", "err"); return; }
  if (!configKey()) { log("本机服务密钥尚未读取，请先点「测试连接」", "err"); return; }
  $("webSessionNote").textContent = "正在解析 HAR，请稍候…";
  hideHarChoices();
  fileToText(file, function (readError, text) {
    if (readError) { $("webSessionNote").textContent = readError.message; return; }
    xhrJson("POST", serviceUrl("/web-session/har", false), { "Content-Type": "text/plain" }, null, function (err, data) {
      if (err) {
        $("webSessionNote").textContent = "解析失败：" + err.message;
        return;
      }
      if (data.status === "saved") {
        $("webSessionNote").textContent = "已就绪 · " + (data.method || "POST") + " " + String(data.url || "").slice(0, 60) +
          (data.prompt_field ? " · 提示词字段 " + data.prompt_field : "");
        log("网页版登录态已保存，可直接用「生成并置入图层」", "ok");
        return;
      }
      renderHarChoices(data.candidates || []);
      $("webSessionNote").textContent = "找到 " + (data.candidates || []).length + " 条可能的请求，点一下选中生图那条。";
    }, text);
  });
}

function fileToText(file, done) {
  var reader = new FileReader();
  reader.onload = function () { done(null, String(reader.result || "")); };
  reader.onerror = function () { done(new Error("读取文件失败")); };
  reader.readAsText(file);
}

function hideHarChoices() {
  var host = $("harChoices");
  if (!host) return;
  host.hidden = true;
  while (host.firstChild) host.removeChild(host.firstChild);
}

function renderHarChoices(candidates) {
  var host = $("harChoices");
  if (!host) return;
  while (host.firstChild) host.removeChild(host.firstChild);
  host.hidden = candidates.length === 0;
  for (var i = 0; i < candidates.length; i++) {
    (function (candidate, order) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "har-choice";
      var label = (order + 1) + ". " + candidate.method + " " + shortPath(candidate.url);
      button.textContent = label;
      button.title = candidate.url + (candidate.preview ? "\n" + candidate.preview : "");
      button.onclick = function () { pickHarCandidate(candidate.index); };
      host.appendChild(button);
    })(candidates[i], i);
  }
}

function shortPath(url) {
  var text = String(url || "").replace(/^https?:\/\//, "");
  return text.length > 52 ? text.slice(0, 52) + "…" : text;
}

function pickHarCandidate(index) {
  xhrJson("POST", serviceUrl("/web-session/har/select", false), { "Content-Type": "text/plain" },
    { index: index }, function (err, data) {
      if (err) { $("webSessionNote").textContent = "选择失败：" + err.message; return; }
      hideHarChoices();
      $("webSessionNote").textContent = "已就绪 · " + (data.method || "POST") + " " + String(data.url || "").slice(0, 60);
      log("网页版登录态已保存", "ok");
      refreshProviders();
    });
}

// 高级路径：直接粘贴 cURL。
function saveWebSession() {
  var curl = $("webCurl").value.replace(/^\s+|\s+$/g, "");
  if (!curl) { log("请先粘贴即梦/豆包的生图请求 cURL", "err"); return; }
  if (curl.toLowerCase().indexOf("curl") !== 0) { log("内容要以 curl 开头；请在 DevTools 里右键请求 → 复制 → 复制为 cURL", "err"); return; }
  if (!configKey()) { log("本机服务密钥尚未读取，请先点「测试连接」", "err"); return; }
  xhrJson("POST", serviceUrl("/web-session", false), { "Content-Type": "text/plain" },
    { curl: curl }, function (err, data) {
      if (err) { log("保存抓包失败 · " + err.message, "err"); return; }
      $("webCurl").value = "";
      log("已保存网页版登录态 · " + (data.method || "POST") + " " + String(data.url || "").slice(0, 60) +
        (data.prompt_field ? " · 提示词字段 " + data.prompt_field : ""), "ok");
      refreshProviders();
    });
}

function clearWebSession() {
  xhrJson("DELETE", serviceUrl("/web-session", false), {}, null, function (err) {
    if (err) { log("清除失败 · " + err.message, "err"); return; }
    log("已清除网页版登录态", "ok");
    refreshProviders();
  });
}

// 国产通道的 Key 通过本机服务写入 data/config.toml，面板不需要手动改文件。
function saveProviderKey() {
  var name = selectedProvider();
  if (name === "chatgpt") { log("ChatGPT 通道使用账号同步，不需要 API Key", "err"); return; }
  var key = $("providerKey").value.replace(/^\s+|\s+$/g, "");
  if (!key) { log("请先粘贴该通道的 API Key", "err"); return; }
  if (isPanelApiChannel(name)) {
    // Gemini API 的 Key 只写扩展目录的 gemini-api.json，不写本机服务配置、不进仓库。
    try {
      var conf = loadGeminiApiConf();
      conf.apiKey = key;
      saveGeminiApiConf(conf);
      $("providerKey").value = "";
      log("已保存 Gemini API Key 到本地（" + geminiApiConfPath() + "）", "ok");
    } catch (saveError) {
      log("保存 Gemini API Key 失败 · " + saveError.message, "err");
    }
    return;
  }
  if (!configKey()) { log("本机服务密钥尚未读取，请先点「测试连接」", "err"); return; }
  var started = new Date().getTime();
  xhrJson("POST", serviceUrl("/providers/key", false), { "Content-Type": "text/plain" },
    { provider: name, api_key: key }, function (err) {
      if (err) { log("保存 Key 失败 · " + err.message, "err"); return; }
      $("providerKey").value = "";
      log("已保存 " + name + " 的 API Key（" + (new Date().getTime() - started) + " ms），正在重新检测通道…", "ok");
      refreshProviders();
    });
}

// 通道没准备好就别开始任务：既不让用户白等，也不浪费一次调用。
function channelBlockedReason() {
  var name = selectedProvider();
  if (name === "chatgpt") return "";
  // Gemini API 由面板自管 Key，不依赖本机服务的通道能力，必须在服务检查之前判。
  if (isPanelApiChannel(name)) {
    return geminiApiKey() ? "" : "还没有配置 Gemini API Key：请在下方粘贴并保存";
  }
  // 服务没有通道能力时，provider 参数会被忽略，出图会静默走 ChatGPT。
  if (serviceMissing("providers")) return outdatedServiceHint();
  for (var i = 0; i < lastProviders.length; i++) {
    if (lastProviders[i].name !== name) continue;
    if (lastProviders[i].configured) return "";
    if (isWebChannel(name)) {
      // 网页版不靠 Key：由面板直连浏览器完成，所以这里不拦。
      return "";
    }
    return "该通道还没配置 API Key：在下方粘贴 Key 并保存";
  }
  return "";
}

function refreshProviders() {
  var select = $("providerMode");
  if (!select || jobTimer || !configKey()) return;
  xhrJson("GET", serviceUrl("/providers", false), {}, null, function (err, data) {
    if (err || !data || !data.providers) {
      $("providerNote").textContent = "无法读取通道状态；请确认本机服务已启动。";
      return;
    }
    lastProviders = data.providers;
    for (var i = 0; i < data.providers.length; i++) {
      var item = data.providers[i];
      var option = null;
      for (var j = 0; j < select.options.length; j++) {
        if (select.options[j].value === item.name) { option = select.options[j]; break; }
      }
      if (!option) continue;
      // 未配置 Key 的通道仍然可选：只有选中它才能粘贴 Key 保存。
      var suffix = "";
      if (!item.configured) suffix = isWebChannel(item.name) ? " · 待启动" : " · 未配置 Key";
      option.textContent = item.label +
        (item.requires_proxy ? "（需代理）" : "（直连）") + suffix;
    }
    $("providerNote").textContent = providerNoteText(data.providers, select.value);
    providerKeyRowVisible();
    updateLayerModeHint();
    refreshModels();
  });
}

function refreshAccountStatus(force) {
  if (jobTimer && !force) return;
  var out = $("accountResult");
  var origin = serviceOrigin();
  xhrJson("GET", origin + "/v1/auth/status", {}, null, function (err, data) {
    if (err || !data || !data.tokens) {
      out.textContent = "账号：服务未连接";
      out.className = "test-result err";
      return;
    }
    var active = null;
    var disabled = 0;
    for (var i = 0; i < data.tokens.length; i++) {
      if (data.tokens[i].status === "active") { active = data.tokens[i]; break; }
      if (data.tokens[i].status === "disabled") disabled++;
    }
    if (!active) {
      out.textContent = "账号：无可用账号，请点「同步 ChatGPT 账号」";
      out.className = "test-result err";
      return;
    }
    var text = "账号：" + (active.note || "(未命名)");
    lastAccountExp = active.expires_at || 0;
    var cls = "test-result ok";
    if (active.expires_at) {
      var d = new Date(active.expires_at * 1000);
      var pad = function (x) { return (x < 10 ? "0" : "") + x; };
      var days = Math.ceil((active.expires_at * 1000 - new Date().getTime()) / 86400000);
      if (days < 0) days = 0;
      text += " · 有效期至 " + d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
        "（剩余 " + days + " 天）";
      if (days <= 2) cls = "test-result err";
    }
    if (disabled > 0) text += "（另有 " + disabled + " 个已停用）";
    out.textContent = text;
    out.className = cls;
  });
}

function openSyncPage(silent) {
  var url = serviceOrigin() + "/auth/sync";
  var opened = false;
  if (hasNode) {
    try {
      var cp = nodeRequire("child_process");
      cp.exec('cmd /c start "" "' + url + '"');
      opened = true;
    } catch (e) { opened = false; }
  }
  if (!opened) window.open(url, "_blank");
  if (silent !== true) {
    log("已打开同步页面：把「⭐ 同步到 Yobis Creator」拖到书签栏，再到 chatgpt.com 点一下即可", "ok");
  }
  // 给用户留出点击书签的时间，之后自动刷新账号状态
  setTimeout(refreshAccountStatus, 8000);
  setTimeout(refreshAccountStatus, 20000);
}

/* ------- 延长有效期：面板直连浏览器，重新同步 ChatGPT 账号 -------
   expires_at 来自 ChatGPT 签发的 accessToken（JWT exp），本地无法修改；
   所谓「延长」是重新取一次会话、换发新 token，有效期自然顺延。
   原「同步 ChatGPT 账号」按钮只打开网页、还要拖书签点一下；这里把书签
   脚本的动作搬进面板：CDP 在 chatgpt.com 页面里读 /api/auth/session，
   面板再把 token 提交给本机 /v1/auth/browser-token。服务端 EXE 不改。 */
var renewBusy = false;
// 最近一次 /v1/auth/status 里 active 账号的 expires_at，用来判断「续期」是否真的换了新凭证
var lastAccountExp = 0;

function renewFmtExp(sec) {
  if (!sec) return "未知";
  var d = new Date(sec * 1000);
  var p = function (x) { return (x < 10 ? "0" : "") + x; };
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

function probeAccountExp(done) {
  xhrJson("GET", serviceOrigin() + "/v1/auth/status", {}, null, function (err, data) {
    if (err || !data || !data.tokens) { done(0); return; }
    for (var i = 0; i < data.tokens.length; i++) {
      if (data.tokens[i].status === "active") { done(data.tokens[i].expires_at || 0); return; }
    }
    done(0);
  });
}

// 页面整页刷新：给前端一次机会重新请求 /api/auth/session，从而换发过期凭证。
// 刷新瞬间调试连接可能短暂断开，不算失败，等页面重新加载完再继续。
function cdpReloadPage(wsUrl, done) {
  cdpCommands(wsUrl, [
    { method: "Page.enable", params: {} },
    { method: "Page.reload", params: { ignoreCache: true } }
  ], 15000, function () {
    window.setTimeout(function () { done(); }, 5000);
  });
}

function cdpNewTab(url, done) {
  if (!hasNode && bridgeAvailable()) {
    bridgeCall({ op: "http", method: "PUT", port: CDP_PORT, path: "/json/new?" + url }, 12000, function (bridgeErr, text) {
      if (bridgeErr) { done(new Error("无法新建标签页：" + bridgeErr.message)); return; }
      try { done(null, JSON.parse(text)); }
      catch (parseError) { done(new Error("新建标签页返回内容异常")); }
    });
    return;
  }
  var httpLib;
  try { httpLib = nodeRequire("http"); }
  catch (e) { done(new Error("面板 Node 不可用，无法新建标签页")); return; }
  // DevTools 的 /json/new 直接把 RawQuery 当作目标地址，不能做 URL 编码
  var req = httpLib.request({ hostname: "127.0.0.1", port: CDP_PORT,
    path: "/json/new?" + url, method: "PUT" }, function (res) {
    var text = "";
    res.on("data", function (chunk) { text += chunk.toString("utf8"); });
    res.on("end", function () {
      if (res.statusCode !== 200) { done(new Error("浏览器拒绝新建标签页（HTTP " + res.statusCode + "）")); return; }
      try { done(null, JSON.parse(text)); }
      catch (e2) { done(new Error("新建标签页返回内容异常")); }
    });
  });
  req.on("error", function (e2) { done(new Error("无法新建标签页：" + e2.message)); });
  req.setTimeout(6000, function () {
    try { req.destroy(); } catch (e3) {}
    done(new Error("新建标签页超时"));
  });
  req.end();
}

function chatgptSessionScript() {
  return "(async function(){" +
    "try{" +
      "var r=await fetch('https://chatgpt.com/api/auth/session',{credentials:'include',cache:'no-store'});" +
      "var j=await r.json();" +
      "if(!j||!j.accessToken)return {ok:false,error:'no-token',url:String(location.href)};" +
      "var u=j.user||{};" +
      "return {ok:true,token:j.accessToken,note:u.email||u.name||'browser'};" +
    "}catch(e){return {ok:false,error:String(e),url:String(location.href)};}" +
  "})()";
}

// 登录态诊断（纯函数，便于单测）：读不到 accessToken 时，只看 cookie 名与过期时间
// 就能分清三种情况，避免只报一句笼统的「尚未登录」让人反复重试。
//   never   —— 这个调试窗口从没登录过（常见于账号其实登录在日常 Edge 里）
//   revoked —— 登录痕迹还在但 session-token 没了：会话被 OpenAI 服务端终止
//   stale   —— session-token 还在（未过期）但服务端不再返回 accessToken：被吊销
//   expired —— session-token 已过期
// cookies 来自 CDP Storage.getCookies；只用名称与过期时间，不读值、不外泄。
function chatgptLoginDiagnosis(cookies, nowSec) {
  var names = {};
  var list = cookies || [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i] || {};
    if (!/chatgpt\.com|openai\.com/i.test(String(c.domain || ""))) continue;
    var n = String(c.name || "");
    if (n && !names[n]) names[n] = c;
  }
  var find = function (re) {
    for (var k in names) { if (re.test(k)) return names[k]; }
    return null;
  };
  var session = find(/^__Secure-next-auth\.session-token/);   // 登录态核心，可能分片
  var manifest = find(/^__Host-unified_session_manifest$/);   // 登录过的痕迹
  var account = find(/^_account$/);
  var csrf = find(/^__Host-next-auth\.csrf-token$/);          // 未登录也会种
  if (session) {
    var exp = Number(session.expires) || 0;
    if (exp > 0 && exp < nowSec) {
      return {
        code: "expired",
        title: "登录凭证已过期",
        detail: "session-token 已于 " + renewFmtExp(exp) + " 过期，重新登录一次即可。"
      };
    }
    return {
      code: "stale",
      title: "凭证还在但服务端不认",
      detail: "session-token 未过期，但 /api/auth/session 不再返回 accessToken，通常是被 OpenAI 吊销。请在该窗口退出登录 → 重新登录后再点一次。"
    };
  }
  if (manifest || account) {
    return {
      code: "revoked",
      title: "会话被服务端终止",
      detail: "登录痕迹（unified_session_manifest / _account）还在，但 session-token 已消失——不是本地过期，是 OpenAI 终止了这个会话。常见诱因：同一账号被服务端高频调用触发风控、账号在别处重登或改密码。建议：重新登录后先暂停该账号的服务调用，观察是否还会被踢。"
    };
  }
  if (csrf) {
    return {
      code: "never",
      title: "这个调试窗口从未登录",
      detail: "只有未登录也会种的 csrf-token。请确认登录的是带调试端口的那个 Edge 窗口（不是日常浏览器）；可在该窗口访问 http://127.0.0.1:9222/json/list 确认页面列表。"
    };
  }
  return {
    code: "unknown",
    title: "读不到任何 ChatGPT cookie",
    detail: "该页面可能不是 chatgpt.com，或 cookie 已被清理。请在调试窗口打开 chatgpt.com 并登录一次。"
  };
}

// 诊断要读 httpOnly 的 session-token，页面 JS 读不到，必须走 CDP Storage.getCookies。
function diagnoseChatgptLogin(wsUrl, done) {
  cdpCommands(wsUrl, [{ method: "Storage.getCookies", params: {} }], 12000, function (err, results) {
    var cookies = (!err && results && results[0] && results[0].cookies) ? results[0].cookies : [];
    done(chatgptLoginDiagnosis(cookies, Math.floor(new Date().getTime() / 1000)));
  });
}

function findChatgptPage(pages) {
  for (var i = 0; i < pages.length; i++) {
    if (/^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(String(pages[i].url || ""))) return pages[i];
  }
  return null;
}

// 续期结果判定（纯函数，便于单测）：
// ok    —— 有效期确实往后走了，换发成功；
// reload—— 还是同一张但已过期，值得刷页重试一次；
// fail  —— 同一张且未过期（浏览器没有换发动力），只能靠退出重登。
function renewExpDecision(beforeExp, afterExp, nowMs, retried) {
  if (!beforeExp || !afterExp || afterExp > beforeExp) return "ok";
  var expired = beforeExp * 1000 <= nowMs;
  if (expired && !retried) return "reload";
  return "fail";
}

function renewAccountToken() {
  if (renewBusy) return;
  renewBusy = true;
  var btn = $("btnRenewToken");
  var label = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "续期中…"; }
  log("正在延长有效期：读取浏览器里的 ChatGPT 会话…", "busy");
  var beforeExp = lastAccountExp;
  var currentPage = null;
  var retried = false;

  function finish(err, note) {
    renewBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = label; }
    if (err) {
      log("自动续期未成功：" + err.message, "err");
      if (!err.noSync) openSyncPage(true);
      return;
    }
    log("已续期：账号 " + (note || "") + " 已换新凭证，有效期已顺延", "ok");
    refreshAccountStatus(true);
  }

  // 服务接受了提交，但浏览器交回来的还是同一张旧凭证时，exp 不会变。
  // 若那张凭证已经过期，说明前端没有自动换发（页面可能一直挂着没刷新），
  // 这时刷新一次 chatgpt.com 再读，通常就能拿到新的 9 天凭证。
  function settle(note, afterExp) {
    var verdict = renewExpDecision(beforeExp, afterExp, new Date().getTime(), retried);
    if (verdict === "ok") { finish(null, note); return; }
    if (verdict === "reload" && currentPage) {
      retried = true;
      log("浏览器里的凭证已过期但没自动换发，正在刷新 chatgpt.com 后重试…", "busy");
      reloadAndRetry();
      return;
    }
    var expired = beforeExp * 1000 <= new Date().getTime();
    var msg = expired
      ? "刷新后拿到的还是同一张过期凭证，请在 chatgpt.com 退出登录 → 重新登录 → 再点一次「延长有效期」"
      : "浏览器里的 ChatGPT 会话还是旧凭证，有效期没有变化（仍为 " + renewFmtExp(beforeExp) +
        "）。现在还没到期，浏览器不会主动换发：等它到期后刷新 chatgpt.com 再点，或直接退出登录重新登录";
    var e = new Error(msg);
    e.noSync = true;
    finish(e);
  }

  function reloadAndRetry() {
    cdpReloadPage(currentPage.webSocketDebuggerUrl, function () {
      cdpListPages(function (err, pages) {
        if (err) { finish(err); return; }
        var target = findChatgptPage(pages) || currentPage;
        currentPage = target;
        readSession(target, 0);
      });
    });
  }

  function submit(session) {
    // Content-Type 与同步页书签脚本保持一致，避免服务端解析差异
    xhrJson("POST", serviceOrigin() + "/v1/auth/browser-token",
      { "Content-Type": "text/plain" },
      { token: session.token, note: session.note },
      function (err, data) {
        if (err) { finish(new Error("提交新凭证失败：" + err.message)); return; }
        if (!data || data.status !== "synced") {
          finish(new Error("服务没有接受新凭证：" + ((data && data.error && data.error.message) || "未知原因")));
          return;
        }
        var note = (data && (data.email || data.note)) || session.note;
        var afterExp = (data && data.expires_at) || 0;
        if (afterExp) { settle(note, afterExp); return; }
        probeAccountExp(function (exp) { settle(note, exp); });
      });
  }

  function readSession(page, attempt) {
    currentPage = page;
    cdpEvaluate(page.webSocketDebuggerUrl, chatgptSessionScript(), 15000, function (err, value) {
      if (err) { finish(new Error("读取浏览器会话失败：" + err.message)); return; }
      if (!value || !value.ok) {
        // 新建标签可能还在加载，或登录态尚未就绪，给几次重试
        if (attempt < 3) {
          window.setTimeout(function () { readSession(page, attempt + 1); }, 2000);
          return;
        }
        // 重试耗尽：先做登录态诊断，区分「从未登录 / 会话被服务端终止 / 凭证过期」，
        // 而不是只报一句笼统的「尚未登录」让人反复重试。
        diagnoseChatgptLogin(page.webSocketDebuggerUrl, function (diag) {
          finish(new Error("读取不到 ChatGPT 凭证 · " + diag.title + "：" + diag.detail));
        });
        return;
      }
      submit(value);
    });
  }

  function start() {
    cdpListPages(function (err, pages) {
      if (err) { finish(err); return; }
      var target = findChatgptPage(pages);
      if (target) { readSession(target, 0); return; }
      cdpNewTab("https://chatgpt.com/", function (err2, created) {
        if (err2 || !created || !created.webSocketDebuggerUrl) {
          finish(new Error("浏览器里没有 ChatGPT 页面，也打不开新标签（" +
            (err2 ? err2.message : "无调试地址") + "）"));
          return;
        }
        window.setTimeout(function () { readSession(created, 0); }, 3000);
      });
    });
  }

  // 没有缓存的到期时间时先探一次，否则「有没有换发」根本无从判断。
  if (beforeExp) { start(); return; }
  probeAccountExp(function (exp) { beforeExp = exp; start(); });
}

function normalizeBase64(value) {  return String(value).replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").replace(/\s+/g, "");
}

function assertFreshResults(values, references) {
  var refs = {};
  (references || []).forEach(function (item) { refs[normalizeBase64(item)] = true; });
  var seen = {};
  values.forEach(function (item) {
    var key = normalizeBase64(item);
    if (!key) throw new Error("服务返回了空图片数据");
    if (refs[key]) throw new Error("服务返回了上传的原图，已停止置入");
    if (seen[key]) throw new Error("服务返回了重复图片，已停止置入");
    seen[key] = true;
  });
}

// 服务实际用哪条通道出图，只能以响应里的 provider 为准：
// ChatGPT 老链路不返回该字段，所以“请求了国产通道但没回执”本身就说明走错了。
function providerShortLabel(name) {
  if (name === "ark") return "豆包 / 即梦";
  if (name === "qwen") return "千问";
  if (name === "doubao_web") return "豆包 网页版";
  if (name === "qwen_web") return "千问 网页版";
  if (name === "gemini_web") return "Gemini 网页版";
  if (name === "jimeng_web") return "即梦 网页版";
  if (name === "lovart_web") return "Lovart 网页版";
  if (name === "gemini_api") return "Gemini API";
  if (name === "chatgpt") return "ChatGPT";
  return name || "未知";
}

function servedProviderMismatch() {
  var requested = selectedProvider();
  if (requested === "chatgpt") return "";
  if (lastServedProvider === requested) return "";
  var actual = lastServedProvider
    ? providerShortLabel(lastServedProvider)
    : "ChatGPT（旧链路，响应里没有通道回执）";
  return "这次实际走的是 " + actual + "，不是你选择的 " + providerShortLabel(requested) +
    "：本机服务很可能是旧版本（会忽略通道参数），请关掉服务窗口并重新双击「修复网络并启动.bat」";
}

/* ------- 透明度开关（所有生图链路共享） -------
   开启时，在三个图片请求入口统一把透明背景要求追加到提示词。
   置入链路本来就是「按真实扩展名写临时文件 → PS 打开 → 复制图层」，
   只要服务返回带 Alpha 的 PNG，透明就会原样保留。
   同时校验返回图片是否真的带 Alpha，并在文生图的提示行给出结果。 */

var TRANSPARENT_STORE_KEY = "yobis.cep.transparent";
var TRANSPARENT_PROMPT = "【透明背景 · 最高优先级】输出必须是一张带 Alpha 通道的透明背景 PNG：主体之外全部完全透明，不要白底、纯色底、渐变底、背景板、投影或任何背景元素；不要把透明区域画成棋盘格或灰白格；主体边缘不要白边、黑边或半透明毛边；只保留主体本身，画面其余部分为 100% 透明。";

function transparentEnabled() {
  try { return window.localStorage.getItem(TRANSPARENT_STORE_KEY) === "1"; } catch (e) { return false; }
}

function withTransparent(prompt) {
  if (!transparentEnabled()) return prompt;
  return String(prompt).replace(/\s+$/g, "") + "\n" + TRANSPARENT_PROMPT;
}

// PNG IHDR 第 25 字节是 color type：4=灰度+Alpha，6=RGBA。
function pngAlphaState(base64) {
  var clean = normalizeBase64(base64);
  if (imageExtension(clean) !== "png") return "not-png";
  try {
    var head = window.atob(clean.slice(0, 40));
    var colorType = head.charCodeAt(25);
    return (colorType === 4 || colorType === 6) ? "alpha" : "opaque";
  } catch (e) { return "unknown"; }
}

function setTransparentHint(text, kind, isResult) {
  var node = $("transparentHint");
  if (!node) return;
  node.textContent = text;
  node.className = "hint transparent-hint" + (kind ? " " + kind : "");
  if (isResult) node.setAttribute("data-result", "1");
  else node.removeAttribute("data-result");
}

function setTransparentResult(state) {
  if (state === "alpha") {
    setTransparentHint("✓ 本次生成结果是带 Alpha 通道的透明 PNG，置入图层会保留透明。", "ok", true);
  } else if (state === "opaque") {
    setTransparentHint("⚠ 本次返回的是不带 Alpha 的 PNG，透明未生效；可在提示词里再强调，或换支持透明的输出通道。", "err", true);
  } else if (state === "not-png") {
    setTransparentHint("⚠ 本次返回 JPEG/WEBP，格式本身无法带透明；建议切到返回 PNG 的通道再试。", "err", true);
  } else {
    setTransparentHint("透明要求已发送，但无法确认返回图片是否带 Alpha，请在 PS 图层面板检查。", "", true);
  }
}

function refreshTransparentHint() {
  var node = $("transparentHint");
  if (node && node.getAttribute("data-result")) return; // 保留最近一次结果提示
  setTransparentHint(transparentEnabled()
    ? "已开启：所有生图都会要求输出透明背景 PNG，置入图层时保留 Alpha 通道。"
    : "开启后：所有生图都会要求输出透明背景 PNG，置入图层时保留 Alpha 通道。", "", false);
}

function syncTransparentToggles() {
  var on = transparentEnabled();
  var boxes = document.querySelectorAll(".transparent-toggle");
  for (var i = 0; i < boxes.length; i++) {
    boxes[i].checked = on;
    var chip = boxes[i].parentNode;
    if (chip && String(chip.className).indexOf("toggle-chip") >= 0) {
      chip.className = "toggle-chip" + (on ? " on" : "");
    }
  }
  refreshTransparentHint();
}

function initTransparentToggles() {
  var boxes = document.querySelectorAll(".transparent-toggle");
  for (var i = 0; i < boxes.length; i++) {
    boxes[i].addEventListener("change", function () {
      try { window.localStorage.setItem(TRANSPARENT_STORE_KEY, this.checked ? "1" : "0"); } catch (e) {}
      var hint = $("transparentHint");
      if (hint) hint.removeAttribute("data-result");
      syncTransparentToggles();
      log(this.checked ? "透明背景已开启 · 所有生图都会要求带 Alpha 的 PNG" : "透明背景已关闭", this.checked ? "ok" : "");
    });
  }
  syncTransparentToggles();
}

function parseImageResponse(err, data, done) {
  if (err) { done(err); return; }
  if (data.error) { done(new Error("服务返回生成错误，请在服务管理面板查看详情")); return; }
  lastCleanup = data.cleanup || null;
  lastServedProvider = data.provider || "";
  var items = data.data || [];
  if (!items.length) { done(new Error("服务未返回本次生成结果")); return; }
  var images = [];
  for (var i = 0; i < items.length; i++) {
    if (!items[i] || typeof items[i].b64_json !== "string" || !items[i].b64_json) {
      done(new Error("服务未返回完整 b64_json 图片"));
      return;
    }
    images.push(items[i].b64_json);
  }
  // 记下本次服务返回的最后一张图：即使后面被防重复校验拦下或置入失败，
  // 「获取末图」也能把它强制取回来，不用重新生成。
  if (images.length) {
    lastGeneratedBase64 = images[images.length - 1];
    if (transparentEnabled()) setTransparentResult(pngAlphaState(images[0]));
  }
  done(null, images);
}

function requestImages(prompt, size, count, done) {
  var url = serviceUrl("/images/generations", true) +
    providerQuery() +
    modelQuery() +
    "&prompt=" + encodeURIComponent(withTransparent(prompt)) +
    "&n=" + encodeURIComponent(count) +
    "&response_format=b64_json";
  if (size !== "auto") url += "&size=" + encodeURIComponent(size);
  xhrJson("GET", url, {}, null, function (err, data) { parseImageResponse(err, data, done); });
}

function randomHex24() {
  var value = "";
  for (var i = 0; i < 24; i++) value += Math.floor(Math.random() * 16).toString(16);
  return value;
}

// 依据 base64 头部判断真实图片格式：ARK / 千问返回 JPEG，ChatGPT 返回 PNG。
function imageExtension(base64) {
  var head = String(base64 || "").slice(0, 16);
  if (head.indexOf("/9j/") === 0) return "jpg";
  if (head.indexOf("UklGR") === 0) return "webp";
  return "png";
}

function dataUriFor(base64) {
  var ext = imageExtension(base64);
  return "data:image/" + (ext === "jpg" ? "jpeg" : ext) + ";base64," + normalizeBase64(base64);
}

var TEMP_IMAGE_DIR = "C:/Users/Public/YobisCreator/out";

function cepStatOk(dir) {
  try {
    if (!window.cep || !window.cep.fs || typeof window.cep.fs.stat !== "function") return false;
    var info = window.cep.fs.stat(dir);
    return !!info && info.err === 0;
  } catch (error) { return false; }
}

// CEP's makedir may only create the last path segment, so a fresh machine fails
// on ".../YobisCreator/out" because the parent does not exist yet. Create the
// chain one level at a time and verify each step before writing images.
/* ------- 无 Node 时的 CDP 桥接：CEP 进程 + PowerShell -------
   有些 PS 2025 安装里 CEP 12 没把 Node 交给面板（hasNode=false、require 未定义），
   而 CDP 原本全走 Node 的 net/http，于是豆包网页版、多图注入、续期全都报
   「面板 Node 不可用」。这里改用 CEP 自带的 window.cep.process 起一个
   PowerShell 子进程做桥：面板写请求 JSON → 起进程 → 轮询结果文件。不依赖 Node。 */

var BRIDGE_SEQ = 0;

function bridgeAvailable() {
  return !!(window.cep && window.cep.process && window.cep.fs &&
    typeof window.cep.fs.writeFile === "function" &&
    typeof window.cep.process.createProcess === "function");
}

function extensionDirPath() {
  var href = String(window.location.href || "");
  var dir = href.replace(/^file:\/{2,3}/i, "").replace(/\/[^\/]*$/, "");
  try { dir = decodeURI(dir); } catch (e) {}
  return dir.replace(/\//g, "\\");
}

var PS_EXE_CACHE = "";

// CEP 的 createProcess 不做 PATH 查找，传裸名字会直接失败（CEP 返回 3）。
// 这里按常见安装位置探一遍，取第一个真实存在的可执行文件。
function findPowerShellExe() {
  if (PS_EXE_CACHE) return PS_EXE_CACHE;
  var candidates = [
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "C:\\Windows\\SysWOW64\\WindowsPowerShell\\v1.0\\powershell.exe",
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe"
  ];
  for (var i = 0; i < candidates.length; i++) {
    if (cepStatOk(candidates[i])) { PS_EXE_CACHE = candidates[i]; return PS_EXE_CACHE; }
  }
  return "";
}
function bridgeCall(spec, timeoutMs, done) {
  if (!bridgeAvailable()) { done(new Error("面板既没有 Node，也没有可用的 CEP 进程接口")); return; }
  var id = "cdp" + (++BRIDGE_SEQ) + "-" + (new Date().getTime());
  var reqPath = TEMP_IMAGE_DIR + "/" + id + ".req.json";
  var outPath = TEMP_IMAGE_DIR + "/" + id + ".out.json";
  var cmdFile = "";
  spec.timeoutMs = timeoutMs || 20000;
  try { window.cep.fs.deleteFile(outPath); } catch (e0) {}

  function cleanup() {
    try { window.cep.fs.deleteFile(reqPath); } catch (e1) {}
    try { window.cep.fs.deleteFile(outPath); } catch (e2) {}
    if (cmdFile) { try { window.cep.fs.deleteFile(cmdFile); } catch (e3) {} }
  }

  ensureTempDirectory(function (dirError) {
    if (dirError) { done(dirError); return; }
    var wrote = window.cep.fs.writeFile(reqPath, JSON.stringify(spec), window.cep.encoding.UTF8);
    if (!wrote || wrote.err !== 0) { done(new Error("桥接请求写入失败，请检查 " + TEMP_IMAGE_DIR + " 是否可写")); return; }
    var script = extensionDirPath() + "\\cdp-bridge.ps1";
    var psExe = findPowerShellExe();
    if (!psExe) {
      done(new Error("找不到 PowerShell：System32 / SysWOW64 / PowerShell 7 都没有，无法启用桥接"));
      return;
    }
    var winReq = reqPath.replace(/\//g, "\\");
    var winOut = outPath.replace(/\//g, "\\");
    var started = null;
    var spawnNote = "";
    try {
      var procArgs = [psExe, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Req", winReq, "-Out", winOut];
      started = window.cep.process.createProcess.apply(window.cep.process, procArgs);
    } catch (procError) {
      spawnNote = procError.message;
    }
    if ((!started || started.err !== 0) && !spawnNote) {
      // 有些 CEP 版本只收可执行文件路径、不吃参数：写一个 .cmd 启动器，把参数写进文件里
      var cmdPath = (TEMP_IMAGE_DIR + "/" + id + ".cmd").replace(/\//g, "\\");
      var cmdBody = "@echo off\r\n" +
        "\"" + psExe + "\" -NoProfile -ExecutionPolicy Bypass -File \"" + script +
        "\" -Req \"" + winReq + "\" -Out \"" + winOut + "\"" + "\r\n";
      window.cep.fs.writeFile(cmdPath, cmdBody, window.cep.encoding.UTF8);
      cmdFile = cmdPath;
      try { started = window.cep.process.createProcess(cmdPath); }
      catch (cmdError) { spawnNote = cmdError.message; }
    }
    if (!started || started.err !== 0) {
      done(new Error("无法启动桥接进程（CEP 返回 " + (started ? started.err : "无返回") +
        (spawnNote ? "：" + spawnNote : "") + "；已试 " + psExe + "）"));
      return;
    }
    var startedAt = new Date().getTime();
    var limit = spec.timeoutMs + 20000;
    var timer = window.setInterval(function () {
      var read = window.cep.fs.readFile(outPath, window.cep.encoding.UTF8);
      var text = (read && read.err === 0) ? String(read.data || "") : "";
      if (text) {
        window.clearInterval(timer);
        cleanup();
        var data;
        try { data = JSON.parse(text); } catch (parseError) { done(new Error("桥接返回内容异常")); return; }
        if (!data.ok) { done(new Error(data.error || "桥接执行失败")); return; }
        done(null, data.value, data.status);
        return;
      }
      if (new Date().getTime() - startedAt > limit) {
        window.clearInterval(timer);
        cleanup();
        done(new Error("桥接超时（" + Math.round(limit / 1000) + " 秒）"));
      }
    }, 200);
  });
}

function ensureTempDirectory(done) {
  if (cepStatOk(TEMP_IMAGE_DIR)) { done(null); return; }

  if (hasNode) {
    try {
      var fs = nodeRequire("fs");
      if (!fs.existsSync(TEMP_IMAGE_DIR)) fs.mkdirSync(TEMP_IMAGE_DIR, { recursive: true });
      if (fs.existsSync(TEMP_IMAGE_DIR)) { done(null); return; }
    } catch (nodeError) {}
  }

  try {
    if (!window.cep || !window.cep.fs || typeof window.cep.fs.makedir !== "function") {
      done(new Error("当前 CEP 未提供文件写入接口，请完全退出并重启 Photoshop"));
      return;
    }
    var segments = TEMP_IMAGE_DIR.split("/");
    var current = segments[0] + "/" + segments[1] + "/" + segments[2];
    for (var i = 3; i < segments.length; i++) {
      current += "/" + segments[i];
      if (cepStatOk(current)) continue;
      window.cep.fs.makedir(current);
      if (!cepStatOk(current)) {
        done(new Error("无法创建图片临时目录 " + current +
          "；请确认当前 Windows 用户对 C:\\Users\\Public 有写入权限，或让管理员预先建好该文件夹"));
        return;
      }
    }
    done(null);
  } catch (error) {
    done(new Error("创建图片临时目录失败：" + error.message));
  }
}

function writeBase64Temp(kind, base64, done) {
  ensureTempDirectory(function (dirError) {
    if (dirError) { done(dirError); return; }
    try {
      if (!window.cep || !window.cep.fs || !window.cep.encoding || typeof window.cep.fs.writeFile !== "function") {
        throw new Error("CEP 文件写入接口不可用，请完全重启 Photoshop");
      }
      var name = "yobis-" + kind + "-" + randomHex24() + ".png";
      var result = window.cep.fs.writeFile(TEMP_IMAGE_DIR + "/" + name, normalizeBase64(base64), window.cep.encoding.Base64);
      if (!result || result.err !== 0) {
        throw new Error("写入临时图片失败（CEP 错误 " + (result ? result.err : "unknown") + "）");
      }
      done(null, name);
    } catch (error) { done(error); }
  });
}

// 产品精修 / 生成背景的原图：优先用户选的文件，其次手动抓取的当前画面，最后自动抓取。
// 抓到后按原图比例计算目标尺寸，避免出图被拉成正方形。
var productReferences = { retouch: null, background: null };

function productRefNodes(kind) {
  return {
    state: $(kind + "RefState"),
    preview: $(kind + "RefPreview")
  };
}

function ratioLabel(width, height) {
  if (!(width > 0 && height > 0)) return "";
  var divisor = gcd(width, height) || 1;
  return (width / divisor) + ":" + (height / divisor);
}

function applyProductRefUI(kind, reference) {
  var nodes = productRefNodes(kind);
  if (!nodes.state) return;
  if (!reference) {
    nodes.state.textContent = "未取图";
    nodes.state.className = "test-result";
    if (nodes.preview) { nodes.preview.hidden = true; nodes.preview.removeAttribute("src"); }
    return;
  }
  nodes.state.textContent = "\u2713 " + reference.width + "×" + reference.height +
    " · " + ratioLabel(reference.width, reference.height);
  nodes.state.className = "test-result ok";
  if (nodes.preview) {
    nodes.preview.src = "data:image/png;base64," + normalizeBase64(reference.base64);
    nodes.preview.hidden = false;
  }
}

// 文生图的参考图是「可累加」的：可以反复点「拾取当前画面」，也可以在文件框里
// 一次选多张，列表最多 4 张。和产品精修的「一张原图」是两套独立状态。
var genReferences = [];
var GEN_REF_LIMIT = 6;

function genRefHash(base64) {
  var text = String(base64 || "");
  var hash = 0;
  for (var i = 0; i < text.length; i += 7) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  return hash + ":" + text.length;
}

function renderGenReferences() {
  var box = $("genRefPreviewContainer");
  var counter = $("genRefCount");
  if (counter) counter.textContent = genReferences.length + " / " + GEN_REF_LIMIT + " 张";
  if (!box) return;
  box.innerHTML = "";
  for (var i = 0; i < genReferences.length; i++) {
    box.appendChild(genRefChip(genReferences[i], i, null, reorderGenReference));
  }
  box.hidden = genReferences.length === 0;
  // 参考图增删会影响「原图比例」的取值，同步刷新尺寸说明。
  if (typeof refreshSizeSummary === "function") refreshSizeSummary();
}

function genRefChip(reference, index, onRemove, onReorder) {
  var chip = document.createElement("div");
  chip.className = "ref-chip";
  chip.setAttribute("draggable", "true");
  chip.setAttribute("data-index", String(index));
  chip.title = "拖动可调整参考图顺序";

  var image = document.createElement("img");
  image.src = "data:image/png;base64," + normalizeBase64(reference.base64);
  image.alt = "参考图 " + (index + 1);
  image.draggable = false;
  chip.appendChild(image);

  var label = document.createElement("span");
  label.className = "ref-chip-label";
  label.textContent = (index + 1) + " · " + reference.width + "×" + reference.height;
  chip.appendChild(label);

  var remove = document.createElement("button");
  remove.type = "button";
  remove.className = "ref-chip-remove";
  remove.title = "移除这张参考图";
  remove.textContent = "×";
  remove.onclick = function () { (onRemove || removeGenReference)(index); };
  chip.appendChild(remove);

  if (onReorder) {
    chip.addEventListener("dragstart", function (event) {
      try {
        event.dataTransfer.setData("text/plain", String(index));
        event.dataTransfer.effectAllowed = "move";
      } catch (e) {}
      chip.className = "ref-chip dragging";
    });
    chip.addEventListener("dragend", function () { chip.className = "ref-chip"; });
    chip.addEventListener("dragover", function (event) {
      event.preventDefault();
      if (chip.className.indexOf("ref-chip-over") < 0) chip.className = "ref-chip ref-chip-over";
    });
    chip.addEventListener("dragleave", function () { chip.className = "ref-chip"; });
    chip.addEventListener("drop", function (event) {
      event.preventDefault();
      chip.className = "ref-chip";
      var from = -1;
      try { from = Number(event.dataTransfer.getData("text/plain")); } catch (e2) {}
      if (!isNaN(from) && from >= 0) onReorder(from, index);
    });
  }
  return chip;
}

function reorderGenReference(from, to) {
  if (isNaN(from) || from === to || from < 0 || from >= genReferences.length ||
      to < 0 || to >= genReferences.length) return;
  var item = genReferences.splice(from, 1)[0];
  genReferences.splice(to, 0, item);
  renderGenReferences();
  log("参考图顺序已调整 · 第 " + (from + 1) + " 张移到第 " + (to + 1) + " 位", "ok");
}

function removeGenReference(index) {
  if (index < 0 || index >= genReferences.length) return;
  genReferences.splice(index, 1);
  renderGenReferences();
  log("已移除参考图，剩 " + genReferences.length + " 张", "busy");
}

function clearGenReferences() {
  if (!genReferences.length) return;
  genReferences = [];
  renderGenReferences();
}

function pushGenReference(reference, label) {
  if (!reference || !reference.base64) return;
  if (genReferences.length >= GEN_REF_LIMIT) {
    log("参考图最多 " + GEN_REF_LIMIT + " 张，已忽略" + (label ? "：" + label : ""), "busy");
    return;
  }
  var base64 = normalizeBase64(reference.base64);
  var key = genRefHash(base64);
  for (var i = 0; i < genReferences.length; i++) {
    if (genReferences[i].key === key) {
      log("这张参考图已经在列表里了" + (label ? "：" + label : ""), "busy");
      return;
    }
  }
  genReferences.push({
    base64: base64,
    width: Number(reference.width) || 0,
    height: Number(reference.height) || 0,
    key: key,
    source: reference.source || "canvas"
  });
  renderGenReferences();
  log("已添加参考图 " + genReferences.length + "/" + GEN_REF_LIMIT +
    " · " + reference.width + "×" + reference.height +
    " · " + ratioLabel(reference.width, reference.height), "ok");
}

// 反复点这个按钮会一张张往列表里加，不覆盖之前的。
function captureGenReference() {
  var button = $("btnCaptureGenRef");
  if (genReferences.length >= GEN_REF_LIMIT) {
    log("参考图最多 " + GEN_REF_LIMIT + " 张，先移除一张再拾取", "busy");
    return;
  }
  if (button) { button.disabled = true; button.textContent = "抓取中…"; }
  jsxCall("YOBIS_exportMergedReference()", function (error, exported) {
    if (button) { button.disabled = false; button.textContent = "拾取当前画面"; }
    if (error) { log("拾取当前画面失败：" + error.message, "err"); return; }
    readLocalFileBase64(exported.path, function (readError, base64) {
      deleteLocalFile(exported.path);
      if (readError) { log("读取当前画面失败：" + readError.message, "err"); return; }
      var width = Number(exported.width) || 0;
      var height = Number(exported.height) || 0;
      if (!(width > 0 && height > 0)) { log("未能读取当前画面尺寸", "err"); return; }
      pushGenReference({ base64: base64, width: width, height: height, source: "canvas" }, "当前画面");
    });
  });
}

function addGenReferenceFiles(files) {
  var list = [];
  for (var i = 0; i < files.length; i++) list.push(files[i]);
  if (!list.length) return;
  var cursor = 0;
  function step() {
    if (cursor >= list.length) { renderGenReferences(); return; }
    if (genReferences.length >= GEN_REF_LIMIT) {
      log("参考图已达上限 " + GEN_REF_LIMIT + " 张，其余文件未加入", "busy");
      return;
    }
    var file = list[cursor++];
    fileToBase64(file, function (error, base64) {
      if (error) { log("读取 " + file.name + " 失败：" + error.message, "err"); step(); return; }
      measureBase64(base64, file.type, function (sizeError, width, height) {
        if (sizeError) { log("无法识别 " + file.name + " 的尺寸", "err"); step(); return; }
        pushGenReference({ base64: base64, width: width, height: height, source: "file" }, file.name);
        step();
      });
    });
  }
  step();
}

// 把参考图逐张落成本地临时文件：服务端只接受文件名，不接受 base64 查询串。
function prepareGenReferenceFiles(done, refsOverride) {
  var refs = (refsOverride || genReferences).slice(0, GEN_REF_LIMIT);
  if (!refs.length) { done(null, []); return; }
  var names = [];
  var cursor = 0;
  function step() {
    if (cursor >= refs.length) { done(null, names); return; }
    writeBase64Temp("upload", refs[cursor++].base64, function (error, name) {
      if (error) { done(error); return; }
      names.push(name);
      step();
    });
  }
  step();
}

function requestReferenceGenerate(prompt, imageNames, size, count, done) {
  var url = serviceUrl("/images/edits/local-multi", true) +
    providerQuery() +
    modelQuery() +
    "&images=" + encodeURIComponent(imageNames.join(",")) +
    "&n=" + encodeURIComponent(count) +
    "&prompt=" + encodeURIComponent(withTransparent(prompt));
  if (size && size !== "auto") url += "&size=" + encodeURIComponent(size);
  xhrJson("GET", url, {}, null, function (err, data) { parseImageResponse(err, data, done); });
}

function captureProductReference(kind, done) {
  var nodes = productRefNodes(kind);
  if (nodes.state) { nodes.state.textContent = "正在抓取当前画面…"; nodes.state.className = "test-result"; }
  jsxCall("YOBIS_exportMergedReference()", function (error, exported) {
    if (error) { applyProductRefUI(kind, null); if (done) done(error); return; }
    readLocalFileBase64(exported.path, function (readError, base64) {
      deleteLocalFile(exported.path);
      if (readError) { applyProductRefUI(kind, null); if (done) done(readError); return; }
      var width = Number(exported.width) || 0;
      var height = Number(exported.height) || 0;
      if (!(width > 0 && height > 0)) {
        applyProductRefUI(kind, null);
        if (done) done(new Error("未能读取当前画面尺寸"));
        return;
      }
      var reference = {
        base64: base64, width: width, height: height,
        docId: String(exported.docId || ""), source: "canvas"
      };
      productReferences[kind] = reference;
      applyProductRefUI(kind, reference);
      log("已取当前画面作原图 · " + width + "×" + height + " px · 比例 " + ratioLabel(width, height), "ok");
      if (done) done(null, reference);
    });
  });
}

// 量出上传图片的像素尺寸：比例要从真实数据来，不能靠猜。
function measureBase64(base64, mime, done) {
  var probe = new Image();
  probe.onload = function () {
    done(null, probe.naturalWidth || probe.width, probe.naturalHeight || probe.height);
  };
  probe.onerror = function () { done(new Error("无法读取图片尺寸")); };
  probe.src = "data:" + (mime || "image/png") + ";base64," + normalizeBase64(base64);
}

function resolveProductImage(kind, file, done) {
  if (file) {
    fileToBase64(file, function (error, base64) {
      if (error) { done(error); return; }
      measureBase64(base64, file.type, function (sizeError, width, height) {
        if (sizeError) { done(sizeError); return; }
        done(null, { base64: base64, width: width, height: height, source: "file" });
      });
    });
    return;
  }
  var cached = productReferences[kind];
  if (cached && cached.base64) { done(null, cached); return; }
  captureProductReference(kind, function (error, reference) {
    if (error) { done(error); return; }
    done(null, reference);
  });
}

// 目标尺寸：保持参考图比例，按通道像素上限等比缩小；ChatGPT 不传尺寸。
function editTargetSize(width, height) {
  var provider = selectedProvider();
  var cap = 0;
  if (provider === "ark") cap = 4624220;
  else if (provider === "qwen") cap = 4194304;
  if (!(width > 0 && height > 0)) return "";
  var targetW = width;
  var targetH = height;
  if (cap > 0 && targetW * targetH > cap) {
    var scale = Math.sqrt(cap / (targetW * targetH));
    targetW = Math.floor(targetW * scale);
    targetH = Math.floor(targetH * scale);
  }
  targetW -= targetW % 2;
  targetH -= targetH % 2;
  if (targetW < 2 || targetH < 2) return "";
  if (provider === "chatgpt") return "";
  return targetW + "x" + targetH;
}

function requestImageEdit(prompt, imageName, size, done) {
  var url = serviceUrl("/images/edits/local", true) +
    providerQuery() +
    modelQuery() +
    "&image=" + encodeURIComponent(imageName) +
    "&prompt=" + encodeURIComponent(withTransparent(prompt));
  if (size) url += "&size=" + encodeURIComponent(size);
  xhrJson("GET", url, {}, null, function (err, data) { parseImageResponse(err, data, done); });
}

function requestRetouchPrompt(imageName, done) {
  var url = serviceUrl("/images/retouch-prompt/local", true) +
    "&image=" + encodeURIComponent(imageName);
  xhrJson("GET", url, {}, null, function (err, data) {
    if (err) { done(err); return; }
    if (!data || typeof data.prompt !== "string" || !data.prompt.replace(/^\\s+|\\s+$/g, "")) {
      done(new Error("识别服务没有返回可用提示词"));
      return;
    }
    lastCleanup = data.cleanup || null;
    done(null, data.prompt.replace(/^\\s+|\\s+$/g, ""));
  });
}

function runRetouchPrompt() {
  if (jobTimer) { log("已有任务在进行中，先停止或等待完成", "busy"); return; }
  if (!configKey()) {
    log("正在连接本机服务…", "busy");
    loadPanelConfig(function (error) { if (error) log(error.message, "err"); else runRetouchPrompt(); });
    return;
  }
  var file = $("retouchImage").files && $("retouchImage").files[0];
  if (!file) { log("请先选择产品原图", "err"); return; }

  // 识别结果会写入提示词框。已有手写内容时要求二次点击确认，避免白丢一段精修要求。
  var existing = $("retouchPrompt").value.replace(/^\s+|\s+$/g, "");
  var now = new Date().getTime();
  if (existing && now > promptOverwriteArmedUntil) {
    promptOverwriteArmedUntil = now + 20000;
    log("提示词框已有内容：20 秒内再点一次「自动识别并生成提示词」才会覆盖", "busy");
    return;
  }
  promptOverwriteArmedUntil = 0;

  fileToBase64(file, function (readError, image) {
    if (readError) { log(readError.message, "err"); return; }
    startJob("产品识别 · 生成精修提示词");
    setBusy(true);
    setStep("正在读取并识别产品图片", null);
    var seq = currentJobSeq();
    writeBase64Temp("upload", image, function (tempError, imageName) {
      if (isJobStale(seq)) return;
      if (tempError) { failJob(tempError.message); return; }
      requestRetouchPrompt(imageName, function (requestError, prompt) {
        if (isJobStale(seq)) return;
        if (stopRequested) { failJob("已停止，原提示词保持不变"); return; }
        if (requestError) { failJob(requestError.message); return; }
        $("retouchPrompt").value = prompt;
        updateCleanupState();
        finishJob("识别完成 · 提示词已填入，可继续修改");
      });
    });
  });
}

function fileToBase64(file, done) {
  if (!file) { done(new Error("请选择一张图片")); return; }
  if (file.size > 20 * 1024 * 1024) { done(new Error("图片不能超过 20 MB")); return; }
  var reader = new FileReader();
  reader.onload = function () {
    var value = String(reader.result || "");
    if (!/^data:image\/(png|jpeg|webp);base64,/i.test(value)) {
      done(new Error("仅支持 PNG、JPEG 或 WebP 图片"));
      return;
    }
    done(null, value.slice(value.indexOf(",") + 1));
  };
  reader.onerror = function () { done(new Error("读取图片失败")); };
  reader.readAsDataURL(file);
}

function configBase() {
  return $("apiBase").value.replace(/^\s+|\s+$/g, "").replace(/\/+$/, "");
}

function configKey() {
  return $("apiKey").value.replace(/^\s+|\s+$/g, "");
}

// CEP 里带 Authorization 的请求会触发浏览器的 CORS 预检，而预检结果会被缓存，
// 一旦缓存过失败结果就会一直 0ms 报错。这里把 key 与会话放到查询串，配合
// text/plain 请求体，构成“简单请求”，浏览器不预检，和已经可用的 GET 走同一条路。
function serviceUrl(path, withSession) {
  var url = configBase() + path + "?api_key=" + encodeURIComponent(configKey());
  if (withSession) url += "&session=" + encodeURIComponent(SESSION_ID);
  return url;
}

function validateConfig() {
  var base = configBase();
  if (!base) throw new Error("请填写本机服务地址");
  var protocol = base.split("://")[0];
  if (protocol !== "http" && protocol !== "https") throw new Error("服务地址必须以 http(s):// 开头");
  if (protocol === "http" && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(base)) {
    throw new Error("远程地址请使用 HTTPS，避免明文传输 API Key");
  }
  if (!configKey()) throw new Error("本机服务密钥尚未读取，请先测试连接");
  return base;
}

// ---------- placing ----------

function writeTemp(base64, done) {
  var clean = normalizeBase64(base64);
  // 豆包/千问返回 JPEG，ChatGPT 返回 PNG；写盘时用真实扩展名，避免 PS 误判格式。
  var ext = imageExtension(clean);
  var name = "yobis-" + new Date().getTime() + "-" + Math.floor(Math.random() * 100000) + "." + ext;

  if (hasNode) {
    try {
      var fs = nodeRequire("fs");
      var path = nodeRequire("path");
      var os = nodeRequire("os");
      var dir = path.join(os.tmpdir(), "YobisCreator");
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      var full = path.join(dir, name);
      fs.writeFileSync(full, Buffer.from(clean, "base64"));
      done(null, full.replace(/\\/g, "/"));
      return;
    } catch (nodeError) {
      if (!(window.cep && window.cep.fs && typeof window.cep.fs.writeFile === "function")) {
        done(new Error("写入临时图片失败：" + nodeError.message));
        return;
      }
    }
  }

  // CEP's native file API works even when the CEF Node integration is absent.
  ensureTempDirectory(function (dirError) {
    if (dirError) { done(dirError); return; }
    try {
      if (!window.cep || !window.cep.fs || typeof window.cep.fs.writeFile !== "function") {
        done(new Error("当前 CEP 未提供文件写入接口，请重新运行安装脚本并完全重启 Photoshop"));
        return;
      }
      var fullPath = TEMP_IMAGE_DIR + "/" + name;
      var encoding = window.cep.encoding && window.cep.encoding.Base64;
      if (encoding === undefined || encoding === null) {
        done(new Error("当前 CEP 未提供 Base64 文件编码支持"));
        return;
      }
      var result = window.cep.fs.writeFile(fullPath, clean, encoding);
      if (!result || typeof result.err !== "number" || result.err !== 0) {
        done(new Error("CEP 写入图片失败（错误 " + (result ? result.err : "unknown") + "）"));
        return;
      }
      done(null, fullPath);
    } catch (cepError) {
      done(new Error("CEP 写入临时图片失败：" + cepError.message));
    }
  });
}

function placeImage(base64, layerName, mode, snapshot, done) {
  writeTemp(base64, function (err, filePath) {
    if (err) { done(err); return; }
    var safeName = String(layerName).replace(/["\\]/g, " ").slice(0, 60);
    var docId = snapshot && snapshot.docId ? String(snapshot.docId) : "";
    var selection = snapshot && snapshot.selection ? String(snapshot.selection) : "";
    var script = "YOBIS_placeFile(" + JSON.stringify(filePath) + "," + JSON.stringify(safeName) + "," +
      JSON.stringify(mode) + "," + JSON.stringify(docId) + "," + JSON.stringify(selection) + ")";
    jsxCall(script, function (placeErr, info) {
      done(placeErr, info);
    });
  });
}

// 原生图层：按 bounding_box 缩放并平移到画布坐标，适合裁剪过的图层图。
function placeLayerAt(base64, layerName, box, snapshot, done) {
  writeTemp(base64, function (err, filePath) {
    if (err) { done(err); return; }
    var safeName = String(layerName).replace(/["\\]/g, " ").slice(0, 60);
    var docId = snapshot && snapshot.docId ? String(snapshot.docId) : "";
    var script = "YOBIS_placeLayerAt(" + JSON.stringify(filePath) + "," + JSON.stringify(safeName) + "," +
      Number(box.x || 0) + "," + Number(box.y || 0) + "," +
      Number(box.width || 1) + "," + Number(box.height || 1) + "," + JSON.stringify(docId) + ")";
    jsxCall(script, function (placeErr, info) {
      done(placeErr, info);
    });
  });
}

// 请求原生图层拆分（当前仅豆包/即梦通道支持）。
function requestLayers(imageName, size, done) {
  var url = serviceUrl("/images/layers/local", true) +
    providerQuery() +
    "&image=" + encodeURIComponent(imageName) +
    "&size=" + encodeURIComponent(size || "2K");
  xhrJson("GET", url, {}, null, function (err, data) {
    if (err) { done(err); return; }
    if (!data || !data.data || !data.data.length) { done(new Error("图层拆分没有返回任何图层")); return; }
    done(null, data.data);
  });
}

// ---------- ui ----------

function log(text, kind) {
  $("log").textContent = text;
  $("log").className = "status " + (kind || "");
}

function setBusy(value) {
  var fields = document.querySelectorAll("button,input,textarea,select");
  for (var i = 0; i < fields.length; i++) {
    var id = fields[i].id;
    var isChrome = id === "btnTheme" || id === "btnReload" || String(fields[i].className).indexOf("dock-item") >= 0;
    if (id !== "btnCleanup" && id !== "btnStop" && !isChrome) fields[i].disabled = value;
  }
  $("btnCleanup").disabled = value || !lastCleanup || !(Number(lastCleanup.pending_manual) || Number((lastCleanup.automatic || {}).failed));
  $("btnReopenEnhanced").disabled = value || !lastEnhancedPath || !lastEnhancedSize;
}

function updateCleanupState() {
  var cleanup = lastCleanup || {};
  var automatic = cleanup.automatic || {};
  var pending = Number(cleanup.pending_manual) || 0;
  var failed = Number(automatic.failed) || 0;
  $("btnCleanup").disabled = pending + failed === 0;
  if (!lastCleanup) {
    $("cleanupNote").textContent = "生成后才会记录本会话的对话；资源库与回收站：服务未提供删除接口。";
    return;
  }
  $("cleanupNote").textContent =
    "自动清理已移出历史 " + (Number(automatic.removed) || 0) + " 条，待手动重试 " + pending +
    " 条。资源库与回收站：服务未提供删除接口，未执行。";
}

function renderLayerInputs() {
  var old = [];
  var existing = document.querySelectorAll(".layer-prompt");
  for (var i = 0; i < existing.length; i++) old.push(existing[i].value);
  var count = Number($("layerCount").value);
  $("layerCountValue").textContent = String(count);
  var host = $("layerPrompts");
  while (host.firstChild) host.removeChild(host.firstChild);
  for (var j = 0; j < count; j++) {
    var label = document.createElement("label");
    label.className = "layer-prompt-label";
    label.htmlFor = "layer-" + j;
    label.textContent = "第 " + (j + 1) + " 层";
    var input = document.createElement("textarea");
    input.id = "layer-" + j;
    input.className = "layer-prompt";
    input.rows = 2;
    input.placeholder = ["背景：柔和摄影环境", "主体：独立产品，保留原构图", "光效：高光与阴影"][j] || "描述这一层的内容";
    input.value = old[j] || "";
    host.appendChild(label);
    host.appendChild(input);
  }
}

function layerDescriptions() {
  var count = Number($("layerCount").value);
  var nodes = document.querySelectorAll(".layer-prompt");
  var values = [];
  for (var i = 0; i < count; i++) {
    var text = nodes[i] ? nodes[i].value.replace(/^\s+|\s+$/g, "") : "";
    if (!text) throw new Error("请填写第 " + (i + 1) + " 层的描述");
    values.push(text);
  }
  return values;
}

/* ------- 一键反推提示词（只服务文生图，通用画面） -------
   电商板块「主图详情页工坊」的画面识别保持原样：仍走服务端 scene 指令 +
   平台规范。文生图这边只补一个通用画面反推，两套互不混用。
   服务的视觉识别指令写死成「电商主图/详情页」，所以把下面的通用预设通过
   platform 参数送进真正发给视觉模型的指令里，覆盖掉电商限定。
   实测模型会按预设输出一段可直接生图的中文提示词，且可见 Logo 原样引用。 */

// 想调整反推风格就改这里；也可以在面板控制台执行
// localStorage.setItem('yobis.cep.reverse-preset', '你的预设') 临时覆盖，不必改代码。
var REVERSE_PRESET_KEY = "yobis.cep.reverse-preset";
var REVERSE_PROMPT_PRESET = [
  "通用画面反推（忽略电商/平台规范）。",
  "【最高优先级】忽略前文关于电商主图或详情页的限定，把这张图当作任意题材的画面做提示词反推；你是资深视觉提示词工程师，只输出一段可直接粘贴进文生图模型的简体中文提示词。",
  "【必须按画面实际覆盖】主体与数量、形态与关键细节；构图与视角（景别、机位、位置关系、留白）；场景与背景；光线（方向、质感、明暗与阴影）；色彩基调与配色关系；材质与表面处理；风格与媒介（摄影 / 3D 渲染 / 插画 / 平面海报等，按画面判断）；镜头与画质（焦段、景深、锐度，只写可见证据）；画面氛围与情绪；画面里真实可见的文字、Logo、参数与版式（原样写出，不翻译、不改写）。",
  "【硬约束】只描述真实可见内容，不猜测品牌、用途、参数或不可见细节；不编造不存在的元素；不写“这张图”“建议”“以下是”等解释或开场白；不分点、不用 Markdown、不加标题和引号；输出为一段连续中文，200–350 字；结尾不要附加负面清单。",
  "【输出】只输出提示词本身。"
].join("");
var reverseOverwriteArmedUntil = 0;

function reversePreset() {
  try {
    var saved = window.localStorage.getItem(REVERSE_PRESET_KEY);
    if (saved && saved.replace(/^\s+|\s+$/g, "")) return saved;
  } catch (e) {}
  return REVERSE_PROMPT_PRESET;
}

function setReverseState(text, kind) {
  var node = $("reversePromptState");
  if (!node) return;
  node.textContent = text;
  node.className = "test-result" + (kind ? " " + kind : "");
}

// 模型偶尔会带 Markdown、标题或开场白，填进画面描述前统一清成一段纯文本。
function cleanReversePrompt(text) {
  var value = String(text || "").replace(/^\s+|\s+$/g, "");
  value = value.replace(/^```[a-zA-Z]*\s*/, "").replace(/```\s*$/, "");
  value = value.replace(/^(提示词|画面描述|反推结果|输出|以下是|下面是)[：:]\s*/, "");
  value = value.replace(/^["'“‘]+/, "").replace(/["'”’]+$/, "");
  value = value.replace(/\s*\n\s*/g, " ");
  value = value.replace(/ {2,}/g, " ");
  return value.replace(/^\s+|\s+$/g, "").slice(0, 1200);
}

// 不带 providerQuery：视觉识别走服务默认且已验证可用的通道，
// 免得当前生图通道是网页版时把反推也带偏。
function requestReversePrompt(imageName, done) {
  var url = serviceUrl("/images/describe/local", true) +
    "&image=" + encodeURIComponent(imageName) +
    "&mode=scene" +
    "&platform=" + encodeURIComponent(reversePreset());
  xhrJson("GET", url, {}, null, function (err, data) {
    if (err) { done(err); return; }
    if (data && data.cleanup) lastCleanup = data.cleanup;
    var text = cleanReversePrompt(data && data.text);
    if (!text) { done(new Error("识别服务没有返回可用提示词")); return; }
    done(null, text);
  });
}

function reverseFallbackPrompt(width, height) {
  return [
    "【主体】画面主体是什么、数量、形态与关键细节。",
    "【构图与视角】景别、机位、位置关系、留白。",
    "【场景与背景】场景、环境、背景元素。",
    "【光线】光向、光质、明暗与阴影。",
    "【色彩】基调与配色关系。",
    "【材质】材质与表面处理。",
    "【风格与媒介】摄影 / 3D 渲染 / 插画 / 平面海报。",
    "【镜头与画质】焦段、景深、锐度。",
    "【文字与版式】画面里真实可见的文字、Logo、参数，原样写出。",
    "（当前画面 " + (width > 0 ? width + "×" + height : "尺寸未知") + "，已自动加入参考图；请把占位替换成实际观察后再生成。）"
  ].join("");
}

function runReversePrompt() {
  if (jobTimer) { log("已有任务在进行中，先停止或等待完成", "busy"); return; }
  if (!configKey()) {
    log("正在连接本机服务…", "busy");
    loadPanelConfig(function (error) { if (error) log(error.message, "err"); else runReversePrompt(); });
    return;
  }
  var field = $("prompt");
  var existing = field.value.replace(/^\s+|\s+$/g, "");
  var now = new Date().getTime();
  if (existing && now > reverseOverwriteArmedUntil) {
    reverseOverwriteArmedUntil = now + 20000;
    setReverseState("画面描述已有内容，20 秒内再点一次覆盖", "");
    log("画面描述已有内容：20 秒内再点一次「一键反推提示词」才会覆盖", "busy");
    return;
  }
  reverseOverwriteArmedUntil = 0;

  setReverseState("正在抓取当前画面…", "");
  jsxCall("YOBIS_exportMergedReference()", function (error, exported) {
    if (error) { setReverseState("✕ " + error.message, "err"); log("反推失败：" + error.message, "err"); return; }
    readLocalFileBase64(exported.path, function (readError, base64) {
      deleteLocalFile(exported.path);
      if (readError) { setReverseState("✕ " + readError.message, "err"); log("反推失败：" + readError.message, "err"); return; }
      var width = Number(exported.width) || 0;
      var height = Number(exported.height) || 0;
      startJob("一键反推提示词 · 当前画面 → 画面描述");
      setBusy(true);
      setStep("1/2 上传当前画面并按通用预设反推", 0.2);
      var seq = currentJobSeq();
      writeBase64Temp("upload", base64, function (tempError, imageName) {
        if (isJobStale(seq)) return;
        if (tempError) { setReverseState("✕ " + tempError.message, "err"); failJob(tempError.message); return; }
        setStep("2/2 视觉模型正在反推（通常 10–60 秒）", 0.45);
        requestReversePrompt(imageName, function (requestError, text) {
          if (isJobStale(seq)) return;
          if (stopRequested) { failJob("已停止，画面描述保持不变"); setReverseState("已停止", "err"); return; }
          if (requestError) {
            field.value = reverseFallbackPrompt(width, height);
            if (width > 0 && height > 0) {
              pushGenReference({ base64: base64, width: width, height: height, source: "canvas" }, "反推时抓取的当前画面");
            }
            setReverseState("识别未完成，已填入模板 · 当前画面已进参考图", "err");
            failJob(requestError.message + "；已填入可编辑模板并把当前画面加入参考图");
            return;
          }
          field.value = text;
          setReverseState("✓ 已预填入画面描述 · " + text.length + " 字 · 可修改", "ok");
          finishJob("反推完成 · 提示词已预填入画面描述（" + text.length + " 字）");
        });
      });
    });
  });
}

/* ------- 获取末图：强制从网页会话里取最后一张已生成的图 -------
   网页版通道有时图已经在页面里生成好了，但服务的「点发送 → 等出图」流程
   没读回来。这里绕过生成动作，直接连浏览器调试端口读页面里最后一张结果图，
   再按文生图当前设置的置入方式放进 PS：不重新生成、不消耗额度。
   过滤规则沿用服务注入豆包页面的脚本：域名 + 尺寸 + 排除加载/思考中的占位图。 */

var CDP_PORT = 9222;
var CDP_MAX_IMAGE_BYTES = 40 * 1024 * 1024;

function bufferAlloc(size) {
  return Buffer.alloc ? Buffer.alloc(size) : new Buffer(size);
}

function bufferFromText(text) {
  return Buffer.from ? Buffer.from(text, "utf8") : new Buffer(text, "utf8");
}

function setLastImageState(text, kind) {
  var node = $("lastImageState");
  if (!node) return;
  node.textContent = text;
  node.className = "test-result" + (kind ? " " + kind : "");
}

function timeLabel() {
  var now = new Date();
  function pad(value) { return (value < 10 ? "0" : "") + value; }
  return pad(now.getHours()) + ":" + pad(now.getMinutes());
}

function placeModeShort(mode) {
  if (mode === "selection") return "贴合选区";
  if (mode === "newdoc") return "新建文档 · 保原比例";
  if (mode === "openfile") return "在新文件中打开";
  return "铺满当前画布";
}

// 调试端口的 HTTP 端点：取页面列表。用 Node 直连，不受面板同源限制。
function cdpHttpText(path, done) {
  if (!hasNode && bridgeAvailable()) {
    bridgeCall({ op: "http", method: "GET", port: CDP_PORT, path: path }, 12000, function (bridgeErr, text) {
      if (bridgeErr) {
        done(new Error(bridgeErr.message + "｜调试端口 " + CDP_PORT + "，请先双击「启动网页版浏览器.bat」"));
        return;
      }
      done(null, text);
    });
    return;
  }
  var httpLib;
  try { httpLib = nodeRequire("http"); }
  catch (e) { done(new Error("面板 Node 不可用，无法连接浏览器调试端口：" + (e && e.message) + "；环境 " + nodeEnvInfo())); return; }
  var settled = false;
  function finish(err, text) {
    if (settled) return;
    settled = true;
    done(err, text);
  }
  var req = httpLib.get({ hostname: "127.0.0.1", port: CDP_PORT, path: path }, function (res) {
    var text = "";
    res.on("data", function (chunk) { text += chunk.toString("utf8"); });
    res.on("end", function () { finish(null, text); });
  });
  req.on("error", function (error) {
    finish(new Error("连不上浏览器调试端口 " + CDP_PORT + "：" + error.message + "；请先双击「启动网页版浏览器.bat」"));
  });
  req.setTimeout(5000, function () {
    try { req.destroy(); } catch (e2) {}
    finish(new Error("浏览器调试端口响应超时"));
  });
}

function cdpListPages(done) {
  cdpHttpText("/json/list", function (err, text) {
    if (err) { done(err); return; }
    var list;
    try { list = JSON.parse(text); }
    catch (parseError) { done(new Error("调试端口返回内容异常，请重启网页版浏览器")); return; }
    if (!list || !list.length) { done(new Error("浏览器调试端口里没有打开的页面")); return; }
    var preferred = [], others = [];
    for (var i = 0; i < list.length; i++) {
      var target = list[i];
      if (!target || target.type !== "page" || !target.webSocketDebuggerUrl) continue;
      var url = String(target.url || "");
      if (!/^https?:/i.test(url) || /devtools|about:blank/i.test(url)) continue;
      if (/doubao\.com\/chat|chatgpt\.com|qwen|tongyi|qianwen\.com|gemini\.google\.com|jimeng\.jianying\.com|lovart\.ai/i.test(url)) preferred.push(target);
      else others.push(target);
    }
    var pages = preferred.concat(others).slice(0, 6);
    if (!pages.length) { done(new Error("浏览器里没有找到可用的对话页面")); return; }
    done(null, pages);
  });
}

// 一次 CDP 会话里按序发多条命令。commands 每项可以是对象，也可以是
// function(prevResults) 返回对象，便于后一步用前一步拿到的 nodeId。
function cdpCommands(wsUrl, commands, timeoutMs, done) {
  if (!hasNode && bridgeAvailable()) {
    var staticList = [];
    for (var si = 0; si < commands.length; si++) {
      if (typeof commands[si] === "function") {
        done(new Error("内部错误：桥接模式不支持动态命令"));
        return;
      }
      staticList.push(commands[si]);
    }
    bridgeCall({ op: "commands", ws: wsUrl, commands: staticList }, timeoutMs || 30000, function (bridgeErr, value) {
      if (bridgeErr) { done(new Error(bridgeErr.message)); return; }
      done(null, Array.isArray(value) ? value : [value]);
    });
    return;
  }
  var net, crypto, urlLib;
  try {
    net = nodeRequire("net");
    crypto = nodeRequire("crypto");
    urlLib = nodeRequire("url");
  } catch (e) {
    done(new Error("面板 Node 模块不可用，无法连接浏览器调试端口"));
    return;
  }
  var parsed = urlLib.parse(wsUrl);
  var host = parsed.hostname || "127.0.0.1";
  var port = Number(parsed.port) || CDP_PORT;
  var wsPath = parsed.path || "/";
  var key = crypto.randomBytes(16).toString("base64");
  var sock = net.connect(port, host);
  var buf = bufferAlloc(0);
  var handshaken = false, finished = false, frameText = "";
  var results = [], step = 0;
  var timer = window.setTimeout(function () { finish(new Error("浏览器调试端口响应超时")); }, timeoutMs || 30000);

  function finish(err) {
    if (finished) return;
    finished = true;
    window.clearTimeout(timer);
    try { sock.destroy(); } catch (e2) {}
    done(err, results);
  }

  function sendFrame(text) {
    var payload = bufferFromText(text), len = payload.length, head;
    if (len < 126) { head = bufferAlloc(2); head[1] = 0x80 | len; }
    else if (len < 65536) { head = bufferAlloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
    else { head = bufferAlloc(10); head[1] = 0x80 | 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
    head[0] = 0x81;
    var mask = crypto.randomBytes(4), masked = bufferAlloc(len);
    for (var i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    sock.write(Buffer.concat([head, mask, masked]));
  }

  // 让静态命令也能引用前一步结果：@root 取 DOM.getDocument 的根节点，@prev 取上一步 nodeId。
  // 解析不到节点时换成空执行，避免拿 nodeId=0 去调 CDP 把连接挂住。
  function resolveNodeMacro(spec, sofar) {
    if (!spec || !spec.params || spec.params.nodeId === undefined) return spec;
    var want = spec.params.nodeId;
    if (want !== "@root" && want !== "@prev") return spec;
    var nodeId = 0;
    if (want === "@root") nodeId = (sofar[0] && sofar[0].root && sofar[0].root.nodeId) || 0;
    else nodeId = (sofar.length && sofar[sofar.length - 1] && sofar[sofar.length - 1].nodeId) || 0;
    if (!nodeId) return { method: "Runtime.evaluate", params: { expression: "0", returnByValue: true } };
    spec.params.nodeId = nodeId;
    return spec;
  }

  function sendNext() {
    if (step >= commands.length) { finish(null); return; }
    var item = commands[step];
    var spec = typeof item === "function" ? item(results) : item;
    spec = resolveNodeMacro(spec, results);
    sendFrame(JSON.stringify({ id: step + 1, method: spec.method, params: spec.params || {} }));
  }

  function handleMessage(text) {
    var msg;
    try { msg = JSON.parse(text); } catch (parseError) { return; }
    if (!msg || !msg.id) return;
    var idx = msg.id - 1;
    if (idx < 0 || idx >= commands.length || idx !== step) return;
    if (msg.error) { finish(new Error("浏览器返回错误：" + (msg.error.message || "未知"))); return; }
    results[idx] = msg.result || {};
    step++;
    sendNext();
  }

  function parseFrames() {
    while (buf.length >= 2) {
      var b0 = buf[0], b1 = buf[1];
      var fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      var len = b1 & 0x7f, offset = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = buf.readUInt32BE(6); offset = 10; }
      var frameLen = offset + (masked ? 4 : 0) + len;
      if (buf.length < frameLen) return;
      var payload = buf.slice(offset + (masked ? 4 : 0), frameLen);
      buf = buf.slice(frameLen);
      if (opcode === 8) { finish(new Error("浏览器关闭了调试连接")); return; }
      if (opcode === 1 || opcode === 0) {
        frameText += payload.toString("utf8");
        if (fin) {
          var text = frameText;
          frameText = "";
          handleMessage(text);
          // 同一个数据块里往往还压着事件帧与后续响应帧，必须继续解析，
          // 否则剩余帧会一直滞留到下次 socket 数据，最后一条命令就超时了。
          if (finished) return;
        }
      }
    }
  }

  sock.on("connect", function () {
    sock.write("GET " + wsPath + " HTTP/1.1\r\nHost: " + host + ":" + port +
      "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key +
      "\r\nSec-WebSocket-Version: 13\r\n\r\n");
  });
  sock.on("data", function (chunk) {
    buf = Buffer.concat([buf, chunk]);
    if (!handshaken) {
      var idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      var head = buf.slice(0, idx).toString("utf8");
      if (!/^HTTP\/1\.1 101/i.test(head)) {
        finish(new Error("浏览器调试连接被拒绝（" + head.split("\r\n")[0] + "）：请重新双击「启动网页版浏览器.bat」"));
        return;
      }
      handshaken = true;
      buf = buf.slice(idx + 4);
      sendNext();
    }
    parseFrames();
  });
  sock.on("error", function (error) { finish(new Error("连接浏览器调试端口失败：" + error.message)); });
  sock.on("close", function () { if (!finished) finish(new Error("浏览器调试连接已关闭")); });
}

// 用 CDP 一次把多张本地图片塞进豆包输入框：服务端只会塞第一张，这里绕开它。
function cdpSetFiles(wsUrl, files, done, selector, attempt) {
  var sel = selector || 'input[type="file"]';
  var tries = Number(attempt || 0);
  // 静态命令 + @root/@prev 宏：这样同一条流程既能走 Node，也能走 PowerShell 桥接。
  cdpCommands(wsUrl, [
    { method: "DOM.getDocument", params: { depth: 0 } },
    { method: "DOM.querySelector", params: { nodeId: "@root", selector: sel } },
    { method: "DOM.setFileInputFiles", params: { nodeId: "@prev", files: files } }
  ], 30000, function (err, results) {
    if (err) {
      // 千问/Gemini 的上传框是 React/Angular 动态插入的：querySelector 拿到 nodeId 后，
      // 页面可能在 setFileInputFiles 执行前把 input 替换掉，CDP 报
      // "Could not find node with given id"。重新查询一次即可拿到新 nodeId。
      if (tries < 3 && /Could not find node with given id/i.test(String(err.message))) {
        window.setTimeout(function () {
          cdpSetFiles(wsUrl, files, done, selector, tries + 1);
        }, 300);
        return;
      }
      done(err);
      return;
    }
    var nodeId = results[1] && results[1].nodeId ? results[1].nodeId : 0;
    if (!nodeId) {
      done(new Error("页面里找不到图片上传输入框，请确认页面已登录并点开上传入口后重试"));
      return;
    }
    done(null, nodeId);
  });
}

// 豆包网页版：等待附件 → 写提示词 → 点发送 → 等结果图。逻辑与服务内嵌脚本一致，
// 但附件检查要求「至少两张」，确保多图真的进入了对话框。
function doubaoFocusScript() {
  // 只做聚焦 + 全选，真正的文字由 CDP Input.insertText 注入。
  // 旧实现用 document.execCommand('insertText')，新版豆包（ProseMirror/tiptap）
  // 不再把这种输入同步到 React 状态，发送按钮始终 disabled，于是「提示词没有发出去」。
  return "(function(){" +
    "var eds=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"],textarea'))" +
      ".filter(function(e){return e.offsetWidth||e.offsetHeight;});" +
    "if(!eds.length)return {ok:false,error:'找不到输入框：页面可能没加载完'};" +
    "eds.sort(function(a,b){return (b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth);});" +
    "var ed=eds[0];" +
    "ed.focus();" +
    "try{var s=window.getSelection();s.removeAllRanges();s.selectAllChildren(ed);}catch(e){}" +
    "return {ok:true,tag:ed.tagName};" +
  "})()";
}

// 读回输入框文字：CDP Input.insertText 报成功不等于文字真的进了 ProseMirror，
// 写完必须校验一次，否则会出现「命令成功但输入框是空的」这种静默失败。
function doubaoReadScript() {
  return "(function(){" +
    "var eds=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"],textarea'))" +
      ".filter(function(e){return e.offsetWidth||e.offsetHeight;});" +
    "if(!eds.length)return {ok:false,error:'找不到豆包输入框：页面可能没加载完'};" +
    "eds.sort(function(a,b){return (b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth);});" +
    "var ed=eds[0];" +
    "var text=((ed.value!==undefined?ed.value:ed.innerText)||'').trim();" +
    "if(!text)return {ok:false,error:'提示词没能写进豆包输入框'};" +
    "return {ok:true,text:text};" +
  "})()";
}

function doubaoSubmitScript(expectFiles, timeoutMs) {
  return "(async () => {" +
    "const E=" + Number(expectFiles || 0) + ";" +
    "const T=" + Number(timeoutMs || 180000) + ";" +
    "const pad=n=>String(n).padStart(2,'0');" +
    "const fresh=(()=>{const d=new Date(Date.now()-30000);return ''+d.getFullYear()+pad(d.getMonth()+1)+pad(d.getDate())+pad(d.getHours())+pad(d.getMinutes())+pad(d.getSeconds());})();" +
    "const sleep=ms=>new Promise(r=>setTimeout(r,ms));" +
    "const txt=()=>document.body?document.body.innerText:'';" +
    "if(/扫码登录|手机号登录|一键登录|验证码登录/.test(txt()))return {ok:false,error:'网页版未登录：请在带调试端口的 Edge 里登录豆包'};" +
    "const ins=()=>Array.from(document.querySelectorAll('input[type=\"file\"]'));" +
    "const nfiles=()=>ins().reduce((s,x)=>s+(x.files?x.files.length:0),0);" +
    "if(E>0){let attached=false;for(let i=0;i<50;i++){if(nfiles()>=E){attached=true;break;}await sleep(400);}if(!attached)return {ok:false,error:'参考图没有进入豆包输入框'};}" +
    "let eds=[];for(let i=0;i<50;i++){eds=Array.from(document.querySelectorAll('[contenteditable=\"true\"],textarea')).filter(e=>e.offsetWidth||e.offsetHeight);if(eds.length)break;await sleep(400);}" +
    "if(!eds.length)return {ok:false,error:'找不到输入框：页面可能没加载完'};" +
    "eds.sort((a,b)=>(b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth));" +
    "const ed=eds[0];" +
    "const read=()=>(ed.value!==undefined?ed.value:ed.innerText||'').trim();" +
    "const typed=read();" +
    "if(!typed)return {ok:false,error:'提示词没能写进输入框'};" +
    "const before=new Set(Array.from(document.images).map(i=>i.src));" +
    "const isSend=b=>/发送|send/i.test((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')+' '+((b.textContent||'').trim()));" +
    "const pick=()=>{const b=document.querySelector('[data-testid=\"chat_input_send_button\"]');if(b&&!b.disabled)return b;return Array.from(document.querySelectorAll('button')).filter(x=>!x.disabled).find(isSend)||null;};" +
    "let s=pick();if(s)s.click();else{ed.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));}" +
    "let submitted=false;for(let i=0;i<14;i++){await sleep(600);if(read()!==typed){submitted=true;break;}if(!s){const b2=pick();if(b2){s=b2;b2.click();}}}" +
    "if(!submitted)return {ok:false,error:'提示词没有发出去'};" +
    "const isResult=i=>{if(!i.src||before.has(i.src))return false;if(!/byteimg|rc_gen_image/i.test(i.src))return false;const m=/rcl=(\\d{14})/.exec(i.src);if(m&&m[1]<fresh)return false;if(i.naturalWidth<640||i.naturalHeight<640)return false;if(i.closest('[class*=\"loading\"],[class*=\"skeleton\"],[class*=\"thinking\"]'))return false;return true;};" +
    "const end=Date.now()+T;let thinking=false;" +
    "while(Date.now()<end){await sleep(1500);if(/停止生成|正在生成|思考中/.test(txt()))thinking=true;const imgs=Array.from(document.images).filter(isResult);if(imgs.length)return {ok:true,images:imgs.map(i=>i.src).slice(-6)};if(/今日次数已用完|生成失败|内容不合规|登录后继续/.test(txt()))return {ok:false,error:'豆包拒绝了这次生成'};}" +
    "return {ok:false,error:'等待出图超时'+(thinking?'（页面仍在生成，可稍后重试）':'（没有检测到生成动作）')};" +
    "})()";
}

function downloadWebImages(urls, index, acc, done) {
  if (index >= urls.length) { done(null, acc); return; }
  downloadImageBase64(urls[index], 0, function (err, base64) {
    if (err) { done(err); return; }
    acc.push(base64);
    downloadWebImages(urls, index + 1, acc, done);
  });
}

// 网页版豆包：服务端那条链路在豆包改版后发不出提示词（execCommand 输入不再
// 同步到 React 状态），所以文生图、工坊、带参考图的生成全部由面板直连浏览器完成：
// 聚焦输入框 → CDP Input.insertText 真输入 → 点发送 → 抓本次生成的结果图。
// names 为空表示纯文生图，不经过文件注入。
function runDoubaoWebMulti(names, prompt, count, afterImages) {
  cdpListPages(function (listErr, pages) {
    if (listErr) { afterImages(listErr); return; }
    var target = null;
    for (var i = 0; i < pages.length; i++) {
      if (/doubao\.com\/chat/i.test(pages[i].url || "")) { target = pages[i]; break; }
    }
    if (!target) {
      afterImages(new Error("浏览器里没有打开豆包对话页面，请先双击「启动网页版浏览器.bat」"));
      return;
    }
    var wsUrl = target.webSocketDebuggerUrl;
    var files = [];
    for (var j = 0; j < (names || []).length; j++) files.push(TEMP_IMAGE_DIR + "/" + names[j]);

    function cleanup() {
      for (var k = 0; k < files.length; k++) deleteLocalFile(files[k]);
    }

    function submit() {
      lastServedProvider = "doubao_web";
      cdpEvaluate(wsUrl, doubaoSubmitScript(files.length, 180000), 200000, function (evalErr, value) {
        if (evalErr) { cleanup(); afterImages(evalErr); return; }
        if (!value || !value.ok || !value.images || !value.images.length) {
          cleanup();
          afterImages(new Error((value && value.error) || "豆包网页没有返回生成图"));
          return;
        }
        var want = placeAllEnabled() ? PLACE_ALL_MAX
          : Math.max(1, Math.min(6, Number(count) || 1));
        var urls = value.images.slice(-want);
        downloadWebImages(urls, 0, [], function (downErr, images) {
          cleanup();
          if (downErr) { afterImages(downErr); return; }
          afterImages(null, images);
        });
      });
    }

    function typePrompt() {
      cdpEvaluate(wsUrl, doubaoFocusScript(), 15000, function (focusErr, focus) {
        if (focusErr) { cleanup(); afterImages(focusErr); return; }
        if (!focus || !focus.ok) {
          cleanup();
          afterImages(new Error((focus && focus.error) || "找不到豆包输入框，请确认页面已加载"));
          return;
        }
        // 真正的文字走 CDP 输入通道：只有它能让新版豆包的发送按钮变成可点。
        // 豆包是 ProseMirror，固定用 Input.insertText——这里不要引入 cfg 分支：
        // runDoubaoWebMulti 不是配置化引擎，函数内没有 cfg，之前误加的
        // `cfg.inputMode` 会抛 ReferenceError，导致「图片已上传但文字写不进去」。
        var finalText = withTransparent(prompt);
        cdpCommands(wsUrl, [
          { method: "Input.insertText", params: { text: finalText } }
        ], 15000, function (typeErr) {
          if (typeErr) { cleanup(); afterImages(typeErr); return; }
          // 写完读回 DOM 校验：CDP 报成功不等于文字真的进了编辑器。
          cdpEvaluate(wsUrl, doubaoReadScript(), 12000, function (readErr, read) {
            if (readErr) { cleanup(); afterImages(readErr); return; }
            if (!read || !read.ok || !read.text) {
              cleanup();
              afterImages(new Error((read && read.error) || "提示词没能写进豆包输入框"));
              return;
            }
            submit();
          });
        });
      });
    }

    if (!files.length) { typePrompt(); return; }
    cdpSetFiles(wsUrl, files, function (setErr) {
      if (setErr) { cleanup(); afterImages(setErr); return; }
      typePrompt();
    });
  });
}

// CDP 的 Runtime.evaluate 只能走 WebSocket。
/* ==================== 通用网页版生图渠道（千问 / Gemini） ====================
   豆包网页版的 runDoubaoWebMulti 已真机验证，保持原样不动。这里新增一套配置化
   引擎，复用同一组 CDP 原语（cdpListPages / cdpSetFiles / cdpEvaluate /
   cdpCommands / downloadWebImages），把「页面定位 → 聚焦 → 输入 → 点发送 →
   抓结果图」抽成通用流程；站点差异封装在各渠道的 focus / submit / mode 脚本里。
   输入文字统一走 CDP Input.insertText：ProseMirror / Slate / Quill 这类富文本
   编辑器不会同步 document.execCommand 的输入到框架状态，会导致发送按钮 disabled。 */

// 千问：Slate 编辑器（div[contenteditable=true][data-slate-editor=true]），
// 发送按钮 aria-label="发送消息" + data-session-switch-target="send-query"。
// 注意：Slate 只认 document.execCommand('insertText')，CDP Input.insertText
// 不写入 DOM（与豆包 ProseMirror 相反），见 qwenInputScript。
function qwenFocusScript() {
  return "(function(){" +
    "var eds=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"]'))" +
      ".filter(function(e){return e.offsetWidth||e.offsetHeight;});" +
    "if(!eds.length)return {ok:false,error:'找不到千问输入框：请确认页面已加载并登录'};" +
    "eds.sort(function(a,b){return (b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth);});" +
    "var ed=eds[0];ed.focus();" +
    "try{var s=window.getSelection();s.removeAllRanges();s.selectAllChildren(ed);}catch(e){}" +
    "return {ok:true,tag:ed.tagName};" +
  "})()";
}

// 千问专用输入脚本：Slate 编辑器只响应 execCommand('insertText')。
// 先聚焦并把光标移到末尾（不 selectAllChildren，否则会清掉刚输入的内容），
// 再用 execCommand 写入文本并派发 input 事件，确保 React 状态同步。
function qwenInputScript(text) {
  return "(function(){" +
    "var ed=document.querySelector(\'[data-slate-editor=\\\"true\\\"]\')||Array.prototype.slice.call(document.querySelectorAll(\'[contenteditable=\\\"true\\\"]\')).filter(function(e){return e.offsetWidth||e.offsetHeight;}).sort(function(a,b){return (b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth);})[0];" +
    "if(!ed)return {ok:false,error:'找不到千问输入框'};" +
    "ed.focus();" +
    "var sel=window.getSelection();" +
    "try{var r=document.createRange();r.selectNodeContents(ed);r.collapse(false);sel.removeAllRanges();sel.addRange(r);}catch(e){}" +
    "document.execCommand('insertText',false," + JSON.stringify(String(text)) + ");" +
    "ed.dispatchEvent(new Event('input',{bubbles:true}));" +
    "var got=(ed.innerText||'').trim();" +
    "return {ok:got.length>0,text:got.slice(0,60)};" +
  "})()";
}

// 千问：初始页面没有 input[type=file]，点「参考图」后才插入隐藏上传框。
// 这是 2.7.1 修复的关键：直接用 input[type=file] 找会拿到 nodeId=0，
// 桥接的 @prev 宏无法替换，CDP 报 Invalid parameters。
// 2.7.5：千问在账号未开通图生图权益时，会把「参考图」「比例」和附件上传整体置灰，
// 此时任何点击都无效、input 永远不会出现，必须先判断 disabled 并给出明确提示。
function qwenFileScript() {
  return "(function(){" +
    "var btns=Array.prototype.slice.call(document.querySelectorAll('button,[role=button]'));" +
    "var find=function(n){return btns.find(function(e){return (e.getAttribute('aria-label')||'')===n||(e.textContent||'').trim()===n;});};" +
    "var b=find('参考图');" +
    "if(b&&b.disabled)return {ok:false,error:'千问当前禁用了参考图上传：「参考图」按钮为禁用状态（常见于账号未开通图生图/会员权益）。请改用纯文生图，或在千问页面开通后再试'};" +
    "if(!b){var inp=document.querySelector('input[type=file]');if(inp)return {ok:true};return {ok:false,error:'千问页面找不到「参考图」入口，请确认已登录且处于 AI 生图模式'};}" +
    "b.click();return {ok:true,clicked:true};" +
  "})()";
}

function qwenSubmitScript(expectFiles, timeoutMs) {
  return "(async () => {" +
    "const E=" + Number(expectFiles || 0) + ";" +
    "const T=" + Number(timeoutMs || 180000) + ";" +
    "const sleep=ms=>new Promise(r=>setTimeout(r,ms));" +
    "const txt=()=>document.body?document.body.innerText:'';" +
    "if(/扫码登录|手机号登录|一键登录|验证码登录|登录后继续/.test(txt()))return {ok:false,error:'千问网页版未登录：请在带调试端口的 Edge 里登录 qianwen.com'};" +
    // 2.7.5：账号未开通图生图权益时「参考图」是 disabled，参考图根本进不去，
    // 这里再兜一层，避免 fileScript 被绕过时把"没上传成功"误报成出图失败。
    "if(E>0){var rb=Array.prototype.slice.call(document.querySelectorAll('button,[role=button]')).find(function(e){return (e.getAttribute('aria-label')||'')==='参考图';});if(rb&&rb.disabled)return {ok:false,error:'千问当前禁用了参考图上传：「参考图」按钮为禁用状态（常见于账号未开通图生图/会员权益）。请改用纯文生图，或在千问页面开通后再试'};}" +
    // 页面在 change 后会立刻消费并清空 input.files，不能靠它判断注入成功；
    // CDP setFileInputFiles 返回成功即视为已上传，这里只给页面时间渲染附件。
    "if(E>0)await sleep(1200);" +
    "let eds=[];for(let i=0;i<50;i++){eds=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"]')).filter(e=>e.offsetWidth||e.offsetHeight);if(eds.length)break;await sleep(400);}" +
    "if(!eds.length)return {ok:false,error:'找不到千问输入框：页面可能没加载完'};" +
    "eds.sort((a,b)=>(b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth));" +
    "const ed=eds[0];" +
    "const read=()=>(ed.value!==undefined?ed.value:(ed.innerText||ed.textContent||'')).trim();" +
    "const typed=read();" +
    "if(!typed)return {ok:false,error:'提示词没能写进千问输入框；请确认页面已登录且处于 AI 生图模式'};" +
    "const before=new Set(Array.prototype.slice.call(document.images).map(i=>i.src));" +
    "const isSend=b=>{const a=(b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-session-switch-target')||'');return /发送消息|send/i.test(a);};" +
    "const pick=()=>{const b=document.querySelector('[data-session-switch-target=\"send-query\"]');if(b&&!b.disabled)return b;return Array.prototype.slice.call(document.querySelectorAll('button')).filter(x=>!x.disabled&&isSend(x)).find(x=>x)||null;};" +
    "let s=pick();if(s)s.click();else{ed.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));}" +
    "let submitted=false;for(let i=0;i<14;i++){await sleep(600);if(read()!==typed){submitted=true;break;}if(!s){const b2=pick();if(b2){s=b2;b2.click();}}}" +
    "if(!submitted)return {ok:false,error:'提示词没有发出去：请确认千问输入框已清空'};" +
    "const isResult=i=>{if(!i.src||before.has(i.src))return false;if(!/^https?:/i.test(i.src))return false;if(/alicdn|gstatic|logo|avatar|icon/i.test(i.src))return false;if(i.naturalWidth<512||i.naturalHeight<512)return false;if(i.closest('[class*=\"loading\"],[class*=\"skeleton\"],[class*=\"thinking\"]'))return false;return true;};" +
    "const end=Date.now()+T;let thinking=false;" +
    "while(Date.now()<end){await sleep(1500);if(/生成中|正在生成|思考中|绘图/.test(txt()))thinking=true;const imgs=Array.prototype.slice.call(document.images).filter(isResult);if(imgs.length)return {ok:true,images:imgs.map(i=>i.src).slice(-6)};if(/今日次数|生成失败|内容不合规|登录后继续/.test(txt()))return {ok:false,error:'千问拒绝了这次生成'};}" +
    "return {ok:false,error:'等待出图超时'+(thinking?'（页面仍在生成，可稍后重试）':'（没有检测到生成动作）')};" +
  "})()";
}

// Gemini：Quill 编辑器（.ql-editor[contenteditable=true]，aria-label="为 Gemini 输入提示"），
// 图片模式在 /images 路由；发送按钮没有稳定的 testid，按 aria-label + 图标特征匹配。
function geminiFocusScript() {
  return "(function(){" +
    "var ed=document.querySelector('.ql-editor[contenteditable=\"true\"]');" +
    "if(!ed){var all=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"]')).filter(e=>e.offsetWidth||e.offsetHeight);ed=all.sort((a,b)=>(b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth))[0];}" +
    "if(!ed)return {ok:false,error:'找不到 Gemini 输入框：请确认已登录并打开了 /images 页面'};" +
    "ed.focus();" +
    "try{var s=window.getSelection();s.removeAllRanges();s.selectAllChildren(ed);}catch(e){}" +
    "return {ok:true,tag:ed.tagName};" +
  "})()";
}

// Gemini：需点「上传和工具」→「上传文件」后才出现 accept 含 image/ 的隐藏上传框。
// 首次上传会弹条款："同意" 属于用户授权，脚本不代点，只给明确提示让用户手动确认一次。
function geminiFileScript() {
  return "(async function(){" +
    "var sleep=function(ms){return new Promise(function(r){setTimeout(r,ms);});};" +
    "var find=function(label){return Array.prototype.slice.call(document.querySelectorAll('button,[role=button],gem-menu-item')).find(function(e){var s=(e.getAttribute('aria-label')||'')+' '+(e.textContent||'').trim();return s.indexOf(label)>=0;});};" +
    "var has=function(){return !!document.querySelector('input[accept*=\"image/\"]');};" +
    "var b=find('上传和工具');if(b){b.click();await sleep(500);}" +
    "var f=find('上传文件');if(f){f.click();await sleep(700);}" +
    "if(find('同意'))return {ok:false,error:'Gemini 首次上传需先同意图片条款：请在浏览器里点一次「同意」后重试'};" +
    "return has()?{ok:true}:{ok:false,error:'Gemini 图片上传入口未出现，请确认已登录并打开生图页面'};" +
  "})()";
}

function geminiSubmitScript(expectFiles, timeoutMs, asPng) {
  return "(async () => {" +
    "const E=" + Number(expectFiles || 0) + ";" +
    "const T=" + Number(timeoutMs || 180000) + ";" +
    "const sleep=ms=>new Promise(r=>setTimeout(r,ms));" +
    "const txt=()=>document.body?document.body.innerText:'';" +
    "if(/Sign in|登录|Log in/.test(txt().slice(0,600)))return {ok:false,error:'Gemini 网页版未登录：请在带调试端口的 Edge 里登录 Google 账号'};" +
    // 同上：input.files 会被 Gemini 的 Angular 组件消费清空，不能作为判断依据。
    "if(E>0)await sleep(1200);" +
    "let ed=document.querySelector('.ql-editor[contenteditable=\"true\"]');" +
    "if(!ed){var all=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"]')).filter(e=>e.offsetWidth||e.offsetHeight);ed=all.sort((a,b)=>(b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth))[0];}" +
    "if(!ed)return {ok:false,error:'找不到 Gemini 输入框：页面可能没加载完'};" +
    "const read=()=>(ed.value!==undefined?ed.value:ed.innerText||'').trim();" +
    "const typed=read();" +
    "if(!typed)return {ok:false,error:'提示词没能写进 Gemini 输入框'};" +
    "const srcOf=i=>i.currentSrc||i.src||'';" +
    "const before=new Set(Array.prototype.slice.call(document.images).map(srcOf));" +
    "const isSend=b=>{const a=(b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')+' '+(b.getAttribute('jslog')||'');return /send|发送|submit/i.test(a);};" +
    "const pick=()=>Array.prototype.slice.call(document.querySelectorAll('button')).filter(x=>!x.disabled&&isSend(x)).pop()||null;" +
    "let s=pick();if(s)s.click();else{ed.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));}" +
    "let submitted=false;for(let i=0;i<14;i++){await sleep(600);if(read()!==typed){submitted=true;break;}if(!s){const b2=pick();if(b2){s=b2;b2.click();}}}" +
    "if(!submitted)return {ok:false,error:'提示词没有发出去：请确认 Gemini 输入框已清空'};" +
    "const isResult=i=>{const src=srcOf(i);if(!src||before.has(src))return false;if(!/^(https?:|blob:|data:image\\/)/i.test(src))return false;if(/gstatic|googleusercontent\\.com\\/.*(logo|icon)|avatar/i.test(src))return false;if(/preview-image|small-preview-image/i.test(i.className||''))return false;if(/所上传图片|预览图|lightbox/i.test(i.alt||''))return false;if(i.naturalWidth<256||i.naturalHeight<256)return false;if(/skeleton|placeholder|loading/i.test((i.className||'')+' '+((i.parentElement&&i.parentElement.className)||'')))return false;return true;};" +
    "const toData=i=>{const src=srcOf(i);if(/^data:image\\//i.test(src))return src;const c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;const x=c.getContext('2d');x.drawImage(i,0,0);return c.toDataURL(" + (asPng ? "'image/png'" : "'image/jpeg',0.95") + ");};" +
    "const end=Date.now()+T;let thinking=false;" +
    "while(Date.now()<end){await sleep(1500);if(/generating|thinking|creating|生成中/.test(txt()))thinking=true;const imgs=Array.prototype.slice.call(document.images).filter(isResult);if(imgs.length){const out=[];const sizes=[];for(const im of imgs.slice(-6)){try{out.push(await toData(im));sizes.push({w:im.naturalWidth,h:im.naturalHeight});}catch(e){}}if(out.length)return {ok:true,images:out,sizes:sizes};}if(/couldn't|can't|error|无法生成|内容不合规/.test(txt()))return {ok:false,error:'Gemini 拒绝了这次生成'};}" +
    "return {ok:false,error:'等待出图超时'+(thinking?'（页面仍在生成，可稍后重试）':'（没有检测到生成动作）')};" +
  "})()";
}

/* ==================== 通用自适应网页渠道（即梦 / Lovart） ====================
   这两个站点还没有做过真机 DOM 校准，所以不写死任何站点专属选择器，改用一套
   「自适应」策略：输入框取可见且面积最大的 contenteditable / textarea；发送按钮按
   aria-label 与文本匹配；结果图按「发送前快照 + 协议 + 尺寸 + 占位类」过滤，并在
   页面内用 canvas 转 dataURL。站点专属选择器等真机校准后再补，流程与千问/Gemini 一致。 */

// 找可见且面积最大的输入框（contenteditable 或 textarea），聚焦并全选。
function genericFocusScript() {
  return "(function(){" +
    "var c=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"],textarea')).filter(function(e){return (e.offsetWidth||e.offsetHeight)&&!e.disabled&&e.getAttribute('aria-hidden')!=='true';});" +
    "if(!c.length)return {ok:false,error:'找不到输入框：请确认已打开生图页面并已登录'};" +
    "c.sort(function(a,b){return (b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth);});" +
    "var ed=c[0];ed.focus();" +
    "try{if(ed.tagName==='TEXTAREA'){ed.select();}else{var s=window.getSelection();s.removeAllRanges();s.selectAllChildren(ed);}}catch(e){}" +
    "return {ok:true,tag:ed.tagName};" +
  "})()";
}

// 读当前输入框文本：用于校验 CDP 真输入是否真的写进了 DOM。
function genericReadScript() {
  return "(function(){" +
    "var c=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"],textarea')).filter(function(e){return e.offsetWidth||e.offsetHeight;});" +
    "if(!c.length)return {ok:false,text:''};" +
    "c.sort(function(a,b){return (b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth);});" +
    "var ed=c[0];var t=(ed.value!==undefined?ed.value:(ed.innerText||ed.textContent||'')).trim();" +
    "return {ok:t.length>0,text:t.slice(0,80)};" +
  "})()";
}

// 输入兜底：CDP Input.insertText 写不进 DOM 时（Slate 这类编辑器）改用页面内
// execCommand；textarea / 普通 input 直接赋值并派发 input 事件。
function genericInputScript(text) {
  return "(function(){" +
    "var c=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"],textarea')).filter(function(e){return (e.offsetWidth||e.offsetHeight)&&!e.disabled;});" +
    "if(!c.length)return {ok:false,error:'找不到输入框'};" +
    "c.sort(function(a,b){return (b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth);});" +
    "var ed=c[0];ed.focus();" +
    "if(ed.tagName==='TEXTAREA'||ed.tagName==='INPUT'){ed.value=" + JSON.stringify(String(text)) + ";ed.dispatchEvent(new Event('input',{bubbles:true}));}" +
    "else{try{var sel=window.getSelection();var r=document.createRange();r.selectNodeContents(ed);r.collapse(false);sel.removeAllRanges();sel.addRange(r);}catch(e){}document.execCommand('insertText',false," + JSON.stringify(String(text)) + ");ed.dispatchEvent(new Event('input',{bubbles:true}));}" +
    "var got=(ed.value!==undefined?ed.value:(ed.innerText||ed.textContent||'')).trim();" +
    "return {ok:got.length>0,text:got.slice(0,80)};" +
  "})()";
}

// 参考图入口：优先复用已有 input[type=file]，否则点「参考图 / 上传图片 / 添加附件」类按钮。
// 选中的 input 会被打上 data-yobis-upload 标记，fileSelector 用它精确定位，
// 避免页面上存在多个 file input 时注错对象；入口被禁用时直接给明确提示。
function genericFileScript() {
  return "(async function(){" +
    "var sleep=function(ms){return new Promise(function(r){setTimeout(r,ms);});};" +
    "var mark=function(i){if(!i)return false;try{i.setAttribute('data-yobis-upload','1');}catch(e){}return true;};" +
    "var pick=function(){return document.querySelector('input[type=file][accept*=\"image\"]')||document.querySelector('input[type=file]');};" +
    "var cur=pick();if(cur&&mark(cur))return {ok:true,reuse:true};" +
    "var btns=Array.prototype.slice.call(document.querySelectorAll('button,[role=button],[role=menuitem]'));" +
    "var hit=btns.filter(function(e){var s=(e.getAttribute('aria-label')||'')+' '+(e.textContent||'');return /参考图|添加参考|上传图片|上传文件|添加附件|upload|attach/i.test(s);});" +
    "var usable=hit.filter(function(e){return (e.offsetWidth||e.offsetHeight)&&!e.disabled&&e.getAttribute('aria-disabled')!=='true';});" +
    "if(hit.length&&!usable.length)return {ok:false,error:'页面已禁用图片上传入口（按钮为禁用状态），无法注入参考图；请改用纯文生图，或在页面开通对应权益后重试'};" +
    "var b=usable[0];" +
    "if(b){b.click();await sleep(700);}" +
    "var now=pick();" +
    "if(mark(now))return {ok:true,clicked:!!b};" +
    "return {ok:false,error:'页面里没有出现图片上传框：请确认已登录并处于生图页面'};" +
  "})()";
}

// 提交并抓结果图：点发送 → 校验输入框已清空 → 轮询新图片 → 页面内转 dataURL。
// hint 只用于错误文案，提示用户该打开哪个页面。
function genericSubmitScript(expectFiles, timeoutMs, hint) {
  var pageHint = String(hint || "生图页面");
  return "(async () => {" +
    "const E=" + Number(expectFiles || 0) + ";" +
    "const T=" + Number(timeoutMs || 180000) + ";" +
    "const sleep=ms=>new Promise(r=>setTimeout(r,ms));" +
    "const txt=()=>document.body?document.body.innerText:'';" +
    "if(/扫码登录|请登录|登录后继续|Sign in|Log in/i.test(txt().slice(0,600)))return {ok:false,error:'页面未登录：请在带调试端口的浏览器里登录该网站'};" +
    "if(E>0)await sleep(1200);" +
    "const cands=()=>Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"],textarea')).filter(e=>(e.offsetWidth||e.offsetHeight)&&!e.disabled);" +
    "let ed=null;for(let i=0;i<40;i++){const c=cands();if(c.length){c.sort((a,b)=>(b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth));ed=c[0];break;}await sleep(400);}" +
    "if(!ed)return {ok:false,error:'找不到输入框：请先在浏览器打开" + pageHint + " 并确认已登录'};" +
    "const read=()=>(ed.value!==undefined?ed.value:(ed.innerText||ed.textContent||'')).trim();" +
    "const typed=read();if(!typed)return {ok:false,error:'提示词没能写进输入框'};" +
    "const srcOf=i=>i.currentSrc||i.src||'';" +
    "const before=new Set(Array.prototype.slice.call(document.images).map(srcOf));" +
    "const isSend=b=>{const a=(b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')+' '+(b.textContent||'').trim();return /发送|生成|send|generate|create/i.test(a);};" +
    "const pick=()=>Array.prototype.slice.call(document.querySelectorAll('button,[role=button]')).filter(x=>(x.offsetWidth||x.offsetHeight)&&!x.disabled&&x.getAttribute('aria-disabled')!=='true'&&isSend(x)).pop()||null;" +
    "let s=pick();" +
    "if(s)s.click();else{ed.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));}" +
    "let submitted=false;for(let i=0;i<14;i++){await sleep(600);if(read()!==typed){submitted=true;break;}if(!s){const b2=pick();if(b2){s=b2;b2.click();}}}" +
    "if(!submitted)return {ok:false,error:'提示词没有发出去：请确认发送按钮可用（未被禁用）'};" +
    "const isResult=i=>{const src=srcOf(i);if(!src||before.has(src))return false;if(!/^(https?:|blob:|data:image\\/)/i.test(src))return false;if(/logo|icon|avatar|sprite/i.test(src))return false;if(/preview-image|small-preview-image/i.test(i.className||''))return false;if(/所上传图片|预览图|lightbox/i.test(i.alt||''))return false;if(i.naturalWidth<256||i.naturalHeight<256)return false;if(/skeleton|placeholder|loading/i.test((i.className||'')+' '+((i.parentElement&&i.parentElement.className)||'')))return false;return true;};" +
    "const toData=i=>{const src=srcOf(i);if(/^data:image\\//i.test(src))return src;const c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;const x=c.getContext('2d');x.drawImage(i,0,0);return c.toDataURL('image/jpeg',0.95);};" +
    "const end=Date.now()+T;let thinking=false;" +
    "while(Date.now()<end){await sleep(1500);if(/生成中|正在生成|排队中|thinking|generating|creating/i.test(txt()))thinking=true;const imgs=Array.prototype.slice.call(document.images).filter(isResult);if(imgs.length){const out=[];for(const im of imgs.slice(-6)){try{out.push(toData(im));}catch(e){}}if(out.length)return {ok:true,images:out};}if(/生成失败|内容不合规|无法生成|次数已用完|积分不足|quota|rate limit/i.test(txt()))return {ok:false,error:'页面拒绝了这次生成（可能积分不足或内容不合规）'};}" +
    "return {ok:false,error:'等待出图超时'+(thinking?'（页面仍在生成，可稍后重试）':'（没有检测到生成动作；若结果渲染在画布而非 img 上，需要单独适配）')};" +
  "})()";
}

// 即梦专属提交脚本：发送按钮是 data-testid="dreamina.generator.submit"，
// 不能用通用脚本的文本匹配——页面上还有工具栏里的另一个"生成"按钮会干扰 pick()。
function jimengSubmitScript(expectFiles, timeoutMs) {
  return "(async () => {" +
    "const E=" + Number(expectFiles || 0) + ";" +
    "const T=" + Number(timeoutMs || 180000) + ";" +
    "const sleep=ms=>new Promise(r=>setTimeout(r,ms));" +
    "const txt=()=>document.body?document.body.innerText:'';" +
    "if(/扫码登录|请登录|登录后继续/i.test(txt().slice(0,600)))return {ok:false,error:'即梦未登录：请在带调试端口的浏览器里登录 jimeng.jianying.com'};" +
    "if(E>0)await sleep(1200);" +
    "const cands=()=>Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"],textarea')).filter(e=>(e.offsetWidth||e.offsetHeight)&&!e.disabled);" +
    "let ed=null;for(let i=0;i<40;i++){const c=cands();if(c.length){c.sort((a,b)=>(b.offsetHeight*b.offsetWidth)-(a.offsetHeight*a.offsetWidth));ed=c[0];break;}await sleep(400);}" +
    "if(!ed)return {ok:false,error:'找不到输入框：请确认已在浏览器打开即梦「图片生成」页面'};" +
    "const read=()=>(ed.value!==undefined?ed.value:(ed.innerText||ed.textContent||'')).trim();" +
    "const typed=read();if(!typed)return {ok:false,error:'提示词没能写进即梦输入框'};" +
    "const before=new Set(Array.prototype.slice.call(document.images).map(i=>i.currentSrc||i.src||''));" +
    // 专属发送按钮：data-testid="dreamina.generator.submit"
    "const findSend=()=>{const b=document.querySelector('[data-testid=\"dreamina.generator.submit\"]');if(b&&!b.disabled)return b;return null;};" +
    "let s=findSend();" +
    "if(s)s.click();" +
    "let submitted=false;for(let i=0;i<20;i++){await sleep(500);if(read()!==typed){submitted=true;break;}if(!s){s=findSend();if(s){s.click();}}}" +
    "if(!submitted)return {ok:false,error:'提示词没有发出去：发送按钮不可用或输入框未清空'};" +
    "const isResult=i=>{const src=i.currentSrc||i.src||'';if(!src||before.has(src))return false;if(!/^(https?:|blob:|data:image\\/)/i.test(src))return false;if(/logo|icon|avatar|sprite|preview-image/i.test(src+(i.className||'')))return false;if(i.naturalWidth<256||i.naturalHeight<256)return false;if(/skeleton|placeholder|loading/i.test((i.className||'')+' '+((i.parentElement&&i.parentElement.className)||'')))return false;return true;};" +
    "const toData=i=>{const src=i.currentSrc||i.src||'';if(/^data:image\\//i.test(src))return src;const c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;const x=c.getContext('2d');x.drawImage(i,0,0);return c.toDataURL('image/jpeg',0.95);};" +
    "const end=Date.now()+T;let thinking=false;" +
    "while(Date.now()<end){await sleep(1500);if(/生成中|正在生成|排队中|thinking|generating|creating/i.test(txt()))thinking=true;const imgs=Array.prototype.slice.call(document.images).filter(isResult);if(imgs.length){const out=[];for(const im of imgs.slice(-6)){try{out.push(toData(im));}catch(e){}}if(out.length)return {ok:true,images:out};}if(/生成失败|内容不合规|无法生成|次数已用完|积分不足|quota|rate limit/i.test(txt()))return {ok:false,error:'即梦拒绝了这次生成（可能积分不足或内容不合规）'};}" +
    "return {ok:false,error:'等待出图超时'+(thinking?'（页面仍在生成，可稍后重试）':'（没有检测到生成动作）')};" +
  "})()";
}

// 注册表：每个渠道声明页面 URL 匹配、未打开提示、以及三段页面脚本构造函数。
var WEB_CHANNELS = {
  qwen_web: {
    label: "千问 网页版",
    urlRe: /qianwen\.com/i,
    noPage: "浏览器里没有打开千问页面，请先双击「启动网页版浏览器.bat」，在打开的 Edge 里登录 qianwen.com 并点「AI生图」",
    focus: qwenFocusScript,
    inputMode: "exec",   // Slate 编辑器只认 execCommand，不能用 CDP Input.insertText
    inputScript: qwenInputScript,
    fileScript: qwenFileScript,             // 先点「参考图」让隐藏上传框出现
    fileSelector: 'input[type="file"]',
    submit: qwenSubmitScript,
    // 千问首页需要先点「AI生图」进入生图模式（同标签页切到 创意生图/智能修图）。
    mode: function () {
      return "(function(){var t=document.body?document.body.innerText:'';if(/创意生图|智能修图/.test(t))return {ok:true};" +
        "var b=Array.prototype.slice.call(document.querySelectorAll('button,[role=\"button\"]')).find(function(e){return (e.getAttribute('aria-label')||'')==='AI生图'||(e.textContent||'').trim()==='AI生图';});" +
        "if(b){b.click();return {ok:true,clicked:true};}return {ok:false,error:'千问页面找不到「AI生图」入口'};})()";
    }
  },
  gemini_web: {
    label: "Gemini 网页版",
    urlRe: /gemini\.google\.com/i,
    noPage: "浏览器里没有打开 Gemini 页面，请先双击「启动网页版浏览器.bat」，在打开的 Edge 里登录 Google 账号并打开 gemini.google.com/app",
    focus: geminiFocusScript,
    fileScript: geminiFileScript,           // 点「上传和工具→上传文件」并处理条款弹窗
    fileSelector: 'input[accept*="image/"]',
    submit: geminiSubmitScript,
    // Gemini 的图片模式在 /images；已在 /images 就跳过，否则点侧栏「图片」链接。
    mode: function () {
      return "(function(){if(/\\/images/.test(location.pathname))return {ok:true};" +
        "var a=Array.prototype.slice.call(document.querySelectorAll('a')).find(function(e){return (e.getAttribute('href')||'').indexOf('/images')>=0;});" +
        "if(a){a.click();return {ok:true,clicked:true};}return {ok:true,note:'未找到 /images 入口，继续用当前对话页'};})()";
    }
  },
  // 即梦：真机校准后的专属脚本。
  // 发送按钮是 data-testid="dreamina.generator.submit"（aria-label="生成"），
  // 但页面上还有工具栏里的另一个"生成"按钮，通用脚本的 pick() 用 .pop() 可能点错。
  // 参考图上传入口与通用脚本不同（没有标准 input[type=file]），暂不支持带参考图。
  jimeng_web: {
    label: "即梦 网页版",
    urlRe: /jimeng\.jianying\.com/i,
    noPage: "浏览器里没有打开即梦页面：请先点「启动网页版浏览器」，在 Edge 里登录 jimeng.jianying.com 并进入「图片生成」页面",
    focus: genericFocusScript,
    inputMode: "auto",
    inputScript: genericInputScript,
    readScript: genericReadScript,
    fileScript: genericFileScript,
    fileSelector: 'input[data-yobis-upload="1"]',
    submit: function (expectFiles, timeoutMs) {
      return jimengSubmitScript(expectFiles, timeoutMs);
    },
    // 即梦的生图入口在 /ai-tool/home/?type=image；URL 不含 type=image 说明不在生图页。
    mode: function () {
      return "(function(){if(/[?&]type=image/.test(location.search))return {ok:true};" +
        "return {ok:false,error:'即梦页面不在图片生成模式：请在浏览器打开 jimeng.jianying.com/ai-tool/home/?type=image'};})()";
    }
  },
  lovart_web: {
    label: "Lovart 网页版",
    urlRe: /lovart\.ai/i,
    noPage: "浏览器里没有打开 Lovart 页面：请先点「启动网页版浏览器」，在 Edge 里登录 lovart.ai 并打开 ChatCanvas（需要能访问海外网络）",
    focus: genericFocusScript,
    inputMode: "auto",
    inputScript: genericInputScript,
    readScript: genericReadScript,
    fileScript: genericFileScript,
    fileSelector: 'input[data-yobis-upload="1"]',
    submit: function (expectFiles, timeoutMs) {
      return genericSubmitScript(expectFiles, timeoutMs, "Lovart 的 ChatCanvas 页面");
    },
    mode: function () { return "(function(){return {ok:true};})()"; }
  }
};

// 通用执行器：与 runDoubaoWebMulti 同构，站点差异全在 cfg 的脚本里。
function runWebChannelMulti(key, names, prompt, count, afterImages, opts) {
  var cfg = WEB_CHANNELS[key];
  // opts.asPng：分层模式必须用 PNG 保留 alpha（JPEG 会丢透明通道）；
  // opts.wantAll：分层要把本次返回的图层全部置入，不受张数设置限制。
  var options = opts || {};
  cdpListPages(function (listErr, pages) {
    if (listErr) { afterImages(listErr); return; }
    var target = null;
    for (var i = 0; i < pages.length; i++) {
      if (cfg.urlRe.test(pages[i].url || "")) { target = pages[i]; break; }
    }
    if (!target) { afterImages(new Error(cfg.noPage)); return; }
    var wsUrl = target.webSocketDebuggerUrl;
    var files = [];
    for (var j = 0; j < (names || []).length; j++) files.push(TEMP_IMAGE_DIR + "/" + names[j]);

    function cleanup() { for (var k = 0; k < files.length; k++) deleteLocalFile(files[k]); }

    function submit() {
      lastServedProvider = key;
      cdpEvaluate(wsUrl, cfg.submit(files.length, 180000, options.asPng), 200000, function (evalErr, value) {
        if (evalErr) { cleanup(); afterImages(evalErr); return; }
        if (!value || !value.ok || !value.images || !value.images.length) {
          cleanup();
          afterImages(new Error((value && value.error) || cfg.label + "没有返回生成图"));
          return;
        }
        var want = options.wantAll ? PLACE_ALL_MAX
          : (placeAllEnabled() ? PLACE_ALL_MAX
          : Math.max(1, Math.min(6, Number(count) || 1)));
        downloadWebImages(value.images.slice(-want), 0, [], function (downErr, images) {
          cleanup();
          if (downErr) { afterImages(downErr); return; }
          afterImages(null, images, value.sizes || null);
        });
      });
    }

    function typePrompt() {
      cdpEvaluate(wsUrl, cfg.focus(), 15000, function (focusErr, focus) {
        if (focusErr) { cleanup(); afterImages(focusErr); return; }
        if (!focus || !focus.ok) {
          cleanup();
          afterImages(new Error((focus && focus.error) || "找不到输入框，请确认页面已加载"));
          return;
        }
        // 分层模式不能追加「透明背景」要求：会干扰图层分解（第 0 层背景板必须不透明）。
        var finalText = options.wantAll ? prompt : withTransparent(prompt);
        function goSubmit(typeErr, typed) {
          if (typeErr) { cleanup(); afterImages(typeErr); return; }
          if (typed && typed.ok === false) {
            cleanup();
            afterImages(new Error(typed.error || "提示词没能写进输入框"));
            return;
          }
          submit();
        }
        if (cfg.inputMode === "exec" && cfg.inputScript) {
          // 千问 Slate：页面内 execCommand（CDP Input.insertText 写不进 DOM）
          cdpEvaluate(wsUrl, cfg.inputScript(finalText), 15000, goSubmit);
        } else if (cfg.inputMode === "auto" && cfg.inputScript) {
          // 通用渠道（即梦 / Lovart）：先走浏览器级真输入，再读 DOM 校验；
          // 没写进去就回退页面内 execCommand，避免像千问那样静默写空。
          cdpCommands(wsUrl, [
            { method: "Input.insertText", params: { text: finalText } }
          ], 15000, function (typeErr) {
            if (typeErr) { cdpEvaluate(wsUrl, cfg.inputScript(finalText), 15000, goSubmit); return; }
            var readScript = cfg.readScript ? cfg.readScript() : "";
            if (!readScript) { goSubmit(null, null); return; }
            cdpEvaluate(wsUrl, readScript, 10000, function (readErr, read) {
              if (!readErr && read && read.ok) { goSubmit(null, null); return; }
              cdpEvaluate(wsUrl, cfg.inputScript(finalText), 15000, goSubmit);
            });
          });
        } else {
          // Gemini Quill / 其他：浏览器级真输入
          cdpCommands(wsUrl, [
            { method: "Input.insertText", params: { text: finalText } }
          ], 15000, function (typeErr) { goSubmit(typeErr, null); });
        }
      });
    }

    // 先切到生图模式（可能换 DOM），再注入参考图，最后输入并发送。
    cdpEvaluate(wsUrl, cfg.mode(), 15000, function (modeErr, modeResult) {
      if (modeErr) { cleanup(); afterImages(modeErr); return; }
      if (modeResult && modeResult.ok === false) {
        cleanup(); afterImages(new Error(modeResult.error)); return;
      }
      if (modeResult && modeResult.clicked) {
        window.setTimeout(function () { afterModeReady(); }, 2500);
      } else {
        afterModeReady();
      }
    });

    // 千问/Gemini 的上传入口是「点一次选一张」：页面在 change 后会立刻消费并
    // 移除 input.files，且部分站点不支持 multiple。逐张注入，每张都重新打开入口。
    function afterModeReady() {
      if (!files.length) { typePrompt(); return; }
      var idx = 0;
      function nextFile() {
        if (idx >= files.length) { typePrompt(); return; }
        var one = [files[idx++]];
        function doSet() {
          cdpSetFiles(wsUrl, one, function (setErr) {
            if (setErr) { cleanup(); afterImages(setErr); return; }
            // 让页面消费完这一张再打开下一个上传入口
            window.setTimeout(nextFile, 600);
          }, cfg.fileSelector);
        }
        var prep = cfg.fileScript ? cfg.fileScript() : "";
        if (!prep) { doSet(); return; }
        cdpEvaluate(wsUrl, prep, 20000, function (prepErr, prepResult) {
          if (prepErr) { cleanup(); afterImages(prepErr); return; }
          if (prepResult && prepResult.ok === false) {
            cleanup(); afterImages(new Error(prepResult.error)); return;
          }
          window.setTimeout(doSet, prepResult && prepResult.clicked ? 700 : 200);
        });
      }
      nextFile();
    }
  });
}

/* ==================== Gemini API 渠道（Nano Banana 3） ====================
   面板直连 Gemini API，不经过本机服务（服务端是 EXE 无源码，无法新增 provider）。
   API Key 只写在扩展目录的 gemini-api.json 里：不进仓库、不进服务配置。
   ⚠️ 请求/响应字段名按官方文档整理，尚未真机验证；全部集中在 GEMINI_API.field，
   真机校准后只改这一处。请求走 xhrRequest（浏览器网络栈），自动遵循系统代理，
   避免 Node 直连在需要代理时失败。 */

var GEMINI_API = {
  base: "https://generativelanguage.googleapis.com/v1beta",
  model: "gemini-nano-banana-3",
  confFile: "gemini-api.json",
  maxRefs: 14,          // 官方：最多 14 张参考图
  // 官方文档要点：图层分解靠提示词，background 必须留空或 AUTO（设 TRANSPARENT
  // 会让第 0 层背景板也透明）；分层 SVG 用 imageConfig.task = "SVG_LAYERING"；
  // 放大用 task = "upscale"（仅图像输入，加文本会 400）。
  field: {
    contents: "contents",
    generationConfig: "generationConfig",
    imageConfig: "imageConfig",
    imageOutputOptions: "imageOutputOptions",
    mimeType: "mimeType",
    background: "background",
    task: "task",
    imageSize: "imageSize",
    aspectRatio: "aspectRatio",
    thinkingLevel: "thinkingLevel"
  }
};

function isPanelApiChannel(name) {
  return name === "gemini_api";
}

// 入口分派用：网页版走 CDP，Gemini API 走面板直连，两者都不经过本机服务出图。
function isPanelTakeoverChannel(name) {
  return isWebChannel(name) || isPanelApiChannel(name);
}

function geminiApiConfPath() {
  return extensionDirPath() + "\\" + GEMINI_API.confFile;
}

// 读本地配置；文件不存在或损坏时返回空 Key，不抛错（首次使用属正常情况）。
function loadGeminiApiConf() {
  var conf = { apiKey: "", model: GEMINI_API.model };
  var path = geminiApiConfPath();
  try {
    var raw = null;
    if (hasNode) {
      var fs = nodeRequire("fs");
      if (fs.existsSync(path)) raw = JSON.parse(fs.readFileSync(path, "utf8"));
    } else if (window.cep && window.cep.fs && typeof window.cep.fs.readFile === "function") {
      var read = window.cep.fs.readFile(path, window.cep.encoding.UTF8);
      if (read && read.err === 0 && read.data) raw = JSON.parse(String(read.data));
    }
    if (raw && typeof raw === "object") {
      if (raw.apiKey) conf.apiKey = String(raw.apiKey);
      if (raw.model) conf.model = String(raw.model);
    }
  } catch (e) {}
  return conf;
}

function saveGeminiApiConf(conf) {
  var path = geminiApiConfPath();
  var payload = JSON.stringify({
    apiKey: String(conf.apiKey || ""),
    model: String(conf.model || GEMINI_API.model)
  }, null, 2);
  if (hasNode) {
    nodeRequire("fs").writeFileSync(path, payload, "utf8");
    return true;
  }
  if (window.cep && window.cep.fs && typeof window.cep.fs.writeFile === "function") {
    var res = window.cep.fs.writeFile(path, payload, window.cep.encoding.UTF8);
    if (res && res.err === 0) return true;
  }
  throw new Error("写入 Gemini API 配置失败（扩展目录不可写）");
}

function geminiApiKey() {
  return loadGeminiApiConf().apiKey;
}

// 统一请求入口：Key 放查询串（避免自定义头触发额外预检），走浏览器网络栈。
function geminiApiRequest(method, path, body, done) {
  var key = geminiApiKey();
  if (!key) { done(new Error("还没有配置 Gemini API Key：请在「通道 API Key」里粘贴并保存")); return null; }
  var url = GEMINI_API.base + path + (path.indexOf("?") >= 0 ? "&" : "?") + "key=" + encodeURIComponent(key);
  return xhrRequest(method, url, { "Content-Type": "application/json" }, body, function (err, data) {
    if (err) { done(err); return; }
    if (data && data.error) {
      done(new Error("Gemini API 返回错误：" + (data.error.message || JSON.stringify(data.error))));
      return;
    }
    done(null, data);
  });
}

// 容错解析：字段名可能是 inlineData / inline_data，mimeType / mime_type，
// 一次响应里可能同时有图片、SVG 与文本说明。
function geminiApiParse(data) {
  var out = { images: [], svgs: [], texts: [] };
  var cands = (data && data.candidates) || [];
  for (var c = 0; c < cands.length; c++) {
    var parts = (cands[c] && cands[c].content && cands[c].content.parts) || [];
    for (var p = 0; p < parts.length; p++) {
      var part = parts[p] || {};
      var inline = part.inlineData || part.inline_data;
      if (inline && inline.data) {
        var mime = String(inline.mimeType || inline.mime_type || "");
        if (/svg/i.test(mime)) out.svgs.push(inline.data);
        else if (/^image\//i.test(mime)) out.images.push(inline.data);
        continue;
      }
      if (typeof part.text === "string" && part.text) out.texts.push(part.text);
    }
  }
  return out;
}

// 从 PNG 头读真实尺寸：API 不返回尺寸，而分层置入必须知道画布大小。
function pngSizeFromBase64(b64) {
  try {
    if (typeof Buffer === "undefined") return null;
    var head = Buffer.from(String(b64).slice(0, 64), "base64");
    if (head.length < 24 || head.readUInt32BE(0) !== 0x89504e47) return null;
    return { w: head.readUInt32BE(16), h: head.readUInt32BE(20) };
  } catch (e) { return null; }
}

function geminiApiLoadRefs(names, done) {
  var out = [];
  var index = 0;
  function next() {
    if (index >= names.length) { done(null, out); return; }
    var name = names[index++];
    readLocalFileBase64(TEMP_IMAGE_DIR + "/" + name, function (err, b64) {
      if (err) { done(err); return; }
      var mime = /\.jpe?g$/i.test(name) ? "image/jpeg" : (/\.webp$/i.test(name) ? "image/webp" : "image/png");
      out.push({ mimeType: mime, data: b64 });
      next();
    });
  }
  next();
}

// opts: prompt / images[{mimeType,data}] / background / task / imageSize / aspectRatio / thinking / mimeType
function geminiApiGenerate(opts, done) {
  var F = GEMINI_API.field;
  var parts = [];
  if (opts.prompt) parts.push({ text: String(opts.prompt) });
  var refs = opts.images || [];
  for (var i = 0; i < refs.length; i++) {
    parts.push({ inlineData: { mimeType: refs[i].mimeType || "image/png", data: refs[i].data } });
  }
  var imageConfig = {};
  if (opts.background) imageConfig[F.background] = opts.background;
  if (opts.task) imageConfig[F.task] = opts.task;
  if (opts.imageSize) imageConfig[F.imageSize] = opts.imageSize;
  if (opts.aspectRatio) imageConfig[F.aspectRatio] = opts.aspectRatio;
  var gen = {};
  gen[F.imageConfig] = imageConfig;
  if (opts.mimeType) {
    var outOpts = {};
    outOpts[F.mimeType] = opts.mimeType;
    gen[F.imageOutputOptions] = outOpts;
  }
  if (opts.thinking) {
    var th = {};
    th[F.thinkingLevel] = opts.thinking;
    gen.thinkingConfig = th;
  }
  var body = {};
  body[F.contents] = [{ role: "user", parts: parts }];
  body[F.generationConfig] = gen;
  var model = opts.model || loadGeminiApiConf().model || GEMINI_API.model;
  return geminiApiRequest("POST", "/models/" + encodeURIComponent(model) + ":generateContent", body, function (err, data) {
    if (err) { done(err); return; }
    var parsed = geminiApiParse(data);
    if (!parsed.images.length && !parsed.svgs.length) {
      var hint = parsed.texts.length ? "；模型返回文本：" + parsed.texts.join(" ").slice(0, 200) : "";
      done(new Error("Gemini API 没有返回图片" + hint));
      return;
    }
    done(null, parsed);
  });
}

// 文生图 / 图生图 / 参考图入口：与 runWebGenerate 同签名，方便两个入口统一分派。
function runPanelApiGenerate(names, prompt, count, afterImages) {
  log(providerShortLabel(selectedProvider()) + " · 面板直连 Gemini API", "ok");
  geminiApiLoadRefs(names || [], function (refErr, refs) {
    if (refErr) { afterImages(refErr); return; }
    if (refs.length > GEMINI_API.maxRefs) {
      afterImages(new Error("Gemini API 最多支持 " + GEMINI_API.maxRefs + " 张参考图，当前 " + refs.length + " 张"));
      return;
    }
    geminiApiGenerate({ prompt: prompt, images: refs, imageSize: "2K" }, function (err, parsed) {
      if (err) { afterImages(err); return; }
      afterImages(null, parsed.images);
    });
  });
}

// 网络检测：只列模型验证 Key 与连通性，不产生任何生成消耗。
function runGeminiApiCheck(out) {
  if (out) { out.textContent = "Gemini API 检测中…"; out.className = "test-result"; }
  if (!geminiApiKey()) {
    if (out) { out.textContent = "\u2715 还没有配置 Gemini API Key"; out.className = "test-result err"; }
    return;
  }
  geminiApiRequest("GET", "/models", null, function (err, data) {
    if (err) {
      if (out) { out.textContent = "\u2715 " + err.message; out.className = "test-result err"; }
      log("网络 · Gemini API · " + err.message, "err");
      return;
    }
    var models = (data && data.models) || [];
    var hit = models.filter(function (m) { return String(m.name || "").indexOf("nano-banana") >= 0; });
    var text = "\u2713 Gemini API 可用 · 共 " + models.length + " 个模型" +
      (hit.length ? " · 命中 " + hit.length + " 个 nano-banana 模型" : " · 未列出 nano-banana（可能未开通）");
    if (out) { out.textContent = text; out.className = "test-result ok"; }
    log("网络 · Gemini API · " + text, "ok");
  });
}

// 供文生图 / 工坊两个入口统一分派。
function runWebGenerate(names, prompt, count, afterImages) {
  var provider = selectedProvider();
  if (isPanelApiChannel(provider)) {
    runPanelApiGenerate(names, prompt, count, afterImages);
    return;
  }
  log(providerShortLabel(provider) + " · 面板直连浏览器生成", "ok");
  if (provider === "doubao_web") {
    runDoubaoWebMulti(names, prompt, count, afterImages);
  } else if (WEB_CHANNELS[provider]) {
    runWebChannelMulti(provider, names, prompt, count, afterImages);
  } else {
    afterImages(new Error("未知的网页版渠道：" + provider));
  }
}

// CDP 的 Runtime.evaluate 只能走 WebSocket。
// 面板页面的浏览器 WebSocket 会带
// Origin，被新版 Edge 的调试端口拒绝；这里用 Node 自己发不带 Origin 的握手。
function cdpEvaluate(wsUrl, expression, timeoutMs, done) {
  if (!hasNode && bridgeAvailable()) {
    bridgeCall({ op: "eval", ws: wsUrl, expr: expression }, timeoutMs || 15000, function (bridgeErr, value) {
      if (bridgeErr) { done(new Error("页面脚本执行失败：" + bridgeErr.message)); return; }
      done(null, value);
    });
    return;
  }
  var net, crypto, urlLib;
  try {
    net = nodeRequire("net");
    crypto = nodeRequire("crypto");
    urlLib = nodeRequire("url");
  } catch (e) {
    done(new Error("面板 Node 模块不可用，无法连接浏览器调试端口"));
    return;
  }
  var parsed = urlLib.parse(wsUrl);
  var host = parsed.hostname || "127.0.0.1";
  var port = Number(parsed.port) || CDP_PORT;
  var wsPath = parsed.path || "/";
  var key = crypto.randomBytes(16).toString("base64");
  var sock = net.connect(port, host);
  var buf = bufferAlloc(0);
  var handshaken = false, finished = false, frameText = "";
  var timer = window.setTimeout(function () { finish(new Error("浏览器调试端口响应超时")); }, timeoutMs || 15000);

  function finish(err, value) {
    if (finished) return;
    finished = true;
    window.clearTimeout(timer);
    try { sock.destroy(); } catch (e2) {}
    done(err, value);
  }

  function sendFrame(text) {
    var payload = bufferFromText(text), len = payload.length, head;
    if (len < 126) { head = bufferAlloc(2); head[1] = 0x80 | len; }
    else if (len < 65536) { head = bufferAlloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
    else { head = bufferAlloc(10); head[1] = 0x80 | 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
    head[0] = 0x81;
    var mask = crypto.randomBytes(4), masked = bufferAlloc(len);
    for (var i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    sock.write(Buffer.concat([head, mask, masked]));
  }

  function handleMessage(text) {
    var msg;
    try { msg = JSON.parse(text); } catch (parseError) { return; }
    if (!msg || msg.id !== 1) return;
    if (msg.error) { finish(new Error("浏览器返回错误：" + (msg.error.message || "未知"))); return; }
    var result = msg.result || {};
    if (result.exceptionDetails) {
      finish(new Error("页面脚本出错：" + (result.exceptionDetails.text || "未知")));
      return;
    }
    var value = result.result && result.result.value;
    if (value === undefined) { finish(new Error("页面没有返回抓图结果")); return; }
    finish(null, value);
  }

  function parseFrames() {
    while (buf.length >= 2) {
      var b0 = buf[0], b1 = buf[1];
      var fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      var len = b1 & 0x7f, offset = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = buf.readUInt32BE(6); offset = 10; }
      var frameLen = offset + (masked ? 4 : 0) + len;
      if (buf.length < frameLen) return;
      var payload = buf.slice(offset + (masked ? 4 : 0), frameLen);
      buf = buf.slice(frameLen);
      if (opcode === 8) { finish(new Error("浏览器关闭了调试连接")); return; }
      if (opcode === 1 || opcode === 0) {
        frameText += payload.toString("utf8");
        if (fin) { var text = frameText; frameText = ""; handleMessage(text); return; }
      }
    }
  }

  sock.on("connect", function () {
    sock.write("GET " + wsPath + " HTTP/1.1\r\nHost: " + host + ":" + port +
      "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key +
      "\r\nSec-WebSocket-Version: 13\r\n\r\n");
  });
  sock.on("data", function (chunk) {
    buf = Buffer.concat([buf, chunk]);
    if (!handshaken) {
      var idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      var head = buf.slice(0, idx).toString("utf8");
      if (!/^HTTP\/1\.1 101/i.test(head)) {
        finish(new Error("浏览器调试连接被拒绝（" + head.split("\r\n")[0] + "）：请重新双击「启动网页版浏览器.bat」"));
        return;
      }
      handshaken = true;
      buf = buf.slice(idx + 4);
      sendFrame(JSON.stringify({
        id: 1, method: "Runtime.evaluate",
        params: { expression: expression, returnByValue: true, awaitPromise: true }
      }));
    }
    parseFrames();
  });
  sock.on("error", function (error) { finish(new Error("连接浏览器调试端口失败：" + error.message)); });
  sock.on("close", function () { if (!finished) finish(new Error("浏览器调试连接已关闭")); });
}

// 只取页面里最后一张「结果图」：规则与服务注入豆包页面的抓图脚本一致，
// 但不做「生成前的图片快照」比对，因为这里要抓的是已经生成完的图。
function lastWebImageScript() {
  return "(async function(){" +
    "var srcOf=function(i){return i.currentSrc||i.src||'';};" +
    "var imgs=Array.prototype.slice.call(document.images).filter(function(i){" +
    "var s=srcOf(i);if(!s)return false;" +
    "var base=/byteimg|rc_gen_image|oaiusercontent/i.test(s);" +
    "var gem=/^blob:/i.test(s)&&(/AI 生成/i.test(i.alt||'')||/image animate/i.test(i.className||''));" +
    "return (base||gem)&&i.naturalWidth>=640&&i.naturalHeight>=640&&!/lightbox/i.test(i.alt||'');" +
    "});" +
    "if(!imgs.length) return {ok:false,error:'页面里没有找到已生成的图片'};" +
    "var i=imgs[imgs.length-1],src=srcOf(i);" +
    "if(/^blob:/i.test(src)){var c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;var x=c.getContext('2d');x.drawImage(i,0,0);src=c.toDataURL('image/jpeg',0.95);}" +
    "return {ok:true,src:src,width:i.naturalWidth,height:i.naturalHeight,count:imgs.length,title:document.title};" +
    "})()";
}

function grabLastFromPages(pages, index, lastError, done) {
  if (index >= pages.length) {
    done(new Error((lastError || "所有页面里都没有找到生成图") + "；请确认网页里已有生成结果"));
    return;
  }
  cdpEvaluate(pages[index].webSocketDebuggerUrl, lastWebImageScript(), 12000, function (err, value) {
    if (err) { grabLastFromPages(pages, index + 1, err.message, done); return; }
    if (!value || !value.ok || !value.src) {
      grabLastFromPages(pages, index + 1, value && value.error ? value.error : "页面里没有生成图", done);
      return;
    }
    done(null, {
      src: value.src,
      width: value.width,
      height: value.height,
      pageTitle: String(value.title || pages[index].title || "网页会话")
    });
  });
}

function downloadImageBase64(url, hops, done) {
  // Gemini 的结果图是页面内 blob:，已在 geminiSubmitScript 里转成 dataURL；
  // 面板进程无法直接访问 blob:，这里必须原生支持 dataURL，否则会走到 http.get 失败。
  var dataMatch = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(url);
  if (dataMatch) { done(null, dataMatch[1].replace(/\s+/g, "")); return; }
  if (/^blob:/i.test(url)) { done(new Error("生成图是浏览器 blob 地址，需在页面内转换后才能下载")); return; }
  if (hops > 3) { done(new Error("图片下载重定向次数过多")); return; }
  if (!hasNode && bridgeAvailable()) {
    var outFile = TEMP_IMAGE_DIR + "/webimg-" + (++BRIDGE_SEQ) + ".b64";
    bridgeCall({ op: "download", url: url, outFile: outFile.replace(/\//g, "\\") }, 60000, function (bridgeErr) {
      if (bridgeErr) { done(new Error("图片下载失败：" + bridgeErr.message)); return; }
      var read = window.cep.fs.readFile(outFile, window.cep.encoding.UTF8);
      try { window.cep.fs.deleteFile(outFile); } catch (cleanError) {}
      if (!read || read.err !== 0 || !read.data) { done(new Error("图片读取失败")); return; }
      done(null, String(read.data).replace(/\s+/g, ""));
    });
    return;
  }
  var urlLib, httpLib, httpsLib;
  try {
    urlLib = nodeRequire("url");
    httpLib = nodeRequire("http");
    httpsLib = nodeRequire("https");
  } catch (e) { done(new Error("面板 Node 不可用，无法下载生成图：" + (e && e.message) + "；环境 " + nodeEnvInfo())); return; }
  var parsed = urlLib.parse(url);
  var isHttps = parsed.protocol === "https:";
  var settled = false;
  function finish(err, value) { if (settled) return; settled = true; done(err, value); }
  var options = {
    hostname: parsed.hostname,
    port: parsed.port || (isHttps ? 443 : 80),
    path: parsed.path,
    headers: { "User-Agent": "Mozilla/5.0 YobisCreator" }
  };
  var req = (isHttps ? httpsLib : httpLib).get(options, function (res) {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      downloadImageBase64(urlLib.resolve(url, res.headers.location), hops + 1, finish);
      return;
    }
    if (res.statusCode !== 200) { res.resume(); finish(new Error("图片下载失败（HTTP " + res.statusCode + "）")); return; }
    var chunks = [], size = 0;
    res.on("data", function (chunk) {
      size += chunk.length;
      if (size > CDP_MAX_IMAGE_BYTES) {
        try { req.destroy(); } catch (e3) {}
        finish(new Error("图片超过 40 MB"));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", function () {
      var data = Buffer.concat(chunks);
      var head = data.slice(0, 8).toString("hex");
      if (!data.length || !(head.indexOf("89504e47") === 0 ||
          head.indexOf("ffd8ff") === 0 || head.indexOf("52494646") === 0)) {
        finish(new Error("下载到的内容不是有效图片"));
        return;
      }
      finish(null, data.toString("base64"));
    });
  });
  req.on("error", function (error) { finish(new Error("图片下载失败：" + error.message)); });
  req.setTimeout(30000, function () {
    try { req.destroy(); } catch (e4) {}
    finish(new Error("图片下载超时"));
  });
}

// 网页通道取不到时，退回到面板本次会话拿到的最后一张图，或本地最近一张结果图。
// 结果图命名固定为 yobis-<时间戳>-<随机数>.png，参考图/上传图不会混进来。
function readLastLocalImage(done) {
  var fs, pathLib, osLib;
  try {
    fs = nodeRequire("fs");
    pathLib = nodeRequire("path");
    osLib = nodeRequire("os");
  } catch (e) { done(new Error("面板 Node 不可用，无法读取本地结果图")); return; }
  var dirs = [TEMP_IMAGE_DIR];
  try { dirs.push(pathLib.join(osLib.tmpdir(), "YobisCreator").replace(/\\/g, "/")); } catch (e2) {}
  var newest = null;
  for (var d = 0; d < dirs.length; d++) {
    var names;
    try { names = fs.readdirSync(dirs[d]); } catch (readError) { continue; }
    for (var i = 0; i < names.length; i++) {
      if (!/^yobis-\d{10,}-\d+\.(png|jpe?g|webp)$/i.test(names[i])) continue;
      var full = dirs[d] + "/" + names[i];
      var stat;
      try { stat = fs.statSync(full); } catch (statError) { continue; }
      if (!stat.isFile() || stat.size < 1024 || stat.size > CDP_MAX_IMAGE_BYTES) continue;
      var when = stat.mtime.getTime();
      if (!newest || when > newest.time) newest = { path: full, time: when };
    }
  }
  if (!newest) { done(new Error("本地也没有找到最近生成的结果图")); return; }
  try {
    done(null, { base64: fs.readFileSync(newest.path).toString("base64"), source: "本地最近结果图" });
  } catch (e5) { done(new Error("读取本地结果图失败：" + e5.message)); }
}

function resolveLastImage(done) {
  function fallback(reason) {
    if (lastGeneratedBase64) {
      done(null, { base64: lastGeneratedBase64, source: "本次会话最后一次生成结果" });
      return;
    }
    readLastLocalImage(function (localErr, local) {
      if (localErr) { done(new Error(reason + "；且" + localErr.message)); return; }
      done(null, local);
    });
  }
  cdpListPages(function (listErr, pages) {
    if (listErr) { fallback(listErr.message); return; }
    grabLastFromPages(pages, 0, "", function (grabErr, info) {
      if (grabErr) { fallback(grabErr.message); return; }
      downloadImageBase64(info.src, 0, function (downErr, base64) {
        if (downErr) { fallback(downErr.message); return; }
        var title = String(info.pageTitle || "网页会话").replace(/\s*-\s*(豆包|ChatGPT).*$/i, "");
        done(null, {
          base64: base64,
          source: "网页末图 · " + title,
          width: info.width,
          height: info.height
        });
      });
    });
  });
}

function runFetchLastImage() {
  if (jobTimer) { log("已有任务在进行中，先停止或等待完成", "busy"); return; }
  var mode = $("placeMode").value;
  if (prepInFlight) { log("正在检查 Photoshop 文档，请稍候…", "busy"); return; }
  prepInFlight = true;
  prepareTarget(mode, function (docError, snapshot) {
    prepInFlight = false;
    if (docError) { log("停止 · " + docError.message, "err"); return; }
    if (mode === "selection" && !(snapshot && snapshot.hasSelection)) {
      log("停止 · 置入方式为「贴合选区」但当前没有选区，请先框选区域", "err");
      return;
    }
    startJob("获取末图 · 强制读取最后一张生成图");
    setBusy(true);
    setStep("1/2 读取网页会话里最后一张已生成的图", 0.15);
    setLastImageState("正在读取…", "");
    var seq = currentJobSeq();
    resolveLastImage(function (err, image) {
      if (isJobStale(seq)) return;
      if (stopRequested) { failJob("已停止，未置入任何图层"); setLastImageState("已停止", "err"); return; }
      if (err) { failJob(err.message); setLastImageState("未取到", "err"); return; }
      var label = ($("prompt").value || "").replace(/^\s+|\s+$/g, "").slice(0, 40) || "末图";
      setStep("2/2 按「" + placeModeShort(mode) + "」置入 Photoshop", 0.65);
      log("取得末图 · " + image.source + (image.width ? " · " + image.width + "×" + image.height : ""), "ok");
      placeImage(image.base64, "YOBIS · 末图 · " + label, mode, snapshot, function (placeErr) {
        if (isJobStale(seq)) return;
        if (placeErr) { failJob(placeErr.message); setLastImageState("置入失败", "err"); return; }
        try { $("preview").src = dataUriFor(image.base64); $("shot").hidden = false; } catch (previewError) {}
        setLastImageState("已置入 " + timeLabel() + " · " + image.source, "ok");
        finishJob("完成 · " + placementText(mode, 1) + " · 末图（" + image.source + "）");
      });
    });
  });
}

function runGenerate() {
  if (jobTimer) { log("已有任务在进行中，先停止或等待完成", "busy"); return; }
  if (!configKey()) {
    log("正在连接本机服务…", "busy");
    loadPanelConfig(function (configError) {
      if (configError) { log(configError.message, "err"); return; }
      runGenerate();
    });
    return;
  }
  var prompt, count, mode;
  try {
    validateConfig();
    prompt = $("prompt").value.replace(/^\s+|\s+$/g, "");
    if (!prompt) throw new Error("请填写画面描述");
    if (prompt.length > 4000) throw new Error("画面描述不能超过 4000 个字符");
    count = Number($("count").value);
    mode = $("placeMode").value;
  } catch (error) {
    log("停止 · " + error.message, "err");
    return;
  }

  var blocked = channelBlockedReason();
  if (blocked) {
    providerKeyRowVisible();
    log("停止 · " + blocked, "err");
    return;
  }

  // Validate the target before spending a generation call: no document or no
  // selection used to fail only after the image had already been produced.
  if (prepInFlight) { log("正在检查 Photoshop 文档，请稍候…", "busy"); return; }
  prepInFlight = true;
  prepareTarget(mode, function (docError, snapshot) {
    prepInFlight = false;
    if (docError) { log("停止 · " + docError.message, "err"); return; }
    if (mode === "selection" && !(snapshot && snapshot.hasSelection)) {
      log("停止 · 置入方式为「贴合选区」但当前没有选区，请先框选区域", "err");
      return;
    }
    // 尺寸放在文档快照之后解析：「原图比例」要用实时画布宽高。
    var resolved;
    try {
      if (snapshot && snapshot.width) applySourceRatio(snapshot.width, snapshot.height);
      resolved = resolveSize();
    } catch (sizeError) {
      log("停止 · " + sizeError.message, "err");
      return;
    }
    var finalPrompt = enrichPromptWithSpecs(prompt, resolved, count);
    startJob("文生图 · " + providerShortLabel(selectedProvider()) + " · 生成并置入");
    setBusy(true);
    setStep("1/3 请求图片服务（通常 10–60 秒）", 0.12);
    log("提示词已附上" + (resolved.size && resolved.size !== "auto"
      ? "比例 " + resolved.size.replace("x", "×") + "、" : "") +
      "清晰度 " + (activeTierEdge() / 1024) + "K、张数 " + count, "ok");
    var seq = currentJobSeq();
    var refCount = genReferences.length;

    function afterImages(err, images) {
      if (isJobStale(seq)) return;
      if (stopRequested) { failJob("已停止，未置入任何图层"); return; }
      if (err) { failJob(err.message); return; }
      var mismatch = servedProviderMismatch();
      if (mismatch) { failJob(mismatch); return; }
      log("通道确认 · " + providerShortLabel(lastServedProvider || selectedProvider()), "ok");
      try {
        assertFreshResults(images, []);
      } catch (checkError) {
        failJob(checkError.message);
        return;
      }
      var fitted = fitRequestedCount(images, count, placeAllEnabled());
      if (!fitted.images.length) { failJob("服务没有返回可用图片"); return; }
      setStep("2/3 收到 " + fitted.images.length + " 张图，开始置入", 0.4);
      placeNext(fitted.images, 0, prompt, mode, snapshot, seq, 0, fitted.missing);
    }

    if (!refCount) {
      // 网页版渠道（豆包/千问/Gemini）也走面板接管：服务端那条链路在豆包改版后发不出提示词
      if (isPanelTakeoverChannel(selectedProvider())) {
        runWebGenerate([], finalPrompt, count, afterImages);
        return;
      }
      requestImages(finalPrompt, resolved.size, count, afterImages);
      return;
    }

    setStep("1/3 上传 " + refCount + " 张参考图", 0.1);
    prepareGenReferenceFiles(function (refError, names) {
      if (isJobStale(seq)) return;
      if (refError) { failJob(refError.message); return; }
      if (!names.length) { failJob("参考图写入失败，请重试"); return; }
      log("使用 " + names.length + " 张参考图生成", "ok");
      if (names.length && isPanelTakeoverChannel(selectedProvider())) {
        log(providerShortLabel(selectedProvider()) + " · 面板直连浏览器，按 " + names.length + " 张参考图生成", "ok");
        runWebGenerate(names, finalPrompt, count, afterImages);
        return;
      }
      requestReferenceGenerate(finalPrompt, names, resolved.size, count, afterImages);
    });
  });
}

function placeNext(images, index, prompt, mode, snapshot, seq, placed, missing, layerLabel) {
  if (isJobStale(seq)) return;
  if (stopRequested) {
    failJob("已停止，已置入 " + placed + " 个图层" + (placed ? "（可在 PS 中撤销）" : ""));
    return;
  }
  if (index >= images.length) {
    var note = "完成 · " + placementText(mode, placed);
    if (missing) note += "；服务只返回 " + (placed) + " 张，少于请求的 " + (placed + missing) + " 张";
    finishJob(note);
    return;
  }
  var name = "YOBIS · " + String(layerLabel || prompt).slice(0, 40) + (images.length > 1 ? " · " + (index + 1) : "");
  setStep("3/3 置入第 " + (index + 1) + "/" + images.length + " 个图层", 0.4 + 0.6 * (index / images.length));
  placeImage(images[index], name, mode, snapshot, function (err) {
    if (isJobStale(seq)) return;
    if (err) {
      failJob(err.message + (placed ? "；已完成 " + placed + " 层，可撤销" : ""));
      return;
    }
    $("preview").src = "data:image/png;base64," + normalizeBase64(images[index]);
    $("shot").hidden = false;
    placeNext(images, index + 1, prompt, mode, snapshot, seq, placed + 1, missing);
  });
}

function readLocalImageBase64(filePath, done) {
  try {
    var fs = nodeRequire("fs");
    var normalized = String(filePath).replace(/\\/g, "/");
    var stat = fs.statSync(normalized);
    if (!stat.isFile() || stat.size < 1 || stat.size > 40 * 1024 * 1024) {
      throw new Error("参考图为空或超过 40 MB");
    }
    var data = fs.readFileSync(normalized);
    done(null, data.toString("base64"));
  } catch (error) {
    done(new Error("读取 Photoshop 参考图失败：" + error.message));
  }
}

function enhanceDimensions(width, height, edge) {
  if (!(width > 0 && height > 0) || [1024, 2048, 4096].indexOf(edge) < 0) throw new Error("清晰化尺寸无效");
  var scale = edge / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function openLastEnhanced() {
  if (!lastEnhancedPath || !lastEnhancedSize) {
    try {
      var saved = JSON.parse(window.localStorage.getItem("yobis-last-enhanced") || "null");
      if (saved && saved.path && saved.width && saved.height) { lastEnhancedPath = saved.path; lastEnhancedSize = saved; }
    } catch (storageError) {}
  }
  if (!lastEnhancedPath || !lastEnhancedSize) { log("暂无可重试的结果，请先完成一次清晰化", "err"); return; }
  if (!jobTimer) { setBusy(true); startJob("打开上次清晰化结果"); }
  jsxCall("YOBIS_openEnhanced(" + JSON.stringify(lastEnhancedPath) + "," + lastEnhancedSize.width + "," + lastEnhancedSize.height + ")", function (error, result) {
    if (error) { failJob(error.message + "；图片已保留，可点击重试打开，不必重新生成"); return; }
    finishJob("清晰化完成 · 新文档 " + result.width + "×" + result.height + " px，原图保留");
  });
}

function runEnhance(edge) {
  if (jobTimer) { log("已有任务在进行中", "busy"); return; }
  if (!configKey()) {
    loadPanelConfig(function (error) { if (error) log(error.message, "err"); else runEnhance(edge); });
    return;
  }
  try { validateConfig(); } catch (error) { log(error.message, "err"); return; }

  setBusy(true);
  startJob("图片清晰化 · " + (edge / 1024) + "K");
  setStep("读取原图，确认比例", null);
  var seq = currentJobSeq();
  var file = $("enhanceImage").files && $("enhanceImage").files[0];
  if (file) {
    fileToBase64(file, function (error, image) {
      if (isJobStale(seq)) return;
      if (error) { failJob(error.message); return; }
      var probe = new Image();
      probe.onload = function () {
        if (isJobStale(seq)) return;
        submit(image, probe.naturalWidth || probe.width, probe.naturalHeight || probe.height);
      };
      probe.onerror = function () { if (!isJobStale(seq)) failJob("无法读取图片尺寸"); };
      probe.src = "data:" + (file.type || "image/png") + ";base64," + image;
    });
  } else {
    jsxCall("YOBIS_exportMergedReference()", function (error, info) {
      if (isJobStale(seq)) return;
      if (error) { failJob(error.message + "（未选择文件时需要 PS 当前文档）"); return; }
      readLocalFileBase64(info.path, function (readError, base64) {
        if (isJobStale(seq)) return;
        deleteLocalFile(info.path);
        if (readError) { failJob("读取 PS 参考图失败：" + readError.message); return; }
        submit(base64, info.width, info.height);
      });
    });
  }

  function submit(image, width, height) {
    if (isJobStale(seq)) return;
    if (stopRequested) { failJob("已停止，未打开新文档"); return; }
    var size;
    try { size = enhanceDimensions(width, height, edge); } catch (error) { failJob(error.message); return; }
    setStep("AI 清晰化中 · 目标 " + size.width + "×" + size.height + " px", null);
    var prompt = "Enhance the attached image for clarity: reduce noise, deblur gently, improve natural edge definition and material detail. Preserve the entire original composition, all object geometry, colors, exact text and logos. Do not redesign, add, remove or crop elements. Keep original aspect ratio " + width + ":" + height + ". Target output " + size.width + "x" + size.height + " pixels. Return the enhanced image.";
    writeBase64Temp("upload", image, function (error, imageName) {
      if (isJobStale(seq)) return;
      if (error) { failJob(error.message); return; }
      requestImageEdit(prompt, imageName, "", function (error, images) {
        if (isJobStale(seq)) return;
        if (stopRequested) { failJob("已停止，未打开新文档"); return; }
        if (error) { failJob(error.message); return; }
        try { assertFreshResults(images, [image]); } catch (checkError) { failJob(checkError.message); return; }
        setStep("校准尺寸并在 PS 新文档打开", 0.9);
        writeTemp(images[0], function (error, path) {
          if (isJobStale(seq)) return;
          if (error) { failJob(error.message); return; }
          lastEnhancedPath = path.replace(/\\/g, "/");
          lastEnhancedSize = size;
          try {
            window.localStorage.setItem("yobis-last-enhanced",
              JSON.stringify({ path: lastEnhancedPath, width: size.width, height: size.height }));
          } catch (storageError) {}
          openLastEnhanced();
        });
      });
    });
  }
}

/* ------- 产品精修 · 可折叠选项开关 -------
   依据「产品精修内容参考.md」11 类整理：同义与重叠项已合并/跳过，共 60 个
   互不重复的开关。开启的项在生成时以【精修要求】追加到发给模型的提示词，
   不改动用户手写的「精修要求」文本框；勾选状态与面板展开状态存 localStorage。
   被合并跳过的重复项：锈点并入金属、杂光与高光塑形合并、脏阴影与投影断层
   合并、杂乱反光合并、沙眼与陶瓷黑点合并、溢色与白边/边缘串色合并、
   平台「不改结构」与「天然纹理保真」合并。 */

var RETOUCH_STORE_KEY = "yobis.cep.retouch-options";
var RETOUCH_OPEN_KEY = "yobis.cep.retouch-options-open";
var RETOUCH_COMMON_IDS = [
  "dust", "fingerprint", "scratch", "highlight", "shadow",
  "whiteBalance", "edgeFringe", "sharpen", "fidelity", "backgroundClean"
];
// [分组名, [[id, 界面短标签, 注入提示词的需求文本], ...]]
var RETOUCH_OPTION_GROUPS = [
  ["脏污与异物", [
    ["dust", "灰尘 / 浮尘 / 颗粒", "清除灰尘、浮尘、颗粒与白点黑点"],
    ["fingerprint", "指纹 / 油印 / 水渍", "清除指纹、油印、手痕与水渍"],
    ["scratch", "划痕 / 刮痕 / 擦痕", "淡化浅表划痕与擦痕，深痕按需去除"],
    ["burr", "毛刺 / 毛边 / 溢胶", "去除毛刺、毛边、溢胶与胶水印"],
    ["moldline", "脱模线 / 合模缝", "修平塑胶件脱模线与合模缝"],
    ["lint", "线头 / 飞丝 / 绒毛", "清理布料线头、飞丝与绒毛"],
    ["stain", "污渍 / 色斑 / 氧化斑", "清除污渍、色斑与氧化斑点"],
    ["sticker", "水印 / 残胶 / 贴纸印", "去除水印、标签残胶与贴纸印"],
    ["debris", "碎屑 / 粉尘 / 杂质", "清理碎屑、粉尘与多余杂质"]
  ]],
  ["形体与透视", [
    ["distortion", "拍摄畸变", "校正广角鼓包、桶形与枕形畸变"],
    ["perspective", "透视修正", "修正透视，横平竖直，方形产品不歪斜"],
    ["symmetry", "对称校正", "校正左右不对称的部件与轮廓"],
    ["contour", "轮廓规整", "修顺边缘凹凸与歪斜轮廓"],
    ["tilt", "矫正倾斜", "摆正产品，拉平水平面"],
    ["proportion", "比例保真", "保持实物比例，避免修过度导致尺寸失真"],
    ["curve", "曲面规整", "规整弧形外壳与圆角，曲面流畅无坑洼"],
    ["gap", "缝隙统一", "统一卡扣缝与面板缝隙宽窄"]
  ]],
  ["光影明暗", [
    ["highlight", "高光整理", "去除杂光、乱反光与突兀光斑，提亮主高光、收碎高光"],
    ["shadow", "阴影修整", "修净脏阴影、死黑与斑驳阴影，投影柔和深浅一致"],
    ["transition", "明暗过渡", "均匀明暗过渡，消除一块亮一块暗"],
    ["reflection", "杂乱环境反光", "清理金属、玻璃、镜面的杂乱环境反光，保留必要反光"],
    ["transmission", "透光调整", "半透明材质透光均匀，无局部发灰"],
    ["volume", "体积塑造", "加深减淡塑造体积，摆脱扁平感"]
  ]],
  ["材质专项", [
    ["metal", "金属", "金属拉丝与磨砂均匀、抛光镜面干净，去除锈点"],
    ["glass", "玻璃 / 透明件", "玻璃通透无雾感，处理折射与浑浊"],
    ["plastic", "塑胶", "塑胶哑光均匀，消除油印、模痕与色差斑块"],
    ["leather", "皮革", "保留皮纹、统一纹理，按需抚平褶皱并去脏点"],
    ["fabric", "布料", "布料纹理自然、理顺褶皱，去除杂乱线头与光斑"],
    ["wood", "木纹", "木纹连续自然、修补坑洞，不磨平木纹"],
    ["ceramic", "陶瓷", "釉面均匀、釉色干净，去除黑点"],
    ["gem", "宝石 / 珍珠", "提升通透与光泽，去除杂斑"]
  ]],
  ["色彩与色差", [
    ["whiteBalance", "白平衡", "校正白平衡，修正偏冷、偏黄、偏红"],
    ["colorPatch", "色块不均", "消除色块不均与斑驳色差"],
    ["saturation", "色偏 / 饱和度", "贴近实物颜色，不过度增艳"],
    ["skuColor", "同 SKU 多色统一", "同一套产品多色统一色调"],
    ["chroma", "黄边 / 蓝边 / 色散", "修正镜头色散、黄边与蓝边"]
  ]],
  ["瑕疵与缺陷", [
    ["dent", "凹坑 / 鼓包 / 压痕", "修平凹坑、鼓包、压痕与磕碰坑"],
    ["pinhole", "沙眼 / 气孔", "填补沙眼与气孔"],
    ["crack", "裂纹保留", "保留裂纹，不做无依据修复，避免货不对板"],
    ["peeling", "掉漆 / 脱层", "修补掉漆与脱层"],
    ["printFlaw", "印刷瑕疵", "修正字体毛边、油墨斑点与图案错位"],
    ["fidelity", "天然纹理保真", "保留实木结、真皮纹、石纹与手工肌理，只修脏污破损，不改动产品结构"]
  ]],
  ["边缘与抠图", [
    ["edgeFringe", "白边 / 灰边 / 黑边", "去除抠图白边、灰边、黑边与半透明杂边"],
    ["edgeJaggy", "锯齿边缘", "修顺锯齿与毛躁的抠图轮廓"],
    ["edgeSpill", "边缘溢色", "消除边缘溢色、串色与环境色吸附"],
    ["edgeHair", "发丝 / 绒毛边缘", "发丝与绒毛边缘过渡自然"]
  ]],
  ["倒影与投影", [
    ["reflectionClean", "倒影杂物", "清理倒影里的杂物、灰尘与杂点"],
    ["shadowShape", "投影形状", "投影形状贴合产品轮廓，深浅一致"],
    ["reflectionUniform", "白底倒影统一", "白底图倒影统一透明度与柔和度"]
  ]],
  ["文字与印刷信息", [
    ["textBlur", "印刷文字模糊", "修清晰印刷文字，消除发虚与重影"],
    ["logo", "logo 变形 / 色值", "校正 logo 变形与色值不准"],
    ["keyLegend", "按键字符 / 刻度", "修清晰按键字符与刻度"],
    ["barcode", "条码清晰", "保持包装条码清晰可扫码"]
  ]],
  ["清晰度与收尾", [
    ["denoise", "降噪", "降暗部噪点与彩色杂色颗粒"],
    ["moire", "摩尔纹", "去除布料、网格与屏幕摩尔纹"],
    ["sharpen", "适度锐化", "适度锐化轮廓、纹理与 logo，不锐出白边"],
    ["sensorDust", "镜头脏斑", "消除原图固定位置的圆形灰斑"]
  ]],
  ["平台合规与画面干净", [
    ["backgroundClean", "背景杂物", "去掉背景多余杂物与拍摄参照物"],
    ["photographer", "反光里的摄影师", "去掉反光中的摄影师与相机影子"],
    ["whiteBg", "白底纯净", "白底图底色纯净统一，不用灰底或渐变底"]
  ]]
];

function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function retouchOptionById(id) {
  for (var g = 0; g < RETOUCH_OPTION_GROUPS.length; g++) {
    var items = RETOUCH_OPTION_GROUPS[g][1];
    for (var i = 0; i < items.length; i++) if (items[i][0] === id) return items[i];
  }
  return null;
}

function retouchSelected() {
  var map = {};
  try {
    var saved = JSON.parse(window.localStorage.getItem(RETOUCH_STORE_KEY) || "[]");
    if (saved && saved.length) {
      for (var i = 0; i < saved.length; i++) {
        if (retouchOptionById(saved[i])) map[saved[i]] = true;
      }
    }
  } catch (e) {}
  return map;
}

function saveRetouchSelected(map) {
  var ids = [];
  for (var id in map) {
    if (Object.prototype.hasOwnProperty.call(map, id) && map[id] && retouchOptionById(id)) ids.push(id);
  }
  try { window.localStorage.setItem(RETOUCH_STORE_KEY, JSON.stringify(ids)); } catch (e) {}
}

function retouchOptionCount() {
  var selected = retouchSelected(), count = 0;
  for (var key in selected) if (Object.prototype.hasOwnProperty.call(selected, key)) count++;
  return count;
}

// 顺序按分组固定，保证同一组勾选每次生成时拼接结果一致。
function retouchOptionInstruction() {
  var selected = retouchSelected(), parts = [];
  for (var g = 0; g < RETOUCH_OPTION_GROUPS.length; g++) {
    var items = RETOUCH_OPTION_GROUPS[g][1];
    for (var i = 0; i < items.length; i++) if (selected[items[i][0]]) parts.push(items[i][2]);
  }
  return parts.length ? "【精修要求】" + parts.join("；") + "。" : "";
}

function refreshRetouchOptions() {
  var countNode = $("retouchOptionCount");
  if (countNode) countNode.textContent = "已选 " + retouchOptionCount() + " 项";
  var preview = $("retouchOptionPreview");
  if (preview) {
    var text = retouchOptionInstruction();
    preview.textContent = text || "未选择任何要求。开启开关后，对应需求会追加到本次精修提示词。";
  }
}

function renderRetouchOptions() {
  var host = $("retouchOptionGroups");
  if (!host) return;
  var selected = retouchSelected(), html = "";
  for (var g = 0; g < RETOUCH_OPTION_GROUPS.length; g++) {
    var name = RETOUCH_OPTION_GROUPS[g][0];
    var items = RETOUCH_OPTION_GROUPS[g][1];
    html += '<div class="retouch-opt-group"><div class="retouch-opt-title">' + escapeHtml(name) +
      '<span>' + items.length + ' 项</span></div><div class="retouch-opt-grid">';
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var search = (name + " " + item[1] + " " + item[2]).toLowerCase();
      html += '<label class="retouch-opt" data-search="' + escapeHtml(search) + '">' +
        '<input type="checkbox" data-opt="' + item[0] + '"' + (selected[item[0]] ? " checked" : "") + '>' +
        '<span>' + escapeHtml(item[1]) + '</span></label>';
    }
    html += "</div></div>";
  }
  host.innerHTML = html;
  var boxes = host.querySelectorAll("input[data-opt]");
  for (var b = 0; b < boxes.length; b++) {
    boxes[b].addEventListener("change", function () {
      var all = $("retouchOptionGroups").querySelectorAll("input[data-opt]");
      var map = {};
      for (var j = 0; j < all.length; j++) if (all[j].checked) map[all[j].getAttribute("data-opt")] = true;
      saveRetouchSelected(map);
      refreshRetouchOptions();
    });
  }
  refreshRetouchOptions();
}

function filterRetouchOptions(keyword) {
  var kw = String(keyword || "").replace(/^\s+|\s+$/g, "").toLowerCase();
  var labels = document.querySelectorAll(".retouch-opt");
  for (var i = 0; i < labels.length; i++) {
    labels[i].hidden = !!(kw && String(labels[i].getAttribute("data-search") || "").indexOf(kw) < 0);
  }
  var groups = document.querySelectorAll(".retouch-opt-group");
  for (var g = 0; g < groups.length; g++) {
    var items = groups[g].querySelectorAll(".retouch-opt"), visible = 0;
    for (var j = 0; j < items.length; j++) if (!items[j].hidden) visible++;
    groups[g].hidden = visible === 0;
  }
}

function setRetouchCommon() {
  var map = {};
  for (var i = 0; i < RETOUCH_COMMON_IDS.length; i++) map[RETOUCH_COMMON_IDS[i]] = true;
  saveRetouchSelected(map);
  renderRetouchOptions();
  var search = $("retouchOptionSearch");
  if (search && search.value) filterRetouchOptions(search.value);
}

function clearRetouchOptions() {
  saveRetouchSelected({});
  renderRetouchOptions();
  var search = $("retouchOptionSearch");
  if (search && search.value) filterRetouchOptions(search.value);
}

function initRetouchOptions() {
  renderRetouchOptions();
  var panel = $("retouchOptions");
  if (panel) {
    try { panel.open = window.localStorage.getItem(RETOUCH_OPEN_KEY) === "1"; } catch (e) {}
    panel.addEventListener("toggle", function () {
      try { window.localStorage.setItem(RETOUCH_OPEN_KEY, panel.open ? "1" : "0"); } catch (e2) {}
    });
  }
  bind("retouchOptionSearch", "input", function () { filterRetouchOptions($("retouchOptionSearch").value); });
  bind("btnRetouchCommon", "click", setRetouchCommon);
  bind("btnRetouchClear", "click", clearRetouchOptions);
}

function runProductEdit(kind) {
  if (jobTimer) { log("已有任务在进行中，先停止或等待完成", "busy"); return; }
  if (!configKey()) {
    log("正在连接本机服务…", "busy");
    loadPanelConfig(function (error) { if (error) log(error.message, "err"); else runProductEdit(kind); });
    return;
  }
  try { validateConfig(); } catch (configError) { log(configError.message, "err"); return; }

  var inputId = kind === "retouch" ? "retouchImage" : "backgroundImage";
  var promptId = kind === "retouch" ? "retouchPrompt" : "backgroundPrompt";
  var file = $(inputId).files && $(inputId).files[0];
  var prompt = $(promptId).value.replace(/^\s+|\s+$/g, "");
  // 精修选项只对「产品精修」生效；生成背景仍只用文本框内容。
  var optionText = kind === "retouch" ? retouchOptionInstruction() : "";
  if (!prompt && !optionText) {
    log(kind === "retouch" ? "请填写精修要求，或展开「精修选项」勾选需求" : "请填写背景描述", "err");
    return;
  }
  var fullPrompt = prompt ? (optionText ? prompt + "。" + optionText : prompt) : optionText;
  if (fullPrompt.length > 2000) {
    log("精修要求（含已勾选选项）超过 2000 字，请精简手写要求或减少勾选项", "err");
    return;
  }

  var mode = $("placeMode").value;
  if (prepInFlight) { log("正在检查 Photoshop 文档，请稍候…", "busy"); return; }
  prepInFlight = true;
  prepareTarget(mode, function (docError, snapshot) {
    prepInFlight = false;
    if (docError) { log("停止 · " + docError.message, "err"); return; }
    if (mode === "selection" && !(snapshot && snapshot.hasSelection)) {
      log("停止 · 置入方式为「贴合选区」但当前没有选区，请先框选区域", "err");
      return;
    }
    resolveProductImage(kind, file, function (refError, reference) {
      if (refError) { log("停止 · " + refError.message, "err"); return; }
      var image = reference.base64;
      var targetSize = editTargetSize(reference.width, reference.height);
      log("原图 " + reference.width + "×" + reference.height + " px · 比例 " +
        ratioLabel(reference.width, reference.height) + (targetSize ? " · 目标 " + targetSize : ""), "");
      var optionCount = optionText ? retouchOptionCount() : 0;
      startJob((kind === "retouch" ? "产品精修 · 图生图" : "生成背景 · 图生图") +
        (optionCount ? " · 已选 " + optionCount + " 项" : ""));
      setBusy(true);
      setStep("正在准备原图参考", null);
      var seq = currentJobSeq();
      var cleanPrompt = fullPrompt.replace(/[。；\s]+$/, "");
      var instruction = kind === "retouch"
        ? "以输入产品图为唯一主体依据进行精修：" + cleanPrompt + "。严格保持产品外形结构、部件数量、颜色、比例、品牌标识、文字与相机视角不变，只改善描述要求的细节；不得替换或重新设计产品。"
        : "以输入白底产品图为依据生成背景：" + prompt + "。产品主体必须与输入图一致，保持外形结构、部件数量、颜色、比例、品牌标识、文字与视角；只替换白色背景，生成自然接触阴影与匹配光线，不得裁切、遮挡、重绘或变形产品。";
      writeBase64Temp("upload", image, function (tempError, imageName) {
        if (isJobStale(seq)) return;
        if (tempError) { failJob(tempError.message); return; }
        requestImageEdit(instruction, imageName, targetSize, function (editError, images) {
          if (isJobStale(seq)) return;
          if (stopRequested) { failJob("已停止，未置入新的产品图层"); return; }
          if (editError) { failJob(editError.message); return; }
          try { assertFreshResults(images, [image]); }
          catch (checkError) { failJob(checkError.message); return; }
          var editMismatch = servedProviderMismatch();
          if (editMismatch) { failJob(editMismatch); return; }
          placeImage(images[0], kind === "retouch" ? "YOBIS · 产品精修" : "YOBIS · 产品背景", mode, snapshot, function (placeError) {
            if (isJobStale(seq)) return;
            if (placeError) { failJob(placeError.message); return; }
            $("preview").src = "data:image/png;base64," + normalizeBase64(images[0]);
            $("shot").hidden = false;
            finishJob((kind === "retouch" ? "精修完成" : "背景生成完成") + " · " +
              (modeNeedsDocument(mode) ? "原图保留，新图层已添加" : placementText(mode, 1)));
          });
        });
      });
    });
  });
}

function isNativeLayerProvider() {
  return selectedProvider() === "ark";
}

// Gemini 网页版走 Nano Banana 3 的图层分解：一次请求返回整画布对齐的多层，
// 第 0 层是补全遮挡后的背景板，其余前景层带透明通道。
// 分层 SVG（文字可编辑）与 4K/8K 只有 API / Google Flow 才有，网页版拿不到。
function isWebLayerProvider() {
  return selectedProvider() === "gemini_web";
}

function updateLayerModeHint() {
  var hint = $("layerModeHint");
  if (!hint) return;
  if (isApiLayerProvider()) {
    hint.textContent = "当前为 Gemini API：使用 Nano Banana 3 图层分解（background=AUTO + image/png + high 思考档 + 2K），一次请求返回 3–6 个整画布对齐图层，第 0 层为补全后的不透明背景板。分层 SVG 也会返回，但当前只置入 PNG 图层。";
  } else if (isWebLayerProvider()) {
    hint.textContent = "当前为 Gemini 网页版：使用 Nano Banana 3 原生图层拆分，一次请求返回整画布对齐的多层（第 0 层为补全后的背景板，其余为带透明的前景层），下方逐层描述不参与。实验性功能：需在调试浏览器里打开 Gemini 的 Images 页面；分层 SVG 与 4K/8K 仅 API 可用。";
  } else if (isNativeLayerProvider()) {
    hint.textContent = "当前为豆包 / 即梦通道：使用原生图层拆分，自动得到「底层 + 命名元素层」并按画布坐标对齐，下方逐层描述不参与。";
  } else {
    hint.textContent = "当前为 ChatGPT 通道：按下方描述逐层重绘并置入。切到豆包 / 即梦或 Gemini 网页版可使用原生图层拆分。";
  }
}

// Nano Banana 3 的图层分解靠提示词驱动，没有独立 task 参数（官方文档）。
// 要求：第 0 层是不透明、补全遮挡后的背景板；其余为可移动前景层与文字层；
// 所有图层保持与原图相同的画布尺寸与位置对齐。
function webLayerPrompt() {
  return "请将这张图片拆分为独立的图层：第 0 层是补全被遮挡区域后的完整背景板（不透明），" +
    "其余每个可移动的前景主体各占一层，文字单独成层。所有图层必须保持与原图完全相同的画布尺寸与位置对齐，" +
    "不要裁切、不要缩放、不要改变构图。投影阴影归入对应的前景层。只输出图层，不要输出合并后的成品图。";
}

// 网页版原生分层：导出 PS 合并画面 → CDP 上传并请求拆分 → 抓回多层 PNG → 复用 placeNativeLayers。
// 抓图必须用 PNG（JPEG 会丢 alpha）；图层尺寸取页面返回的真实尺寸，再由 placeNativeLayers 换算到文档。
function runWebNativeLayers() {
  if (prepInFlight) { log("正在检查 Photoshop 文档，请稍候…", "busy"); return; }
  prepInFlight = true;
  captureTargetDoc(function (docError, snapshot) {
    prepInFlight = false;
    if (docError) { log("停止 · " + docError.message, "err"); return; }
    startJob("AI 分层 · Gemini 原生图层拆分");
    setBusy(true);
    setStep("读取当前文档合并画面（源图层不修改）", null);
    var seq = currentJobSeq();
    jsxCall("YOBIS_exportMergedReference(" + JSON.stringify(snapshot.docId || "") + ")", function (exportError, exported) {
      if (isJobStale(seq)) return;
      if (exportError) { failJob(exportError.message); return; }
      readLocalFileBase64(exported.path, function (readError, base64) {
        if (isJobStale(seq)) return;
        deleteLocalFile(exported.path);
        if (readError) { failJob("读取 Photoshop 原图失败：" + readError.message); return; }
        setStep("上传原图并请求 Nano Banana 3 拆分图层（可能 1–5 分钟）", 0.2);
        writeBase64Temp("reference", base64, function (tempError, imageName) {
          if (isJobStale(seq)) return;
          if (tempError) { failJob(tempError.message); return; }
          runWebChannelMulti("gemini_web", [imageName], webLayerPrompt(), 6, function (layerError, images, sizes) {
            if (isJobStale(seq)) return;
            if (stopRequested) { failJob("已停止，未置入任何图层"); return; }
            if (layerError) { failJob(layerError.message); return; }
            if (!images || !images.length) { failJob("没有拿到任何图层"); return; }
            setStep("收到 " + images.length + " 层，开始置入", 0.5);
            var first = sizes && sizes[0] ? sizes[0] : null;
            var cw = (first && first.w) || snapshot.width;
            var ch = (first && first.h) || snapshot.height;
            var layers = [];
            for (var i = 0; i < images.length; i++) {
              layers.push({
                name: i === 0 ? "背景板（补全）" : "图层 " + i,
                z_index: i,
                canvas_width: cw,
                canvas_height: ch,
                x: 0,
                y: 0,
                width: cw,
                height: ch,
                b64_json: images[i],
                opaque: i === 0
              });
            }
            placeNativeLayers(layers, snapshot, seq);
          }, { asPng: true, wantAll: true });
        });
      });
    });
  });
}

// 原生拆分：一次调用拿到「底层 + 命名图层 + 画布坐标」，无需逐层重绘。
function runNativeLayers() {
  if (prepInFlight) { log("正在检查 Photoshop 文档，请稍候…", "busy"); return; }
  prepInFlight = true;
  captureTargetDoc(function (docError, snapshot) {
    prepInFlight = false;
    if (docError) { log("停止 · " + docError.message, "err"); return; }
    startJob("AI 分层 · 原生图层拆分");
    setBusy(true);
    setStep("读取当前文档合并画面（源图层不修改）", null);
    var seq = currentJobSeq();
    jsxCall("YOBIS_exportMergedReference(" + JSON.stringify(snapshot.docId || "") + ")", function (exportError, exported) {
      if (isJobStale(seq)) return;
      if (exportError) { failJob(exportError.message); return; }
      readLocalFileBase64(exported.path, function (readError, base64) {
        if (isJobStale(seq)) return;
        deleteLocalFile(exported.path);
        if (readError) { failJob("读取 Photoshop 原图失败：" + readError.message); return; }
        setStep("上传原图并拆分图层（通常 40–90 秒）", 0.2);
        writeBase64Temp("reference", base64, function (tempError, imageName) {
          if (isJobStale(seq)) return;
          if (tempError) { failJob(tempError.message); return; }
          requestLayers(imageName, "2K", function (layerError, layers) {
            if (isJobStale(seq)) return;
            if (stopRequested) { failJob("已停止，未置入任何图层"); return; }
            if (layerError) { failJob(layerError.message); return; }
            setStep("收到 " + layers.length + " 层，开始置入", 0.5);
            placeNativeLayers(layers, snapshot, seq);
          });
        });
      });
    });
  });
}

// Gemini API 版分层：走 Nano Banana 3 的图层分解，一次请求返回 3–6 个整画布 PNG。
// 官方要点：background 必须是 AUTO（设 TRANSPARENT 会让第 0 层背景板也透明）、
// mimeType 必须 image/png（保 alpha）、思考档 high、尺寸 2K。
function isApiLayerProvider() {
  return selectedProvider() === "gemini_api";
}

function runApiNativeLayers() {
  if (prepInFlight) { log("正在检查 Photoshop 文档，请稍候…", "busy"); return; }
  prepInFlight = true;
  captureTargetDoc(function (docError, snapshot) {
    prepInFlight = false;
    if (docError) { log("停止 · " + docError.message, "err"); return; }
    startJob("AI 分层 · Gemini API 图层拆分");
    setBusy(true);
    setStep("读取当前文档合并画面（源图层不修改）", null);
    var seq = currentJobSeq();
    jsxCall("YOBIS_exportMergedReference(" + JSON.stringify(snapshot.docId || "") + ")", function (exportError, exported) {
      if (isJobStale(seq)) return;
      if (exportError) { failJob(exportError.message); return; }
      readLocalFileBase64(exported.path, function (readError, base64) {
        if (isJobStale(seq)) return;
        deleteLocalFile(exported.path);
        if (readError) { failJob("读取 Photoshop 原图失败：" + readError.message); return; }
        setStep("请求 Nano Banana 3 拆分图层（可能 1–5 分钟）", 0.2);
        geminiApiGenerate({
          prompt: webLayerPrompt(),
          images: [{ mimeType: "image/png", data: base64 }],
          background: "AUTO",
          mimeType: "image/png",
          imageSize: "2K",
          thinking: "high"
        }, function (layerError, parsed) {
          if (isJobStale(seq)) return;
          if (stopRequested) { failJob("已停止，未置入任何图层"); return; }
          if (layerError) { failJob(layerError.message); return; }
          if (!parsed.images.length) { failJob("没有拿到任何图层"); return; }
          setStep("收到 " + parsed.images.length + " 层，开始置入", 0.5);
          var size = pngSizeFromBase64(parsed.images[0]);
          var cw = (size && size.w) || snapshot.width;
          var ch = (size && size.h) || snapshot.height;
          var layers = [];
          for (var i = 0; i < parsed.images.length; i++) {
            layers.push({
              name: i === 0 ? "背景板（补全）" : "图层 " + i,
              z_index: i,
              canvas_width: cw,
              canvas_height: ch,
              x: 0,
              y: 0,
              width: cw,
              height: ch,
              b64_json: parsed.images[i],
              opaque: i === 0
            });
          }
          if (parsed.svgs.length) {
            log("另外收到 " + parsed.svgs.length + " 个分层 SVG（文字可编辑），当前只置入 PNG 图层", "ok");
          }
          placeNativeLayers(layers, snapshot, seq);
        });
      });
    });
  });
}

// 把方舟画布坐标换算到当前 PS 文档坐标：文档尺寸常与返回画布不同。
function computeLayerBox(item, canvasWidth, canvasHeight, snapshot) {
  var cw = Number(item && item.canvas_width) || Number(canvasWidth) || 0;
  var ch = Number(item && item.canvas_height) || Number(canvasHeight) || 0;
  var docW = snapshot && snapshot.width ? Number(snapshot.width) : 0;
  var docH = snapshot && snapshot.height ? Number(snapshot.height) : 0;
  var scaleX = cw > 0 && docW > 0 ? docW / cw : 1;
  var scaleY = ch > 0 && docH > 0 ? docH / ch : 1;
  return {
    x: Math.round(Number(item && item.x ? item.x : 0) * scaleX),
    y: Math.round(Number(item && item.y ? item.y : 0) * scaleY),
    width: Math.max(1, Math.round(Number(item && item.width ? item.width : 1) * scaleX)),
    height: Math.max(1, Math.round(Number(item && item.height ? item.height : 1) * scaleY)),
    scaleX: scaleX,
    scaleY: scaleY
  };
}

function placeNativeLayers(layers, snapshot, seq) {
  var ordered = layers.slice(0).sort(function (a, b) {
    return Number(a.z_index) - Number(b.z_index);
  });
  // 方舟的坐标基于它自己生成的画布；PS 文档尺寸可能不同，必须等比换算。
  var canvasWidth = Number((ordered[0] || {}).canvas_width) || 0;
  var canvasHeight = Number((ordered[0] || {}).canvas_height) || 0;
  var scaleX = canvasWidth > 0 && snapshot.width > 0 ? snapshot.width / canvasWidth : 1;
  var scaleY = canvasHeight > 0 && snapshot.height > 0 ? snapshot.height / canvasHeight : 1;
  var index = 0;
  var placed = 0;
  var names = [];

  function next() {
    if (isJobStale(seq)) return;
    if (stopRequested) { failJob("已停止，已置入 " + placed + " 层" + (placed ? "（可在 PS 中撤销）" : "")); return; }
    if (index >= ordered.length) {
      var summary = names.slice(0, 3).join(" / ") + (names.length > 3 ? " 等" : "");
      var scaled = Math.abs(scaleX - 1) > 0.001 || Math.abs(scaleY - 1) > 0.001;
      finishJob("完成 · 原生图层 " + placed + " 层（" + summary + "）" +
        (scaled ? "，已按画布 " + Math.round(scaleX * 100) + "% 缩放对齐" : ""));
      return;
    }
    var item = ordered[index];
    var name = String(item.name || ("图层 " + (index + 1))).slice(0, 60);
    setStep("置入第 " + (index + 1) + "/" + ordered.length + " 层 · " + name, 0.5 + 0.5 * (index / ordered.length));

    var onPlaced = function (err) {
      if (isJobStale(seq)) return;
      if (err) {
        failJob(err.message + (placed ? "；已完成 " + placed + " 层，可撤销" : ""));
        return;
      }
      placed++;
      names.push(name);
      $("preview").src = dataUriFor(item.b64_json);
      $("shot").hidden = false;
      index++;
      next();
    };

    if (item.opaque) {
      // 底层铺满整张画布，不需要坐标换算。
      placeImage(item.b64_json, name, "canvas", snapshot, onPlaced);
    } else {
      placeLayerAt(item.b64_json, name, computeLayerBox(item, canvasWidth, canvasHeight, snapshot), snapshot, onPlaced);
    }
  }
  next();
}

// 分层用的参考图：手动抓取后就不用每次重新导出，也能先确认抓到的是不是对的画面。
var layerReference = null; // { base64, width, height, docId, at }

function captureLayerReference(done) {
  var state = $("layerRefState");
  if (state) { state.textContent = "正在抓取当前画面…"; state.className = "test-result"; }
  jsxCall("YOBIS_exportMergedReference()", function (error, exported) {
    if (error) {
      if (state) { state.textContent = "\u2715 " + error.message; state.className = "test-result err"; }
      if (done) done(error);
      return;
    }
    readLocalFileBase64(exported.path, function (readError, base64) {
      deleteLocalFile(exported.path);
      if (readError) {
        if (state) { state.textContent = "\u2715 " + readError.message; state.className = "test-result err"; }
        if (done) done(readError);
        return;
      }
      var width = Number(exported.width) || 0;
      var height = Number(exported.height) || 0;
      if (!(width > 0 && height > 0)) {
        var sizeError = new Error("未能读取原图尺寸");
        if (state) { state.textContent = "\u2715 " + sizeError.message; state.className = "test-result err"; }
        if (done) done(sizeError);
        return;
      }
      layerReference = {
        base64: base64,
        width: width,
        height: height,
        docId: String(exported.docId || ""),
        at: new Date().getTime()
      };
      if (state) { state.textContent = "\u2713 已取图 " + width + "×" + height + " px"; state.className = "test-result ok"; }
      var preview = $("layerRefPreview");
      if (preview) {
        preview.src = "data:image/png;base64," + normalizeBase64(base64);
        preview.hidden = false;
      }
      log("参考图已抓取 · " + width + "×" + height + " px", "ok");
      if (done) done(null);
    });
  });
}

function clearLayerReference() {
  layerReference = null;
  var preview = $("layerRefPreview");
  if (preview) { preview.hidden = true; preview.removeAttribute("src"); }
  var state = $("layerRefState");
  if (state) { state.textContent = "未取图"; state.className = "test-result"; }
}

function runLayers() {
  var layerPlaceMode = $("placeMode") ? $("placeMode").value : "canvas";
  if (!modeNeedsDocument(layerPlaceMode)) {
    log("停止 · 分层需要与原图对齐，请把置入方式改为「铺满当前画布」", "err");
    return;
  }
  if (jobTimer) { log("已有任务在进行中，先停止或等待完成", "busy"); return; }
  // 网页版分层走 CDP 直连，不依赖本机服务：必须放在 configKey 检查之前，
  // 否则服务没启动时会被「正在连接本机服务」卡住。
  if (isWebLayerProvider()) { runWebNativeLayers(); return; }
  if (isApiLayerProvider()) { runApiNativeLayers(); return; }
  if (!configKey()) {
    log("正在连接本机服务…", "busy");
    loadPanelConfig(function (configError) {
      if (configError) { log(configError.message, "err"); return; }
      runLayers();
    });
    return;
  }
  if (isNativeLayerProvider()) { runNativeLayers(); return; }
  var descriptions;
  var referenceImage = "";
  var referenceWidth = 0;
  var referenceHeight = 0;
  try {
    validateConfig();
    descriptions = layerDescriptions();
    for (var descriptionIndex = 0; descriptionIndex < descriptions.length; descriptionIndex++) {
      if (descriptions[descriptionIndex].length > 2000) throw new Error("每层描述不能超过 2000 个字符");
    }
  } catch (error) {
    log("停止 · " + error.message, "err");
    return;
  }

  if (prepInFlight) { log("正在检查 Photoshop 文档，请稍候…", "busy"); return; }
  prepInFlight = true;
  captureTargetDoc(function (docError, snapshot) {
    prepInFlight = false;
    if (docError) { log("停止 · " + docError.message, "err"); return; }
    startLayersJob(descriptions, snapshot);
  });

  function startLayersJob(list, snapshot) {
    var total = list.length;
    var index = 0;
    var placed = 0;
    var mode = "canvas";
    var seq;
    startJob("AI 分层 · 共 " + total + " 层");
    setBusy(true);
    seq = currentJobSeq();

    // 已经手动取过图就直接用它，省一次导出，也保证“看到的就是要上传的”。
    if (layerReference && layerReference.base64 && layerReference.width > 0) {
      if (layerReference.docId && snapshot.docId && layerReference.docId !== String(snapshot.docId)) {
        layerReference = null; // 换过文档，重新抓
      } else {
        referenceImage = layerReference.base64;
        referenceWidth = layerReference.width;
        referenceHeight = layerReference.height;
        setStep("使用已抓取的参考图 · " + referenceWidth + "×" + referenceHeight + " px", 0.05);
        step();
        return;
      }
    }

    setStep("读取当前文档合并画面（源图层不修改）", null);
    jsxCall("YOBIS_exportMergedReference(" + JSON.stringify(snapshot.docId || "") + ")", function (exportError, exported) {
      if (isJobStale(seq)) return;
      if (exportError) { failJob(exportError.message); return; }
      if (exported.docId && snapshot.docId && String(exported.docId) !== String(snapshot.docId)) {
        failJob("目标文档已切换，已停止分层以免写入错误的文档");
        return;
      }
      readLocalFileBase64(exported.path, function (readError, base64) {
        if (isJobStale(seq)) return;
        deleteLocalFile(exported.path);
        if (readError) { failJob("读取 Photoshop 原图失败：" + readError.message); return; }
        referenceImage = base64;
        referenceWidth = exported.width;
        referenceHeight = exported.height;
        if (!(referenceWidth > 0 && referenceHeight > 0)) { failJob("未能读取原图尺寸"); return; }
        setStep("原图坐标已锁定 · " + referenceWidth + "×" + referenceHeight + " px", 0.05);
        step();
      });
    });

    function step() {
      if (isJobStale(seq)) return;
      if (stopRequested) {
        failJob("已停止，已完成 " + placed + "/" + total + " 层");
        return;
      }
      if (index >= total) {
        finishJob("完成 · 已置入 " + placed + " 个 AI 图层");
        return;
      }
      setStep("第 " + (index + 1) + "/" + total + " 层 · 请求生成中", index / total);
      var text = "请根据附带的原始产品画面进行 AI 分层，只生成以下指定内容：" + list[index] +
        "。必须保留原图完整画布 " + referenceWidth + "x" + referenceHeight + " 像素，保持所有保留元素原始像素坐标、大小、方向及透明边距。不裁切、不居中、不放大主体、不改变构图。只分离指定元素，其余区域透明；背景层补全遮挡区域。禁止重设计产品、重排文字或改变相机视角。";
      writeBase64Temp("reference", referenceImage, function (tempError, imageName) {
        if (isJobStale(seq)) return;
        if (tempError) { failJob(tempError.message); return; }
        requestImageEdit(text, imageName, "", function (err, images) {
          if (isJobStale(seq)) return;
          if (stopRequested) {
            failJob("已停止，已完成 " + placed + "/" + total + " 层");
            return;
          }
          if (err) { failJob(err.message); return; }
          try {
            assertFreshResults(images, []);
          } catch (checkError) {
            failJob(checkError.message);
            return;
          }
          setStep("第 " + (index + 1) + "/" + total + " 层 · 置入图层", (index + 0.5) / total);
          var name = "AI " + ("0" + (index + 1)).slice(-2) + " · " + list[index].slice(0, 40);
          placeImage(images[0], name, mode, snapshot, function (placeErr) {
            if (isJobStale(seq)) return;
            if (placeErr) {
              failJob(placeErr.message + (placed ? "；已完成 " + placed + " 层" : ""));
              return;
            }
            placed++;
            $("preview").src = "data:image/png;base64," + normalizeBase64(images[0]);
            $("shot").hidden = false;
            index++;
            step();
          });
        });
      });
    }
  }
}

function runCleanup() {
  setBusy(true);
  try {
    validateConfig();
    log("正在清理本会话记录…", "busy");
    xhrJson("GET", serviceUrl("/session/cleanup", true), {}, null, function (err, data) {
      if (err) { log("清理停止 · " + err.message, "err"); setBusy(false); return; }
      var removed = Number(data.removed) || 0;
      var failed = Number(data.failed) || 0;
      lastCleanup = { automatic: { removed: removed }, pending_manual: failed };
      updateCleanupState();
      log("清理完成 · 移出历史 " + removed + " 条" + (failed ? "，失败 " + failed + " 条" : "") +
        "；资源库/回收站服务未提供接口，未执行", failed ? "err" : "ok");
      setBusy(false);
    });
  } catch (error) {
    log("停止 · " + error.message, "err");
    setBusy(false);
  }
}

function formatBytes(bytes) {
  var size = Number(bytes) || 0;
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return Math.round(size / 1024) + " KB";
  return (size / 1024 / 1024).toFixed(2) + " MB";
}

// 让用户一眼看到自己选中的是哪个文件，避免选错图却直接花额度生成。
function bindFileHint(inputId, hintId, emptyText) {
  var input = $(inputId);
  var hint = $(hintId);
  if (!input || !hint) return;
  function update() {
    var file = input.files && input.files[0];
    if (!file) { hint.textContent = emptyText; hint.className = "hint file-hint"; return; }
    hint.textContent = "已选：" + file.name + " · " + formatBytes(file.size);
    hint.className = "hint file-hint selected";
  }
  input.addEventListener("change", update);
  update();
}

function isPanelTextField(element) {
  if (!element) return false;
  var tag = String(element.tagName || "").toLowerCase();
  return tag === "textarea" || (tag === "input" && /^(text|number|password|search|url|email|tel)$/.test(element.type || "text"));
}

function registerPanelTypingKeys() {
  var bridge = window.__adobe_cep__;
  if (!bridge || typeof bridge.registerKeyEventsInterest !== "function") return;
  var keys = [];
  var codes = [8, 9, 13, 27, 229];
  for (var code = 32; code <= 126; code++) codes.push(code);
  for (var punctuation = 186; punctuation <= 222; punctuation++) codes.push(punctuation);
  for (var i = 0; i < codes.length; i++) {
    // Explicit modifier states; never swallow native IME/default text behavior.
    for (var variant = 0; variant < 4; variant++) {
      keys.push({ keyCode: codes[i], shiftKey: !!(variant & 1), ctrlKey: !!(variant & 2), altKey: false, metaKey: false });
    }
  }
  function update() {
    try { bridge.registerKeyEventsInterest(isPanelTextField(document.activeElement) ? JSON.stringify(keys) : ""); } catch (error) {}
  }
  document.addEventListener("focusin", update);
  document.addEventListener("focusout", function () { window.setTimeout(update, 0); });
  window.addEventListener("blur", function () {
    try { bridge.registerKeyEventsInterest(""); } catch (error) {}
  });
  window.addEventListener("focus", update);
  // Delegation covers dynamically created layer-description inputs too.
  document.addEventListener("click", function (event) {
    if (isPanelTextField(event.target) && !event.target.disabled) {
      event.target.focus();
      update();
    }
  });
  update();
}

/* ---- 玻璃主题与分区导航（纯视觉层，不影响任何生图逻辑） ---- */
function useIcon(holder, iconId) {
  var use = holder && holder.getElementsByTagName("use")[0];
  if (!use) return;
  use.setAttribute("href", "#" + iconId);
  try { use.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "#" + iconId); } catch (e) { use.setAttribute("xlink:href", "#" + iconId); }
}

function applyGlassTheme(name) {
  var root = document.documentElement;
  if (!root || !root.setAttribute || !root.removeAttribute) return;
  var light = name === "light";
  if (light) root.setAttribute("data-theme", "light");
  else root.removeAttribute("data-theme");
  var btn = $("btnTheme");
  if (btn) {
    useIcon(btn, light ? "i-moon" : "i-sun");
    btn.title = light ? "切换到深色玻璃" : "切换到浅色玻璃";
  }
  try { window.localStorage.setItem("yobis.theme", light ? "light" : "dark"); } catch (e) {}
}

function initGlassChrome() {
  var saved = "dark";
  try { saved = window.localStorage.getItem("yobis.theme") || "dark"; } catch (e) {}
  applyGlassTheme(saved);
  bind("btnTheme", "click", function () {
    var isLight = document.documentElement.getAttribute("data-theme") === "light";
    applyGlassTheme(isLight ? "dark" : "light");
  });
  var items = document.querySelectorAll ? document.querySelectorAll(".dock-item") : [];
  for (var i = 0; i < items.length; i++) {
    (function (el) {
      el.addEventListener("click", function () {
        var target = document.getElementById(el.getAttribute("data-target"));
        if (target) {
          try { target.scrollIntoView({ behavior: "smooth", block: "start" }); }
          catch (e) { target.scrollIntoView(); }
        }
        for (var j = 0; j < items.length; j++) { items[j].className = "dock-item"; }
        el.className = "dock-item active";
      });
    })(items[i]);
  }
}

/* ============================================================
   主图详情页工坊 (Workshop)
   平台数据驱动：新增平台 = 加一条 WORKSHOP_PLATFORMS + 一个内联 SVG symbol。
   生成配置、参考图与置入链路复用文生图的既有实现。
   ============================================================ */
var WORKSHOP_PLATFORMS = [
  { id: "amazon", name: "Amazon", icon: "i-pf-amazon", color: "#ff9900", tone: "干净、真实、高质感商业摄影",
    rules: "主图必须纯白底、产品占画面约 85%、禁止水印/边框/促销文字；A+ 详情页用模块化信息图、信息层级清晰、留白充足。" },
  { id: "shopee", name: "Shopee", icon: "i-pf-shopee", color: "#ee4d2d", tone: "明亮、信息密度高、促销氛围但不喧宾夺主",
    rules: "东南亚移动端优先，主图常用 1:1 且主体突出；可保留克制的价格/卖点角标，色彩鲜明，详情页强调场景图与尺寸信息。" },
  { id: "alibaba", name: "Alibaba", icon: "i-pf-alibaba", color: "#ff6a00", tone: "专业 B2B 商品展示、突出结构与工艺",
    rules: "面向批发采购，主图强调产品全貌、材质与接口细节；详情页需要规格参数、应用场景、包装与工厂实力等模块化版式。" },
  { id: "aliexpress", name: "AliExpress", icon: "i-pf-aliexpress", color: "#e62e04", tone: "轻快、国际化的跨境零售视觉",
    rules: "主图简洁并适配多语言文案留白；详情页常用对比图、使用步骤与尺寸标注，避免大段文字压在产品上。" },
  { id: "ebay", name: "eBay", icon: "i-pf-ebay", color: "#0064d2", tone: "写实、可信、配件与细节清楚",
    rules: "主图偏好实物实拍、白或浅灰底，禁止水印与花哨边框；详情页需展示配件清单、实物尺寸与成色细节。" },
  { id: "mercadolibre", name: "Mercado Libre", icon: "i-pf-mercadolibre", color: "#ffe600", tone: "拉美市场偏好的高饱和、直接明晰",
    rules: "主图主体大、背景干净，西语/葡语文案需留出安全区；详情页强调安装示意、兼容车型与售后信息。" },
  { id: "ozon", name: "Ozon", icon: "i-pf-ozon", color: "#005bff", tone: "俄式电商的清晰规格与冷静配色",
    rules: "主图要求无水印、无额外文字，产品居中；详情页偏重参数表、尺寸图与使用环境，构图规整。" },
  { id: "tiktok", name: "TikTok", icon: "i-pf-tiktok", color: "#25f4ee", tone: "短视频种草感、强场景与动态光影",
    rules: "竖屏 9:16 优先，强调使用场景、人物互动与前后对比；可保留少量潮流文字贴片，但主体必须清晰可辨。" },
  { id: "temu", name: "TEMU", icon: "i-pf-temu", color: "#fb7701", tone: "高性价比、清晰直给、色彩明快",
    rules: "全托管跨境平台，主图要求主体清晰、白底或浅色场景，禁止水印与中文促销文字；竖版 3:4 常见，详情页偏好多场景拼图、材质与尺寸标注、卖点图标化，价格敏感但不得失真。" }
];

var wsActivePlatformId = "amazon";
var wsOverwriteArmed = {};
var wsReferences = [];
var WS_REF_LIMIT = 6;

function wsPlatformById(id) {
  for (var i = 0; i < WORKSHOP_PLATFORMS.length; i++) {
    if (WORKSHOP_PLATFORMS[i].id === id) return WORKSHOP_PLATFORMS[i];
  }
  return WORKSHOP_PLATFORMS[0];
}
function wsActivePlatform() { return wsPlatformById(wsActivePlatformId); }

function wsColor(hex, alpha) {
  var h = String(hex || "#8fb0ff").replace("#", "");
  return "rgba(" + parseInt(h.slice(0, 2), 16) + "," + parseInt(h.slice(2, 4), 16) +
    "," + parseInt(h.slice(4, 6), 16) + "," + alpha + ")";
}

function wsSetState(id, text, kind) {
  var node = $(id);
  if (!node) return;
  node.textContent = text;
  node.className = "test-result" + (kind ? " " + kind : "");
}

function renderWorkshopPlatforms() {
  var grid = $("wsPlatformGrid");
  if (!grid || !document.createElementNS) return;
  grid.innerHTML = "";
  var NS = "http://www.w3.org/2000/svg";
  for (var i = 0; i < WORKSHOP_PLATFORMS.length; i++) {
    (function (platform) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "ws-platform" + (platform.id === wsActivePlatformId ? " active" : "");
      button.setAttribute("data-platform", platform.id);
      button.title = platform.name + " · " + platform.rules;
      // 品牌色玻璃底 + 居中品牌标识，让标识成为按钮主体
      button.style.background = "linear-gradient(145deg," + wsColor(platform.color, .22) + "," + wsColor(platform.color, .07) + ")";
      button.style.borderColor = wsColor(platform.color, .42);
      var svg = document.createElementNS(NS, "svg");
      svg.setAttribute("class", "pf-mark");
      svg.setAttribute("viewBox", "0 0 72 44");
      var use = document.createElementNS(NS, "use");
      use.setAttribute("href", "#" + platform.icon);
      try { use.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "#" + platform.icon); }
      catch (e) { use.setAttribute("xlink:href", "#" + platform.icon); }
      svg.appendChild(use);
      button.appendChild(svg);
      button.addEventListener("click", function () { setWorkshopPlatform(platform.id); });
      grid.appendChild(button);
    })(WORKSHOP_PLATFORMS[i]);
  }
}

function setWorkshopPlatform(id) {
  var platform = wsPlatformById(id);
  wsActivePlatformId = platform.id;
  var buttons = document.querySelectorAll ? document.querySelectorAll(".ws-platform") : [];
  for (var i = 0; i < buttons.length; i++) {
    var active = buttons[i].getAttribute && buttons[i].getAttribute("data-platform") === platform.id;
    buttons[i].className = "ws-platform" + (active ? " active" : "");
  }
  if ($("wsPlatformNote")) $("wsPlatformNote").textContent = "【" + platform.name + "】" + platform.rules;
  if ($("wsGenerateLabel")) $("wsGenerateLabel").textContent = "生成 · " + platform.name + " 主图 / 详情页";
  try { window.localStorage.setItem("yobis.workshop.platform", platform.id); } catch (e) {}
}

/* ------- 文字框：编辑 / 复制 / 粘贴 ------- */
function wsLegacyCopy(text, done) {
  var ta = document.createElement("textarea");
  ta.value = text;
  ta.style.cssText = "position:fixed;left:-9999px;top:0;";
  document.body.appendChild(ta);
  ta.focus(); ta.select();
  var ok = false;
  try { ok = document.execCommand("copy"); } catch (e) {}
  document.body.removeChild(ta);
  done(ok ? null : new Error("复制失败，请选中文字后按 Ctrl+C"));
}

function wsClipboardWrite(text, done) {
  if (!text) { done(new Error("文字框是空的")); return; }
  var clip = window.navigator && window.navigator.clipboard;
  if (clip && clip.writeText) {
    try {
      var result = clip.writeText(text);
      if (result && typeof result.then === "function") {
        result.then(function () { done(null); }, function () { wsLegacyCopy(text, done); });
        return;
      }
    } catch (e) {}
  }
  wsLegacyCopy(text, done);
}

function wsNodeClipboardRead(done) {
  var child;
  try { child = nodeRequire("child_process"); } catch (e) { child = null; }
  if (!child || !child.execFile) { done(new Error("剪贴板不可读，请按 Ctrl+V 粘贴")); return; }
  try {
    child.execFile("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw"],
      { encoding: "utf8", timeout: 6000 },
      function (err, stdout) {
        if (err) { done(new Error("剪贴板不可读，请按 Ctrl+V 粘贴")); return; }
        done(null, String(stdout || "").replace(/\r?\n$/, ""));
      });
  } catch (e) { done(new Error("剪贴板不可读，请按 Ctrl+V 粘贴")); }
}

function wsClipboardRead(done) {
  var clip = window.navigator && window.navigator.clipboard;
  if (clip && clip.readText) {
    try {
      var result = clip.readText();
      if (result && typeof result.then === "function") {
        result.then(function (text) { done(null, text); }, function () { wsNodeClipboardRead(done); });
        return;
      }
    } catch (e) {}
  }
  wsNodeClipboardRead(done);
}

function wsCopyField(fieldId, stateId) {
  var text = $(fieldId) ? $(fieldId).value : "";
  wsClipboardWrite(text, function (err) {
    wsSetState(stateId, err ? "✕ " + err.message : "✓ 已复制到剪贴板", err ? "err" : "ok");
    log(err ? "工坊 · " + err.message : "工坊 · 提示词已复制", err ? "err" : "ok");
  });
}

function wsPasteField(fieldId, stateId) {
  wsClipboardRead(function (err, text) {
    if (err) { wsSetState(stateId, "✕ " + err.message, "err"); return; }
    if (!text || !String(text).replace(/^\s+|\s+$/g, "")) { wsSetState(stateId, "剪贴板里没有文字", "err"); return; }
    var box = $(fieldId);
    if (!box) return;
    box.value = box.value ? box.value.replace(/\s+$/g, "") + "\n" + text : text;
    wsSetState(stateId, "✓ 已粘贴到文字框末尾", "ok");
  });
}

function wsClearField(fieldId, stateId) {
  var box = $(fieldId);
  if (box) box.value = "";
  wsSetState(stateId, "已清空", "");
}

function wsPasteSceneToProduct() {
  var scene = $("wsScenePrompt") ? $("wsScenePrompt").value.replace(/^\s+|\s+$/g, "") : "";
  if (!scene) { wsSetState("wsProductState", "✕ ① 还没有提示词，先识别画面", "err"); return; }
  var box = $("wsProductPrompt");
  if (!box) return;
  box.value = box.value.replace(/^\s+|\s+$/g, "")
    ? box.value.replace(/\s+$/g, "") + "\n" + scene
    : scene;
  wsSetState("wsProductState", "✓ 已把 ① 提示词带入 ② 编辑框", "ok");
}

/* ------- 画面 / 产品识别 ------- */
function wsFallbackPrompt(mode, platform, width, height) {
  var size = width > 0 && height > 0 ? width + "×" + height + "（比例 " + ratioLabel(width, height) + "）" : "当前画布";
  if (mode === "product") {
    return "【" + platform.name + " · 编辑提示词】请补全画面中的产品：品类、外观形态、结构与关键部件、材质与颜色、可见品牌或文字、拍摄角度。" +
      "当前画面 " + size + "；要求：" + platform.rules;
  }
  return "【" + platform.name + " · 主图 / 详情页】画面规格 " + size + "。" + platform.rules +
    " 请补充：主体与构图、背景与场景、光线与色彩、文字与版式、留白与视觉层级。视觉基调：" + platform.tone + "。";
}

function wsRequestDescribe(imageName, mode, platform, done) {
  var url = serviceUrl("/images/describe/local", true) +
    providerQuery() +
    "&image=" + encodeURIComponent(imageName) +
    "&mode=" + mode +
    "&platform=" + encodeURIComponent(platform.name);
  xhrJson("GET", url, {}, null, function (err, data) {
    if (err) { done(err); return; }
    var text = data && data.text ? String(data.text).replace(/^\s+|\s+$/g, "") : "";
    if (!text) { done(new Error("识别服务没有返回可用描述")); return; }
    if (data.cleanup) lastCleanup = data.cleanup;
    done(null, text);
  });
}

function wsAnalyze(mode) {
  if (jobTimer) { log("已有任务在进行中，先停止或等待完成", "busy"); return; }
  if (!configKey()) {
    log("正在连接本机服务…", "busy");
    loadPanelConfig(function (error) { if (error) log(error.message, "err"); else wsAnalyze(mode); });
    return;
  }
  var sceneMode = mode === "scene";
  var fieldId = sceneMode ? "wsScenePrompt" : "wsProductPrompt";
  var stateId = sceneMode ? "wsSceneState" : "wsProductState";
  var label = sceneMode ? "画面识别" : "产品识别（辅助填写）";
  var platform = wsActivePlatform();

  var existing = $(fieldId) ? $(fieldId).value.replace(/^\s+|\s+$/g, "") : "";
  var now = new Date().getTime();
  if (existing && now > (wsOverwriteArmed[mode] || 0)) {
    wsOverwriteArmed[mode] = now + 20000;
    wsSetState(stateId, "文字框已有内容，20 秒内再点一次覆盖", "");
    log("工坊 · " + label + "：20 秒内再点一次才会覆盖现有提示词", "busy");
    return;
  }
  wsOverwriteArmed[mode] = 0;

  wsSetState(stateId, "正在抓取当前画面…", "");
  jsxCall("YOBIS_exportMergedReference()", function (error, exported) {
    if (error) { wsSetState(stateId, "✕ " + error.message, "err"); log("工坊 · " + error.message, "err"); return; }
    readLocalFileBase64(exported.path, function (readError, base64) {
      deleteLocalFile(exported.path);
      if (readError) { wsSetState(stateId, "✕ " + readError.message, "err"); return; }
      var width = Number(exported.width) || 0;
      var height = Number(exported.height) || 0;
      // 当前画面同时进参考图：即使通道未开通视觉理解模型，生成时仍会带上这张画面。
      if (width > 0 && height > 0) {
        pushWsReference({ base64: base64, width: width, height: height, source: "canvas" }, "识别时抓取的当前画面");
      }
      startJob("工坊 · " + platform.name + " · " + label);
      setBusy(true);
      setStep("正在上传画面并调用识别服务", 0.2);
      var seq = currentJobSeq();
      writeBase64Temp("upload", base64, function (tempError, imageName) {
        if (isJobStale(seq)) return;
        if (tempError) { wsSetState(stateId, "✕ " + tempError.message, "err"); failJob(tempError.message); return; }
        wsRequestDescribe(imageName, mode, platform, function (requestError, text) {
          if (isJobStale(seq)) return;
          if (stopRequested) { failJob("已停止，提示词保持不变"); return; }
          if (requestError) {
            $(fieldId).value = wsFallbackPrompt(mode, platform, width, height);
            wsSetState(stateId, "识别未完成，已填入模板 · 当前画面已进参考图", "err");
            failJob(requestError.message + "；已填入可编辑模板并把当前画面加入参考图，可直接生成");
            return;
          }
          $(fieldId).value = text;
          wsSetState(stateId, "✓ 识别完成 · 可编辑 / 复制", "ok");
          finishJob("工坊 · " + label + "完成，提示词已填入");
        });
      });
    });
  });
}

/* ------- 一键替换主体 -------
   用「当前画面产品描述」替换 ① 画面提示词里的主体描述，结果写入 ② 编辑框。
   只做文字加工，不把当前画面加入参考图（避免改变后续生成的参考输入）。
   主体通常写在最前，后面才是构图/背景/光线/色彩/文字/留白等场景上下文词，
   因此按"最早出现的场景上下文词"切开，前面的主体描述被产品描述替换，
   后面的场景描述原样保留。 */
var WS_REPLACE_ARM_KEY = "replace";
var WS_SCENE_CTX_KEYWORDS = ["背景", "场景", "构图", "版式", "光线", "阴影", "色彩", "基调", "文字", "品牌元素", "留白", "视觉层级", "整体", "氛围", "空间"];

function wsSubjectSplit(sceneText) {
  var idx = -1;
  for (var i = 0; i < WS_SCENE_CTX_KEYWORDS.length; i++) {
    var pos = sceneText.indexOf(WS_SCENE_CTX_KEYWORDS[i]);
    if (pos >= 0 && (idx < 0 || pos < idx)) idx = pos;
  }
  if (idx <= 0) return { subject: "", rest: sceneText };
  return { subject: sceneText.slice(0, idx), rest: sceneText.slice(idx) };
}

function wsJoinParts(parts) {
  var out = "";
  for (var i = 0; i < parts.length; i++) {
    var p = String(parts[i] || "").replace(/^\s+|\s+$/g, "");
    p = p.replace(/^[。，、；！？：\s]+/, "").replace(/[。，、；！？：\s]+$/, "");
    if (!p) continue;
    out += (out ? "。" : "") + p;
  }
  return out ? out + "。" : "";
}

function wsReplaceSubject() {
  if (jobTimer) { log("已有任务在进行中，先停止或等待完成", "busy"); return; }
  var sceneText = $("wsScenePrompt") ? $("wsScenePrompt").value.replace(/^\s+|\s+$/g, "") : "";
  if (!sceneText) {
    wsSetState("wsProductState", "✕ ① 还没有画面提示词，先识别画面", "err");
    log("工坊 · 一键替换主体：① 还没有画面提示词，先识别画面", "err");
    return;
  }
  if (!configKey()) {
    log("正在连接本机服务…", "busy");
    loadPanelConfig(function (error) { if (error) log(error.message, "err"); else wsReplaceSubject(); });
    return;
  }
  var platform = wsActivePlatform();
  // ② 已有内容时给 20 秒覆盖窗口，避免白丢手写内容（与识别按钮同一套保护）。
  var existing = $("wsProductPrompt") ? $("wsProductPrompt").value.replace(/^\s+|\s+$/g, "") : "";
  var now = new Date().getTime();
  if (existing && now > (wsOverwriteArmed[WS_REPLACE_ARM_KEY] || 0)) {
    wsOverwriteArmed[WS_REPLACE_ARM_KEY] = now + 20000;
    wsSetState("wsProductState", "② 已有内容，20 秒内再点一次覆盖", "");
    log("工坊 · 一键替换主体：20 秒内再点一次才会覆盖 ② 现有提示词", "busy");
    return;
  }
  wsOverwriteArmed[WS_REPLACE_ARM_KEY] = 0;

  wsSetState("wsProductState", "正在识别当前画面中的产品…", "");
  jsxCall("YOBIS_exportMergedReference()", function (error, exported) {
    if (error) { wsSetState("wsProductState", "✕ " + error.message, "err"); log("工坊 · " + error.message, "err"); return; }
    readLocalFileBase64(exported.path, function (readError, base64) {
      deleteLocalFile(exported.path);
      if (readError) { wsSetState("wsProductState", "✕ " + readError.message, "err"); return; }
      var width = Number(exported.width) || 0;
      var height = Number(exported.height) || 0;
      startJob("工坊 · " + platform.name + " · 一键替换主体");
      setBusy(true);
      setStep("正在调用产品识别", 0.2);
      var seq = currentJobSeq();
      writeBase64Temp("upload", base64, function (tempError, imageName) {
        if (isJobStale(seq)) return;
        if (tempError) { wsSetState("wsProductState", "✕ " + tempError.message, "err"); failJob(tempError.message); return; }
        wsRequestDescribe(imageName, "product", platform, function (requestError, productText) {
          if (isJobStale(seq)) return;
          if (stopRequested) { failJob("已停止，未替换"); return; }
          var desc = productText;
          var degraded = false;
          if (requestError) {
            desc = wsFallbackPrompt("product", platform, width, height);
            degraded = true;
          }
          var split = wsSubjectSplit(sceneText);
          var result = wsJoinParts([desc, split.rest]);
          var box = $("wsProductPrompt");
          if (box) box.value = result;
          wsSetState("wsProductState", degraded
            ? "✓ 已替换主体（识别未完成，用模板描述）"
            : "✓ 已用当前画面产品描述替换 ① 的主体，结果写入 ②", degraded ? "err" : "ok");
          finishJob(degraded
            ? "工坊 · 一键替换主体完成（产品识别失败，回退模板描述）"
            : "工坊 · 一键替换主体完成：已用产品描述替换 ① 提示词中的主体，结果写入 ②");
        });
      });
    });
  });
}

/* ------- 生成配置：与文生图保持同一套规则 ------- */
function wsActiveTierEdge() {
  var node = $("wsQualityTier");
  var edge = node ? Number(node.value) : 2048;
  return edge === 1024 || edge === 2048 || edge === 4096 ? edge : 2048;
}

function wsResolveSize() {
  var mode = $("wsSize").value;
  if (mode === "auto") return { size: "auto", label: "自动尺寸由服务决定。" };
  if (mode === "ratio:source") {
    var src = sourceDocRatio ||
      (wsReferences.length && wsReferences[0].width > 0 ? wsReferences[0] : null);
    if (!src) throw new Error("「原图比例」需要先打开文档，或先添加参考图");
    var preset = dimensionsForRatio(src.width, src.height, wsActiveTierEdge());
    return { size: validateDimensions(preset.width, preset.height),
      label: "原图比例 " + ratioLabel(src.width, src.height) + " → " + preset.width + "×" + preset.height + " px" };
  }
  if (mode.indexOf("ratio:") === 0) {
    var parts = mode.slice(6).split(":").map(Number);
    var ratio = dimensionsForRatio(parts[0], parts[1], wsActiveTierEdge());
    return { size: validateDimensions(ratio.width, ratio.height), label: "发送尺寸 " + ratio.width + "×" + ratio.height + " px" };
  }
  if (mode === "custom-pixels") {
    var width = parseDimension($("wsPixelWidth").value, "宽度");
    var height = parseDimension($("wsPixelHeight").value, "高度");
    var size = validateDimensions(width, height);
    return { size: size, label: "发送尺寸 " + width + "×" + height + " px（按输入像素发送）" };
  }
  if (mode === "custom-ratio") {
    var rw = parseDimension($("wsRatioWidth").value, "比例宽");
    var rh = parseDimension($("wsRatioHeight").value, "比例高");
    var edge = parseDimension($("wsRatioLongEdge").value, "长边");
    var out = dimensionsForRatio(rw, rh, edge);
    return { size: validateDimensions(out.width, out.height),
      label: "发送尺寸 " + out.width + "×" + out.height + " px · 实际比例 " +
        out.width / gcd(out.width, out.height) + ":" + out.height / gcd(out.width, out.height) };
  }
  throw new Error("请选择有效的尺寸");
}

function wsRefreshSizeSummary() {
  var sizeNode = $("wsSize");
  if (!sizeNode) return;
  $("wsCustomPixels").hidden = sizeNode.value !== "custom-pixels";
  $("wsCustomRatio").hidden = sizeNode.value !== "custom-ratio";
  try {
    $("wsSizeSummary").textContent = wsResolveSize().label +
      " 客户端上限：单边 4096 px（4K），总像素 16,777,216；尺寸按实际像素提交，上游兼容范围由服务决定。";
  } catch (error) {
    $("wsSizeSummary").textContent = error.message;
  }
  syncSizePad("ws");
}

function wsRefreshPlaceModeHint() {
  var node = $("wsPlaceMode");
  var hint = $("wsPlaceModeHint");
  if (!node || !hint) return;
  hint.textContent = placementHint(node.value);
}

/* ------- 参考图：与文生图一致的累加 / 去重 / 删除 ------- */
function renderWsReferences() {
  var box = $("wsRefGrid");
  var counter = $("wsRefCount");
  if (counter) counter.textContent = wsReferences.length + " / " + WS_REF_LIMIT + " 张";
  if (!box) return;
  box.innerHTML = "";
  for (var i = 0; i < wsReferences.length; i++) {
    box.appendChild(genRefChip(wsReferences[i], i, removeWsReference, reorderWsReference));
  }
  box.hidden = wsReferences.length === 0;
  wsRefreshSizeSummary();
}

function reorderWsReference(from, to) {
  if (isNaN(from) || from === to || from < 0 || from >= wsReferences.length ||
      to < 0 || to >= wsReferences.length) return;
  var item = wsReferences.splice(from, 1)[0];
  wsReferences.splice(to, 0, item);
  renderWsReferences();
  log("工坊 · 参考图顺序已调整 · 第 " + (from + 1) + " 张移到第 " + (to + 1) + " 位", "ok");
}

function removeWsReference(index) {
  if (index < 0 || index >= wsReferences.length) return;
  wsReferences.splice(index, 1);
  renderWsReferences();
  log("工坊 · 已移除参考图，剩 " + wsReferences.length + " 张", "busy");
}

function pushWsReference(reference, label) {
  if (!reference || !reference.base64) return;
  if (wsReferences.length >= WS_REF_LIMIT) {
    log("工坊 · 参考图最多 " + WS_REF_LIMIT + " 张，已忽略" + (label ? "：" + label : ""), "busy");
    return;
  }
  var base64 = normalizeBase64(reference.base64);
  var key = genRefHash(base64);
  for (var i = 0; i < wsReferences.length; i++) {
    if (wsReferences[i].key === key) { log("工坊 · 这张参考图已经在列表里了", "busy"); return; }
  }
  wsReferences.push({ base64: base64, width: Number(reference.width) || 0,
    height: Number(reference.height) || 0, key: key, source: reference.source || "canvas" });
  renderWsReferences();
  log("工坊 · 已添加参考图 " + wsReferences.length + "/" + WS_REF_LIMIT +
    " · " + reference.width + "×" + reference.height, "ok");
}

function captureWsReference() {
  var button = $("wsCaptureRef");
  if (wsReferences.length >= WS_REF_LIMIT) { log("工坊 · 参考图最多 " + WS_REF_LIMIT + " 张，先移除一张", "busy"); return; }
  if (button) button.disabled = true;
  jsxCall("YOBIS_exportMergedReference()", function (error, exported) {
    if (button) button.disabled = false;
    if (error) { log("工坊 · 拾取当前画面失败：" + error.message, "err"); return; }
    readLocalFileBase64(exported.path, function (readError, base64) {
      deleteLocalFile(exported.path);
      if (readError) { log("工坊 · " + readError.message, "err"); return; }
      var width = Number(exported.width) || 0, height = Number(exported.height) || 0;
      if (!(width > 0 && height > 0)) { log("工坊 · 未能读取当前画面尺寸", "err"); return; }
      pushWsReference({ base64: base64, width: width, height: height, source: "canvas" }, "当前画面");
    });
  });
}

function addWsReferenceFiles(files) {
  var list = [];
  for (var i = 0; i < files.length; i++) list.push(files[i]);
  if (!list.length) return;
  var cursor = 0;
  function step() {
    if (cursor >= list.length) { renderWsReferences(); return; }
    if (wsReferences.length >= WS_REF_LIMIT) { log("工坊 · 参考图已达上限，其余文件未加入", "busy"); return; }
    var file = list[cursor++];
    fileToBase64(file, function (error, base64) {
      if (error) { log("工坊 · 读取 " + file.name + " 失败：" + error.message, "err"); step(); return; }
      measureBase64(base64, file.type, function (sizeError, width, height) {
        if (sizeError) { log("工坊 · 无法识别 " + file.name + " 的尺寸", "err"); step(); return; }
        pushWsReference({ base64: base64, width: width, height: height, source: "file" }, file.name);
        step();
      });
    });
  }
  step();
}

/* ------- 生成：平台 + 产品 + ②提示词 + 配置 ------- */
/* 最终生图提示词的取值规则：
   ② 有内容 → 用 ②（无论 ① 是否有内容）
   ② 空、① 有内容 → 用 ①
   两者都空 → 返回 null，由调用方提示用户 */
function wsFinalPrompt() {
  var edited = $("wsProductPrompt") ? $("wsProductPrompt").value.replace(/^\s+|\s+$/g, "") : "";
  var scene = $("wsScenePrompt") ? $("wsScenePrompt").value.replace(/^\s+|\s+$/g, "") : "";
  if (edited) return { prompt: edited, source: "② 编辑提示词" };
  if (scene) return { prompt: scene, source: "① 画面提示词" };
  return null;
}

function workshopBasePrompt(platform, final) {
  var parts = [];
  parts.push("【目标平台】" + platform.name + "。" + platform.rules);
  parts.push("【视觉基调】" + platform.tone + "。");
  parts.push("【最终生成提示词】" + final.prompt);
  parts.push("请据此生成符合该平台规范的电商主图或详情页画面，主体准确、版式专业，不要出现水印、边框或平台禁止的元素。");
  return parts.join("\n");
}

function runWorkshopGenerate() {
  if (jobTimer) { log("已有任务在进行中，先停止或等待完成", "busy"); return; }
  if (!configKey()) {
    log("正在连接本机服务…", "busy");
    loadPanelConfig(function (error) { if (error) log(error.message, "err"); else runWorkshopGenerate(); });
    return;
  }
  var platform, final, count, mode;
  try {
    validateConfig();
    platform = wsActivePlatform();
    final = wsFinalPrompt();
    if (!final) throw new Error("请先在 ② 编辑提示词；若 ① 已识别画面，留空 ② 会自动采用 ① 的提示词");
    if (final.prompt.length > 4000) throw new Error("提示词不能超过 4000 个字符");
    count = Number($("wsCount").value);
    mode = $("wsPlaceMode").value;
  } catch (error) {
    log("停止 · " + error.message, "err");
    return;
  }
  var blocked = channelBlockedReason();
  if (blocked) { providerKeyRowVisible(); log("停止 · " + blocked, "err"); return; }

  if (prepInFlight) { log("正在检查 Photoshop 文档，请稍候…", "busy"); return; }
  prepInFlight = true;
  prepareTarget(mode, function (docError, snapshot) {
    prepInFlight = false;
    if (docError) { log("停止 · " + docError.message, "err"); return; }
    if (mode === "selection" && !(snapshot && snapshot.hasSelection)) {
      log("停止 · 置入方式为「贴合选区」但当前没有选区，请先框选区域", "err");
      return;
    }
    var resolved;
    try {
      if (snapshot && snapshot.width) applySourceRatio(snapshot.width, snapshot.height);
      resolved = wsResolveSize();
    } catch (sizeError) { log("停止 · " + sizeError.message, "err"); return; }

    var finalPrompt = enrichPromptWithSpecs(workshopBasePrompt(platform, final), resolved, count, wsActiveTierEdge());
    var shortLabel = platform.name + " 主图 / 详情页";
    startJob("工坊 · " + shortLabel + " · " + providerShortLabel(selectedProvider()));
    setBusy(true);
    setStep("1/3 请求图片服务（通常 10–60 秒）", 0.12);
    log("工坊 · 采用" + final.source + " · " + platform.name + " 规范已写入提示词 · 清晰度 " +
      (wsActiveTierEdge() / 1024) + "K · 张数 " + count, "ok");
    var seq = currentJobSeq();
    var refCount = wsReferences.length;

    function afterImages(err, images) {
      if (isJobStale(seq)) return;
      if (stopRequested) { failJob("已停止，未置入任何图层"); return; }
      if (err) { failJob(err.message); return; }
      var mismatch = servedProviderMismatch();
      if (mismatch) { failJob(mismatch); return; }
      try { assertFreshResults(images, []); }
      catch (checkError) { failJob(checkError.message); return; }
      var fitted = fitRequestedCount(images, count, placeAllEnabled());
      if (!fitted.images.length) { failJob("服务没有返回可用图片"); return; }
      setStep("2/3 收到 " + fitted.images.length + " 张图，开始置入", 0.4);
      placeNext(fitted.images, 0, finalPrompt, mode, snapshot, seq, 0, fitted.missing, shortLabel);
    }

    if (!refCount) {
      // 网页版渠道（豆包/千问/Gemini）也走面板接管：服务端那条链路在豆包改版后发不出提示词
      if (isPanelTakeoverChannel(selectedProvider())) {
        runWebGenerate([], finalPrompt, count, afterImages);
        return;
      }
      requestImages(finalPrompt, resolved.size, count, afterImages);
      return;
    }
    setStep("1/3 上传 " + refCount + " 张参考图", 0.1);
    prepareGenReferenceFiles(function (refError, names) {
      if (isJobStale(seq)) return;
      if (refError) { failJob(refError.message); return; }
      if (!names.length) { failJob("参考图写入失败，请重试"); return; }
      log("工坊 · 使用 " + names.length + " 张参考图生成", "ok");
      if (names.length && isPanelTakeoverChannel(selectedProvider())) {
        log(providerShortLabel(selectedProvider()) + " · 面板直连浏览器，按 " + names.length + " 张参考图生成", "ok");
        runWebGenerate(names, finalPrompt, count, afterImages);
        return;
      }
      requestReferenceGenerate(finalPrompt, names, resolved.size, count, afterImages);
    }, wsReferences);
  });
}

function initWorkshop() {
  var saved = "amazon";
  try { saved = window.localStorage.getItem("yobis.workshop.platform") || "amazon"; } catch (e) {}
  wsActivePlatformId = wsPlatformById(saved).id;
  renderWorkshopPlatforms();
  setWorkshopPlatform(wsActivePlatformId);
  initSizePad("ws");
  wsRefreshSizeSummary();
  wsRefreshPlaceModeHint();
  renderWsReferences();

  bind("wsSize", "change", function () {
    // 选「原图比例」时现场量一次画布，别拿上次的旧比例。
    if ($("wsSize").value === "ratio:source") refreshSourceRatio(wsRefreshSizeSummary);
    else wsRefreshSizeSummary();
  });
  bind("wsQualityTier", "change", wsRefreshSizeSummary);
  bind("wsCount", "change", wsRefreshSizeSummary);
  bind("wsPixelWidth", "input", wsRefreshSizeSummary);
  bind("wsPixelHeight", "input", wsRefreshSizeSummary);
  bind("wsRatioWidth", "input", wsRefreshSizeSummary);
  bind("wsRatioHeight", "input", wsRefreshSizeSummary);
  bind("wsRatioLongEdge", "input", wsRefreshSizeSummary);
  bind("wsPlaceMode", "change", wsRefreshPlaceModeHint);

  bind("wsAnalyzeScene", "click", function () { wsAnalyze("scene"); });
  bind("wsAnalyzeProduct", "click", function () { wsAnalyze("product"); });
  bind("wsReplaceSubject", "click", wsReplaceSubject);
  bind("wsSceneCopy", "click", function () { wsCopyField("wsScenePrompt", "wsSceneState"); });
  bind("wsScenePaste", "click", function () { wsPasteField("wsScenePrompt", "wsSceneState"); });
  bind("wsSceneClear", "click", function () { wsClearField("wsScenePrompt", "wsSceneState"); });
  bind("wsProductFromScene", "click", wsPasteSceneToProduct);
  bind("wsProductCopy", "click", function () { wsCopyField("wsProductPrompt", "wsProductState"); });
  bind("wsProductPaste", "click", function () { wsPasteField("wsProductPrompt", "wsProductState"); });
  bind("wsProductClear", "click", function () { wsClearField("wsProductPrompt", "wsProductState"); });

  bind("wsCaptureRef", "click", captureWsReference);
  bind("wsAddRef", "click", function () { if ($("wsRefFileInput")) $("wsRefFileInput").click(); });
  bind("wsRefFileInput", "change", function (event) {
    var files = event && event.target ? event.target.files : null;
    if (files) addWsReferenceFiles(files);
    if (event && event.target) event.target.value = "";
  });
  bind("wsGenerate", "click", runWorkshopGenerate);
}

function init() {
  registerPanelTypingKeys();
  log("环境自检 · " + nodeEnvInfo(), hasNode ? "ok" : "err");
  // 没有 Node 时用 PowerShell 桥接跑 CDP；这里做一次真实往返，出问题能立刻在日志看到
  if (!hasNode) {
    if (!bridgeAvailable()) {
      log("CDP 通道不可用：既没有 Node，也没有 CEP 进程接口，网页版渠道（豆包/千问/Gemini）与多图接管无法使用", "err");
    } else {
      cdpHttpText("/json/list", function (probeErr, probeText) {
        if (probeErr) { log("桥接自检 · " + probeErr.message, ""); return; }
        var pageCount = 0;
        try {
          var parsedList = JSON.parse(probeText) || [];
          for (var pi = 0; pi < parsedList.length; pi++) {
            if (parsedList[pi] && parsedList[pi].type === "page") pageCount++;
          }
        } catch (probeParseError) {}
        log("桥接自检 · 调试端口正常（" + pageCount + " 个页面），网页版渠道走 PowerShell 桥接", "ok");
      });
    }
  }
  var savedPlaceMode = null;
  try { savedPlaceMode = window.localStorage.getItem("yobis.cep.placeMode"); } catch (e7) { savedPlaceMode = null; }
  if (savedPlaceMode && ["canvas", "selection", "newdoc", "openfile"].indexOf(savedPlaceMode) >= 0) {
    $("placeMode").value = savedPlaceMode;
  }
  bind("placeMode", "change", function () {
    try { window.localStorage.setItem("yobis.cep.placeMode", $("placeMode").value); } catch (e8) {}
    refreshPlaceModeHint();
  });
  refreshPlaceModeHint();

  // 「返回几张全部置入」：两个面板共用一份状态，开关互相同步
  var savedPlaceAll = null;
  try { savedPlaceAll = window.localStorage.getItem(PLACE_ALL_KEY); } catch (e9) { savedPlaceAll = null; }
  setPlaceAll(savedPlaceAll === "1");
  bindPlaceAllToggles();

  initSizePad("gen");

  bind("size", "change", function () {
    // 选「原图比例」时现场量一次画布，别拿上次的旧比例。
    if ($("size").value === "ratio:source") refreshSourceRatio(refreshSizeSummary);
    else refreshSizeSummary();
  });
  var inputs = ["pixelWidth", "pixelHeight", "ratioWidth", "ratioHeight", "ratioLongEdge"];
  for (var i = 0; i < inputs.length; i++) {
    $(inputs[i]).addEventListener("input", refreshSizeSummary);
  }
  var savedTier = null;
  try { savedTier = window.localStorage.getItem("yobis.cep.tier"); } catch (e4) { savedTier = null; }
  if (savedTier && ["1024", "2048", "4096"].indexOf(savedTier) >= 0) $("qualityTier").value = savedTier;
  bind("qualityTier", "change", function () {
    try { window.localStorage.setItem("yobis.cep.tier", $("qualityTier").value); } catch (e5) {}
    refreshSizeSummary();
  });
  bind("modelSelect", "change", function () {
    try { window.localStorage.setItem(modelStoreKey(), selectedModel()); } catch (e6) {}
    applyTierLimit(limitForSelectedModel());
  });
  bind("layerCount", "input", renderLayerInputs);
  bind("btnGenerate", "click", runGenerate);
  bind("btnReversePrompt", "click", runReversePrompt);
  bind("btnFetchLast", "click", runFetchLastImage);
  bind("btnCaptureGenRef", "click", captureGenReference);
  bind("btnAddGenRef", "click", function () {
    var input = $("genRefFileInput");
    if (input) input.click();
  });
  bind("genRefFileInput", "change", function () {
    var input = $("genRefFileInput");
    if (!input || !input.files || !input.files.length) return;
    addGenReferenceFiles(input.files);
    // 清空 value，这样同一个文件可以再次选择（否则 change 不触发）。
    try { input.value = ""; } catch (resetError) {}
  });
  renderGenReferences();
  try {
    var savedEnhanced = JSON.parse(window.localStorage.getItem("yobis-last-enhanced") || "null");
    if (savedEnhanced && typeof savedEnhanced.path === "string" && savedEnhanced.width >= 1 && savedEnhanced.width <= 4096 && savedEnhanced.height >= 1 && savedEnhanced.height <= 4096) {
      lastEnhancedPath = savedEnhanced.path;
      lastEnhancedSize = { width: savedEnhanced.width, height: savedEnhanced.height };
    }
  } catch (restoreError) {}
  $("btnReopenEnhanced").disabled = !lastEnhancedPath;
  bind("btnReopenEnhanced", "click", openLastEnhanced);
  bind("btnEnhance1k", "click", function () { runEnhance(1024); });
  bind("btnEnhance2k", "click", function () { runEnhance(2048); });
  bind("btnEnhance4k", "click", function () { runEnhance(4096); });
  bind("btnRetouchPrompt", "click", runRetouchPrompt);
  initRetouchOptions();
  initTransparentToggles();
  bind("btnRetouch", "click", function () { runProductEdit("retouch"); });
  bind("btnBackground", "click", function () { runProductEdit("background"); });
  bind("btnLayers", "click", runLayers);
  bind("btnCaptureLayerRef", "click", function () { captureLayerReference(); });
  bind("btnRetouchRef", "click", function () { captureProductReference("retouch"); });
  bind("btnBackgroundRef", "click", function () { captureProductReference("background"); });
  bind("btnCleanup", "click", runCleanup);
  bind("btnTest", "click", function () { testConnection(); refreshAccountStatus(); });
  bind("btnNetwork", "click", runNetworkCheck);
  bind("btnProxyDiag", "click", runProxyDiagnose);
  bind("btnLaunchBrowser", "click", launchWebBrowser);
  bind("btnSyncAccount", "click", function () { openSyncPage(); });
  bind("btnRenewToken", "click", renewAccountToken);
  bind("btnStop", "click", requestStop);
  $("btnStop").disabled = true;

  var savedBase = null;
  try { savedBase = window.localStorage.getItem("yobis.cep.base"); } catch (e) { savedBase = null; }
  if (savedBase) $("apiBase").value = savedBase;
  bind("apiBase", "change", function () {
    $("apiKey").value = "";
    apiKeyLoaded = false;
    try { window.localStorage.setItem("yobis.cep.base", configBase()); } catch (e) {}
    testConnection();
    refreshAccountStatus();
    refreshProviders();
  });

  var savedProvider = null;
  try { savedProvider = window.localStorage.getItem("yobis.cep.provider"); } catch (e2) { savedProvider = null; }
  if (savedProvider && !isWebChannel(savedProvider)) $("providerMode").value = savedProvider;
  bind("providerMode", "change", function () {
    try { window.localStorage.setItem("yobis.cep.provider", selectedProvider()); } catch (e3) {}
    var select = $("providerMode");
    log("已切换图片通道：" + (select.options[select.selectedIndex] || select.options[0]).textContent, "ok");
    providerKeyRowVisible();
    updateLayerModeHint();
    refreshProviders();
    refreshModels();
  });
  bind("btnSaveProviderKey", "click", saveProviderKey);
  if ($("webHarFile")) {
    bind("webHarFile", "change", function () {
      var file = $("webHarFile").files && $("webHarFile").files[0];
      if (file) uploadHarFile(file);
    });
  }
  if ($("btnSaveCurl")) bind("btnSaveCurl", "click", saveWebSession);
  if ($("btnClearCurl")) bind("btnClearCurl", "click", clearWebSession);
  providerKeyRowVisible();
  updateLayerModeHint();

  loadServiceInfo(function (infoError, info) {
    if (info && info.version) {
      log("本机服务 " + info.version + " · " + String(info.exe || "").replace(/^.*[\\/]/, ""), "");
    } else if (infoError) {
      log("未连上本机服务：" + infoError.message, "err");
    }
  });
  testConnection();
  // 通道状态与模型列表要等服务密钥读取完成后才能查，延后一次即可。
  window.setTimeout(refreshProviders, 1500);
  window.setTimeout(refreshModels, 1800);

  refreshSourceRatio();
  refreshSizeSummary();
  renderLayerInputs();
  bindFileHint("retouchImage", "retouchFileHint", "未选择文件");
  bindFileHint("backgroundImage", "backgroundFileHint", "未选择文件");
  bindFileHint("enhanceImage", "enhanceFileHint", "未选择文件 · 将使用 PS 当前可见画面");
  updateCleanupState();
  refreshDocPill();
  refreshAccountStatus();
  window.setInterval(refreshDocPill, 4000);
  window.setInterval(refreshAccountStatus, 30000);
  initWorkshop();
  initGlassChrome();
  $("buildInfo").textContent = "v" + PLUGIN_VERSION + " · " + BUILD;
  if ($("versionPill")) { $("versionPill").textContent = "v" + PLUGIN_VERSION; }
  bind("btnReload", "click", function () { window.location.reload(); });
  if (hasNode) {
    log("面板 v" + PLUGIN_VERSION + "（" + BUILD + "）· Node 直连 · 就绪", "");
  } else {
    log("面板 v" + PLUGIN_VERSION + "（" + BUILD + "）· 浏览器 XHR（未启用 Node）· 请确认服务已启动", "");
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
