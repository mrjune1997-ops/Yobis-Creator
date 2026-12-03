"use strict";
const ps = require("photoshop");
const uxp = require("uxp");
const fs = uxp.storage.localFileSystem;
const $ = id => document.getElementById(id);
const CFG_KEY = "yobis.creator.preferences.v2";

// One panel instance = one session. Only this session's generated conversations
// may be cleaned up, never the user's other chats.
function createSessionId() {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return "yobis-" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
const SESSION_ID = createSessionId();
let lastCleanup = null;

const MAX_EDGE = 8192;
const MAX_PIXELS = 16000000;
const PRESET_RATIOS = ["1:1", "3:2", "2:3", "3:4", "4:3", "9:16", "16:9", "9:21", "21:9"];

function validateDimensions(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) {
    throw new Error("尺寸无效；宽高须为 1–8192 整数，且总像素不超过 16,000,000");
  }
  return `${width}x${height}`;
}

function parseDimension(value, label) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) throw new Error(`${label}必须为正整数像素`);
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${label}必须为正整数像素`);
  return number;
}

function dimensionsForRatio(width, height, longEdge) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width / height < 1 / 3 || width / height > 3) {
    throw new Error("自定义比例范围为 1:3 到 3:1");
  }
  if (!Number.isInteger(longEdge) || longEdge < 1 || longEdge > MAX_EDGE) throw new Error("长边须为 1–8192 的整数像素");
  const divisor = gcd(width, height);
  const unitW = width / divisor, unitH = height / divisor;
  const scale = Math.max(1, Math.floor(longEdge / Math.max(unitW, unitH) / 16));
  let outW = unitW * scale * 16, outH = unitH * scale * 16;
  while (outW > MAX_EDGE || outH > MAX_EDGE || outW * outH > MAX_PIXELS) {
    scale--;
    if (scale < 1) throw new Error("该比例无法在客户端尺寸限制内生成");
    outW = unitW * scale * 16; outH = unitH * scale * 16;
  }
  return { width: outW, height: outH };
}

function gcd(a, b) { while (b) [a, b] = [b, a % b]; return a; }

function resolveSize(input) {
  const mode = input.size || "auto";
  if (mode === "auto") return { size: "auto", label: "自动尺寸由服务决定。" };
  if (mode.startsWith("ratio:")) {
    const ratio = mode.slice(6);
    if (!PRESET_RATIOS.includes(ratio)) throw new Error("不支持的预设比例");
    const [rw, rh] = ratio.split(":").map(Number);
    const { width, height } = dimensionsForRatio(rw, rh, 1536);
    return { size: validateDimensions(width, height), label: `发送尺寸 ${width}×${height} px · 比例 ${width / gcd(width, height)}:${height / gcd(width, height)}` };
  }
  if (mode === "custom-pixels") {
    const width = parseDimension(input.pixelWidth, "宽度"), height = parseDimension(input.pixelHeight, "高度");
    const size = validateDimensions(width, height);
    const note = width % 16 || height % 16 ? "；宽高不是 16 的倍数，部分服务可能拒绝该尺寸" : "";
    return { size, label: `发送尺寸 ${width}×${height} px · 保持输入值${note}` };
  }
  if (mode === "custom-ratio") {
    const rw = parseDimension(input.ratioWidth, "比例宽"), rh = parseDimension(input.ratioHeight, "比例高");
    const longEdge = parseDimension(input.ratioLongEdge, "长边");
    const { width, height } = dimensionsForRatio(rw, rh, longEdge);
    return { size: validateDimensions(width, height), label: `发送尺寸 ${width}×${height} px · 实际比例 ${width / gcd(width, height)}:${height / gcd(width, height)}（长边按 16 对齐）` };
  }
  // 旧偏好里可能保存过固定的 宽x高 像素值，继续沿用。
  if (/^\d+x\d+$/.test(mode)) {
    const [width, height] = mode.split("x").map(Number);
    return { size: validateDimensions(width, height), label: `发送尺寸 ${width}×${height} px` };
  }
  throw new Error("请选择有效的尺寸模式");
}

function validateConfig(input) {
  const base = input.base.trim().replace(/\/+$/, "");
  const url = new URL(base);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Base URL 必须为不含凭证、查询参数或片段的 HTTP(S) 地址");
  }
  if (url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("远程接口请使用 HTTPS，避免明文发送 API Key 与图像");
  }
  if (!input.key.trim()) throw new Error("请手动填写 API Key");
  const resolved = resolveSize(input);
  return { base, key: input.key.trim(), size: resolved.size, sizeLabel: resolved.label, count: Number(input.count) };
}

function buildPayload(config, prompt, images, n) {
  if (!prompt.trim()) throw new Error("请填写画面或修改描述");
  if (!Number.isInteger(n) || n < 1 || n > 4) throw new Error("张数必须为 1–4");
  const payload = { model: "gpt-image-2", prompt: prompt.trim(), n, response_format: "b64_json" };
  if (config.size !== "auto") payload.size = config.size;
  if (images && images.length) payload.images = images;
  return payload;
}

async function requestImages(config, prompt, images, n = 1, fetcher = fetch) {
  const payload = buildPayload(config, prompt, images, n);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300000);
  try {
    const response = await fetcher(config.base + (payload.images ? "/images/edits" : "/images/generations"), {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.key,
        "X-Yobis-Session": SESSION_ID },
      body: JSON.stringify(payload), signal: controller.signal
    });
    if (!response.ok) throw new Error(`图片服务请求失败（HTTP ${response.status}）；请检查服务和 API Key`);
    let result;
    try { result = await response.json(); } catch (_) { throw new Error("服务响应不是有效 JSON"); }
    if (result.error) throw new Error("服务返回图片生成错误；请在服务管理面板查看详情");
    lastCleanup = result.cleanup && typeof result.cleanup === "object" ? result.cleanup : null;
    const items = Array.isArray(result.data) ? result.data : [];
    if (items.length !== n || items.some(item => typeof item.b64_json !== "string" || !item.b64_json.length)) {
      throw new Error("服务未按请求返回完整 b64_json 图片；仅 URL 返回不受支持");
    }
    return items.map(item => item.b64_json);
  } catch (error) {
    if (error.name === "AbortError") throw new Error("请求超过 5 分钟；服务端可能仍在执行，请勿立即重复提交");
    // 不回显响应正文或网络错误详情，避免凭证或图像泄漏到面板。
    if (error instanceof TypeError) throw new Error("无法连接图片服务，请检查地址、网络权限与服务状态");
    throw error;
  } finally { clearTimeout(timer); }
}

function clipBounds(bounds, width, height) {
  if (!bounds) throw new Error("请先在 Photoshop 中创建选区");
  const b = { left: Math.max(0, Math.floor(bounds.left)), top: Math.max(0, Math.floor(bounds.top)),
    right: Math.min(width, Math.ceil(bounds.right)), bottom: Math.min(height, Math.ceil(bounds.bottom)) };
  if (b.right <= b.left || b.bottom <= b.top) throw new Error("选区不在画布范围内");
  return b;
}

function findDocument(snapshot) {
  const doc = Array.from(ps.app.documents).find(item => item.id === snapshot.documentID);
  if (!doc) throw new Error("原目标文档已关闭，已停止置入，未改动其他文档");
  if (doc.width !== snapshot.width || doc.height !== snapshot.height) throw new Error("画布尺寸已改变，请重新生成以避免错位");
  return doc;
}

async function encode(documentID, bounds) {
  const scale = Math.min(1, 2048 / (bounds.right - bounds.left), 2048 / (bounds.bottom - bounds.top));
  const result = await ps.imaging.getPixels({ documentID, sourceBounds: bounds,
    targetSize: { width: Math.max(1, Math.round((bounds.right - bounds.left) * scale)),
      height: Math.max(1, Math.round((bounds.bottom - bounds.top) * scale)) },
    colorSpace: "RGB", componentSize: 8, applyAlpha: true });
  try { return await ps.imaging.encodeImageData({ imageData: result.imageData, base64: true }); }
  finally { result.imageData.dispose(); }
}

async function capture(mode) {
  let snapshot;
  try {
    await ps.core.executeAsModal(async () => {
      if (!ps.app.documents.length) throw new Error("请先打开或新建 Photoshop 文档");
      const doc = ps.app.activeDocument;
      snapshot = { documentID: doc.id, width: doc.width, height: doc.height, images: [] };
      const canvas = { left: 0, top: 0, right: doc.width, bottom: doc.height };
      snapshot.bounds = mode === "selection" || mode === "edit" ? clipBounds(doc.selection.bounds, doc.width, doc.height) : canvas;
      if (mode === "selection" || mode === "edit") {
        const selection = await ps.imaging.getSelection({ documentID: doc.id, sourceBounds: snapshot.bounds });
        snapshot.mask = selection.imageData;
        snapshot.maskBounds = selection.sourceBounds;
      }
      if (mode === "edit" || mode === "layers") snapshot.images.push(await encode(doc.id, canvas));
      if (mode === "edit") snapshot.images.push(await encode(doc.id, snapshot.bounds));
    }, { commandName: "YOBIS · 读取参考与选区" });
    return snapshot;
  } catch (error) { if (snapshot && snapshot.mask) snapshot.mask.dispose(); throw error; }
}

function normalizeBase64(value) {
  return String(value).replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").replace(/\s+/g, "");
}

// Every returned image must be new output of this request. An echoed upload or a
// repeated image means the result is not trustworthy, so nothing is placed.
function assertFreshResults(values, references) {
  const refs = new Set((references || []).map(normalizeBase64));
  const seen = new Set();
  for (const value of values) {
    const key = normalizeBase64(value);
    if (!key) throw new Error("服务返回了空图片数据，已停止置入");
    if (refs.has(key)) throw new Error("服务返回了上传的原图而不是生成结果，已停止置入");
    if (seen.has(key)) throw new Error("服务返回了重复图片，已停止置入");
    seen.add(key);
  }
}

function decodeBase64(value) {
  const clean = value.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
  const raw = atob(clean);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function batch(commands) {
  const results = await ps.action.batchPlay(commands, {});
  const failed = results.find(item => item && item._obj === "error");
  if (failed) throw new Error("Photoshop 操作失败；请在 UDT 调试器检查主机兼容性");
  return results;
}

async function placeImage(snapshot, base64, name) {
  // 文件仅在插件临时目录中；不读取用户配置目录或账号文件。
  const folder = await fs.getTemporaryFolder();
  const bytes = decodeBase64(base64);
  const extension = bytes[0] === 255 && bytes[1] === 216 ? "jpg" : bytes[0] === 82 ? "webp" : "png";
  const file = await folder.createFile(`yobis-${Date.now()}-${Math.random().toString(16).slice(2)}.${extension}`, { overwrite: false });
  try {
    await file.write(bytes.buffer, { format: uxp.storage.formats.binary });
    const token = fs.createSessionToken(file);
    await ps.core.executeAsModal(async () => {
      const doc = findDocument(snapshot);
      ps.app.activeDocument = doc;
      await batch([{ _obj: "placeEvent", null: { _path: token, _kind: "local" },
        freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" } }]);
      const layer = doc.activeLayers[0];
      layer.name = name;
      const source = layer.boundsNoEffects;
      const target = snapshot.bounds;
      const width = source.right - source.left, height = source.bottom - source.top;
      if (!width || !height) throw new Error("返回图片没有有效像素边界");
      await layer.scale((target.right - target.left) / width * 100,
        (target.bottom - target.top) / height * 100, ps.constants.AnchorPosition.TOPLEFT);
      const scaled = layer.boundsNoEffects;
      await layer.translate(target.left - scaled.left, target.top - scaled.top);
      if (snapshot.mask) {
        // 先建立全黑蒙版，再写入保存的选区灰度数据，保证选区外保持隐藏。
        await batch([{ _obj: "make", new: { _class: "channel" },
          at: { _ref: "channel", _enum: "channel", _value: "mask" },
          using: { _enum: "userMaskEnabled", _value: "hideAll" } }]);
        await ps.imaging.putLayerMask({ documentID: doc.id, layerID: layer.id, imageData: snapshot.mask,
          replace: false, targetBounds: { left: snapshot.maskBounds.left, top: snapshot.maskBounds.top } });
      }
    }, { commandName: "YOBIS · 置入 AI 图层" });
  } finally {
    try { await file.delete(); } catch (_) { /* 临时清理失败不宣称零留存。 */ }
  }
}

function layerDescriptions(count, values) {
  if (!Number.isInteger(count) || count < 1 || count > 10) throw new Error("层数必须为 1–10");
  const descriptions = values.slice(0, count).map(value => value.trim());
  if (descriptions.length !== count || descriptions.some(value => !value)) throw new Error("请填写每一层的描述");
  return descriptions;
}

function log(text, kind = "") { $("log").textContent = text; $("log").className = "status " + kind; }

// The cleanup button only retries records this session created. The service
// reports library/trash as unsupported, so the panel says so instead of
// claiming a deletion that never happened.
function updateCleanupState() {
  const cleanup = lastCleanup || {};
  const automatic = cleanup.automatic || {};
  const pending = Number(cleanup.pending_manual) || 0;
  const failed = Number(automatic.failed) || 0;
  $("btnCleanup").disabled = pending + failed === 0;
  if (!$("cleanupNote")) return;
  if (!lastCleanup) {
    $("cleanupNote").textContent = "生成后才会记录本会话的对话；资源库与回收站：服务未提供删除接口。";
    return;
  }
  $("cleanupNote").textContent =
    `自动清理已移出历史 ${Number(automatic.removed) || 0} 条，待手动重试 ${pending} 条。` +
    "资源库与回收站：服务未提供删除接口，未执行。";
}

async function runCleanup() {
  setBusy(true);
  try {
    const base = $("apiBase").value.trim().replace(/\/+$/, "");
    const key = $("apiKey").value.trim();
    if (!base) throw new Error("请先填写 Base URL");
    if (!key) throw new Error("请先填写 API Key");
    log("正在清理本会话生成的记录…", "busy");
    const response = await fetch(base + "/session/cleanup", {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key,
        "X-Yobis-Session": SESSION_ID },
      body: JSON.stringify({ session: SESSION_ID })
    });
    if (!response.ok) throw new Error(`清理请求失败（HTTP ${response.status}）；请确认服务已升级`);
    const result = await response.json();
    const removed = Number(result.removed) || 0;
    const failed = Number(result.failed) || 0;
    lastCleanup = { automatic: { removed }, pending_manual: failed };
    updateCleanupState();
    const library = result.library === "unsupported" ? "资源库未提供删除接口" : "资源库已请求";
    const trash = result.trash === "unsupported" ? "回收站未提供删除接口" : "回收站已请求";
    log(`清理完成 · 本会话记录移出历史 ${removed} 条${failed ? `，失败 ${failed} 条` : ""}；${library}，${trash}`,
      failed ? "err" : "ok");
  } catch (error) {
    log("清理停止 · " + error.message, "err");
  } finally {
    setBusy(false);
  }
}
function setBusy(value) {
  document.querySelectorAll("button,input,textarea,select").forEach(element => {
    if (element.id !== "btnCleanup") element.disabled = value;
  });
}
function sizeInputs() {
  return { size: $("size").value, pixelWidth: $("pixelWidth").value, pixelHeight: $("pixelHeight").value,
    ratioWidth: $("ratioWidth").value, ratioHeight: $("ratioHeight").value, ratioLongEdge: $("ratioLongEdge").value };
}
function refreshSizeSummary() {
  $("customPixels").hidden = $("size").value !== "custom-pixels";
  $("customRatio").hidden = $("size").value !== "custom-ratio";
  try {
    const resolved = resolveSize(sizeInputs());
    $("sizeSummary").textContent = `${resolved.label} 服务支持取决于服务；不会偷偷裁剪用户值。客户端限制：单边 ≤8192 px、总像素 ≤16,000,000。`;
  } catch (error) { $("sizeSummary").textContent = `${error.message} 比例范围：1:3 到 3:1。`; }
}
function savePreferences() {
  localStorage.setItem(CFG_KEY, JSON.stringify({ base: $("apiBase").value.trim(), count: $("count").value, ...sizeInputs() }));
}
function renderLayerInputs() {
  const old = Array.from(document.querySelectorAll(".layer-prompt")).map(element => element.value);
  const count = Number($("layerCount").value);
  $("layerCountValue").textContent = String(count);
  $("layerPrompts").textContent = "";
  for (let i = 0; i < count; i++) {
    const label = document.createElement("label");
    label.className = "layer-prompt-label"; label.htmlFor = `layer-${i}`; label.textContent = `第 ${i + 1} 层`;
    const input = document.createElement("textarea");
    input.id = `layer-${i}`; input.className = "layer-prompt"; input.rows = 2;
    input.placeholder = ["背景：柔和的浅灰摄影背景", "主体：独立产品，保持原构图", "光效：柔和高光与阴影"][i] || "描述这一层的内容与作用";
    input.value = old[i] || "";
    $("layerPrompts").appendChild(label); $("layerPrompts").appendChild(input);
  }
}

async function run(mode) {
  let snapshot, completed = 0;
  setBusy(true);
  try {
    const config = validateConfig({ base: $("apiBase").value, key: $("apiKey").value,
      ...sizeInputs(), count: $("count").value });
    const descriptions = mode === "layers" ? layerDescriptions(Number($("layerCount").value),
      Array.from(document.querySelectorAll(".layer-prompt")).map(element => element.value)) : [];
    const prompt = (mode === "generate" ? $("prompt") : $("editPrompt")).value.trim();
    if (mode !== "layers" && !prompt) throw new Error("请填写画面或修改描述");
    savePreferences();
    log("正在读取文档快照…", "busy");
    snapshot = await capture(mode);
    const plans = mode === "layers" ? descriptions : [prompt];
    const seen = new Set();
    for (let i = 0; i < plans.length; i++) {
      findDocument(snapshot);
      const layerPrompt = mode === "layers" ? `依据参考原图，为独立图层重绘以下内容：${plans[i]}。仅绘制该描述的内容，不要重复完整原图；保持原始构图位置和画布比例，其他区域尽可能透明。这是生成式辅助图层，不是恢复原始图层。` :
        mode === "edit" ? `第一张参考为全图，第二张为选区矩形裁切。请仅输出修改后的第二张裁切图，保持选区内构图与比例。修改要求：${prompt}` : prompt;
      const images = mode === "edit" || mode === "layers" ? snapshot.images : undefined;
      log(mode === "layers" ? `AI 正在重绘第 ${i + 1}/${plans.length} 层；网络期间可继续使用 Photoshop` : "正在请求图片服务；网络期间可继续使用 Photoshop", "busy");
      // 请求必须处于 executeAsModal 之外，不能长时间占用主机。
      const results = await requestImages(config, layerPrompt, images, mode === "generate" ? config.count : 1);
      assertFreshResults(results, mode === "edit" || mode === "layers" ? snapshot.images : []);
      if (mode === "layers") {
        for (const value of results) {
          const key = normalizeBase64(value);
          if (seen.has(key)) throw new Error("服务返回了重复图像，已停止分层，未将复制图冒充新生成图层");
          seen.add(key);
        }
      }
      for (let j = 0; j < results.length; j++) {
        findDocument(snapshot);
        await placeImage(snapshot, results[j], mode === "layers" ? `AI ${String(i + 1).padStart(2, "0")} · ${plans[i].slice(0, 55)}` : `YOBIS · ${prompt.slice(0, 45)} · ${j + 1}`);
        completed++;
        $("preview").src = "data:image/" + (decodeBase64(results[j])[0] === 255 ? "jpeg" : "png") + ";base64," + results[j].replace(/^data:image\/[^;]+;base64,/, "");
        $("shot").hidden = false;
      }
    }
    log(`完成 · 已创建 ${completed} 个 AI 图层${snapshot.mask ? "，保留原选区蒙版" : ""}`, "ok");
  } catch (error) {
    log(`停止 · ${error.message}${completed ? `；已完成 ${completed} 层保留，可在 PS 中撤销` : ""}`, "err");
  } finally {
    if (snapshot && snapshot.mask) snapshot.mask.dispose();
    setBusy(false);
    updateCleanupState();
  }
}

function init() {
  // 清除旧版曾保存的 API Key，不迁移、不读取其中的值。
  localStorage.removeItem("yobis.gptimage.cfg");
  try {
    const saved = JSON.parse(localStorage.getItem(CFG_KEY) || "{}");
    if (saved.base) $("apiBase").value = saved.base;
    if (saved.size && Array.from($("size").options).some(option => option.value === saved.size)) {
      $("size").value = saved.size;
    }
    ["pixelWidth", "pixelHeight", "ratioWidth", "ratioHeight", "ratioLongEdge"].forEach(id => {
      if (saved[id]) $(id).value = saved[id];
    });
    if (["1", "2", "3", "4"].includes(saved.count)) $("count").value = saved.count;
  } catch (_) { /* 无有效偏好时采用界面默认值。 */ }
  $("size").addEventListener("change", refreshSizeSummary);
  ["pixelWidth", "pixelHeight", "ratioWidth", "ratioHeight", "ratioLongEdge"]
    .forEach(id => $(id).addEventListener("input", refreshSizeSummary));
  refreshSizeSummary();
  renderLayerInputs();
  updateCleanupState();
  $("btnCleanup").addEventListener("click", runCleanup);
  $("layerCount").addEventListener("input", renderLayerInputs);
  [["btnGenerate", "generate"], ["btnSelection", "selection"], ["btnEdit", "edit"], ["btnLayers", "layers"]]
    .forEach(([id, mode]) => $(id).addEventListener("click", () => run(mode)));
}

if (typeof document !== "undefined") init();
if (typeof module !== "undefined") module.exports = { validateConfig, buildPayload, requestImages, clipBounds, layerDescriptions, findDocument, capture, placeImage, run, normalizeBase64, assertFreshResults, resolveSize, dimensionsForRatio, validateDimensions, createSessionId, SESSION_ID };
