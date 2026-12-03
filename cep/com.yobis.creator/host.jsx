// YOBIS Creator — ExtendScript 宿主端（CEP 面板调用）
// 只用 ES3 语法，避免旧版 ExtendScript 引擎报错。
// 注意：这里不加 #target，由 CEP 直接加载并调用函数。

function _yobisEsc(value) {
  var text = String(value === null || value === undefined ? "" : value);
  var out = "";
  for (var i = 0; i < text.length; i++) {
    var ch = text.charAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else out += ch;
  }
  return out;
}

function _yobisFail(message) {
  return '{"ok":false,"error":"' + _yobisEsc(message) + '"}';
}

function YOBIS_ping() {
  return '{"ok":true,"version":"' + _yobisEsc(app.version) + '"}';
}

// Stable identity for the document a job started on. Photoshop exposes a numeric
// id; fall back to the name when an older build does not.
function _yobisDocId(doc) {
  try {
    if (doc && doc.id !== undefined && doc.id !== null) return String(doc.id);
  } catch (e1) {}
  try { return String(doc.name); } catch (e2) {}
  return "";
}

// Reads the live selection rectangle in pixels, or null when nothing is selected.
function _yobisSelBounds(doc) {
  var bounds = null;
  try { bounds = doc.selection.bounds; } catch (e) { return null; }
  if (!bounds || bounds.length < 4) return null;
  var left = Math.round(Number(bounds[0].as("px")));
  var top = Math.round(Number(bounds[1].as("px")));
  var right = Math.round(Number(bounds[2].as("px")));
  var bottom = Math.round(Number(bounds[3].as("px")));
  if (!(right > left) || !(bottom > top)) return null;
  return { left: left, top: top, right: right, bottom: bottom };
}

// Refuse to write into a different document than the one the job started on.
function _yobisAssertDoc(doc, expectedDocId) {
  if (expectedDocId === null || expectedDocId === undefined || expectedDocId === "") return;
  var actual = _yobisDocId(doc);
  if (String(expectedDocId) !== actual) {
    throw new Error("目标文档已切换或关闭，已停止置入以免写入错误的文档");
  }
}

// Refuse to place when the selection moved after the job started: a shifted
// selection would silently misalign the pasted pixels.
function _yobisAssertSelection(doc, expectedSelection) {
  var text = String(expectedSelection === null || expectedSelection === undefined ? "" : expectedSelection);
  if (!text) return;
  var parts = text.split(",");
  if (parts.length !== 4) return;
  var live = _yobisSelBounds(doc);
  if (!live) throw new Error("选区已取消，已停止置入");
  var tolerance = 1;
  if (Math.abs(live.left - Number(parts[0])) > tolerance ||
      Math.abs(live.top - Number(parts[1])) > tolerance ||
      Math.abs(live.right - Number(parts[2])) > tolerance ||
      Math.abs(live.bottom - Number(parts[3])) > tolerance) {
    throw new Error("选区在任务期间被修改，已停止置入以保持对齐；请重新框选后再生成");
  }
}

// Export a merged visible reference from a temporary duplicate; the source document is never changed.
// Some Photoshop builds pop the interactive "Save a Copy" dialog on saveAs().
// Defenses: suppress dialogs, never use asCopy, force RGB/8-bit before PNG,
// pick a writable folder and verify the file really landed.
function _yobisRefDir() {
  var candidates = [
    new Folder("C:/Users/Public/YobisCreator/out"),
    new Folder(Folder.temp + "/YobisCreator/out")
  ];
  for (var i = 0; i < candidates.length; i++) {
    var dir = candidates[i];
    try {
      if (!dir.exists && !dir.create()) continue;
      var probe = new File(dir.fsName + "/.yobis-write-test");
      if (probe.open("w")) {
        probe.write("ok");
        probe.close();
        probe.remove();
        return dir;
      }
    } catch (e) {}
  }
  return null;
}

function _yobisPrepareForPng(doc) {
  // PNG cannot hold CMYK / 16-bit / indexed data; convert only the throwaway copy.
  try {
    if (doc.mode !== DocumentMode.RGB) doc.changeMode(ChangeMode.RGB);
  } catch (e1) {}
  try {
    if (doc.bitsPerChannel !== BitsPerChannelType.EIGHT) doc.bitsPerChannel = BitsPerChannelType.EIGHT;
  } catch (e2) {}
}

function YOBIS_exportMergedReference(expectedDocId) {
  var oldUnits = app.preferences.rulerUnits;
  var oldDialogs = null;
  var source = null;
  var copy = null;
  var sourceId = "";
  try {
    if (app.documents.length === 0) throw new Error("请先在 Photoshop 里打开产品图片");
    app.preferences.rulerUnits = Units.PIXELS;
    try {
      oldDialogs = app.displayDialogs;
      app.displayDialogs = DialogModes.NO;
    } catch (eDialog) {}
    source = app.activeDocument;
    _yobisAssertDoc(source, expectedDocId);
    sourceId = _yobisDocId(source);
    copy = source.duplicate("YOBIS_reference_" + new Date().getTime(), false);
    app.activeDocument = copy;
    copy.flatten();
    _yobisPrepareForPng(copy);
    var dir = _yobisRefDir();
    if (dir === null) {
      throw new Error("无法写入临时参考图目录：请确认 C:/Users/Public 与系统临时目录可写");
    }
    var file = new File(dir.fsName + "/yobis-reference-" + new Date().getTime() + ".png");
    var options = new PNGSaveOptions();
    options.interlaced = false;
    // asCopy MUST be false: true makes some Photoshop builds show the interactive
    // "Save a Copy" dialog and block the panel until the user saves a file.
    copy.saveAs(file, options, false, Extension.LOWERCASE);
    if (!file.exists || file.length < 1024) {
      throw new Error("参考图导出失败（文件未写出）：请确认临时目录可写、磁盘空间充足");
    }
    copy.close(SaveOptions.DONOTSAVECHANGES);
    copy = null;
    app.activeDocument = source;
    return '{"ok":true,"docId":"' + _yobisEsc(sourceId) + '","path":"' + _yobisEsc(file.fsName) + '","width":' + Math.round(Number(source.width.as("px"))) +
      ',"height":' + Math.round(Number(source.height.as("px"))) + '}';
  } catch (err) {
    if (copy !== null) { try { copy.close(SaveOptions.DONOTSAVECHANGES); } catch (e1) {} }
    if (source !== null) { try { app.activeDocument = source; } catch (e2) {} }
    return _yobisFail(err.message);
  } finally {
    try { app.preferences.rulerUnits = oldUnits; } catch (e3) {}
    if (oldDialogs !== null) { try { app.displayDialogs = oldDialogs; } catch (e4) {} }
  }
}

// Open the generated image as its own unsaved document, never resize the source.
function YOBIS_openEnhanced(path, width, height) {
  var oldUnits = app.preferences.rulerUnits;
  var doc = null;
  try {
    width = Math.round(Number(width)); height = Math.round(Number(height));
    if (!(width >= 1 && height >= 1 && width <= 4096 && height <= 4096)) throw new Error("清晰化尺寸无效");
    var file = new File(path);
    if (!file.exists) throw new Error("找不到清晰化结果图片");
    app.preferences.rulerUnits = Units.PIXELS;
    doc = app.open(file);
    var output = doc.duplicate("YOBIS_Enhanced_" + width + "x" + height, false);
    doc.close(SaveOptions.DONOTSAVECHANGES);
    doc = output;
    app.activeDocument = output;
    output.resizeImage(UnitValue(width, "px"), UnitValue(height, "px"), null, ResampleMethod.BICUBIC);
    return '{"ok":true,"width":' + Math.round(Number(output.width.as("px"))) + ',"height":' + Math.round(Number(output.height.as("px"))) + '}';
  } catch (err) {
    return _yobisFail(err.message);
  } finally { app.preferences.rulerUnits = oldUnits; }
}

function YOBIS_docInfo() {
  var oldUnits = app.preferences.rulerUnits;
  try {
    if (app.documents.length === 0) return '{"ok":true,"hasDoc":false}';
    app.preferences.rulerUnits = Units.PIXELS;
    var doc = app.activeDocument;
    var info = '{"ok":true,"hasDoc":true,"docId":"' + _yobisEsc(_yobisDocId(doc)) + '","name":"' + _yobisEsc(doc.name) + '",';
    info += '"width":' + Number(doc.width.as("px")) + ',"height":' + Number(doc.height.as("px")) + ",";
    var sel = _yobisSelBounds(doc);
    var hasSel = sel !== null;
    var selLeft = 0, selTop = 0, selW = 0, selH = 0;
    if (hasSel) {
      selLeft = sel.left;
      selTop = sel.top;
      selW = sel.right - sel.left;
      selH = sel.bottom - sel.top;
    }
    info += '"hasSelection":' + hasSel + ',"selectionLeft":' + selLeft + ',"selectionTop":' + selTop +
      ',"selectionWidth":' + selW + ',"selectionHeight":' + selH + "}";
    return info;
  } catch (err) {
    return _yobisFail(err.message);
  } finally {
    app.preferences.rulerUnits = oldUnits;
  }
}

// 把拆分图层按画布坐标精确落位：图层图本身是裁剪过的，必须缩放到
// bounding_box 的宽高再平移到左上角，否则会整体错位。
function YOBIS_placeLayerAt(path, layerName, x, y, width, height, expectedDocId) {
  var oldUnits = app.preferences.rulerUnits;
  var srcDoc = null;
  var target = null;
  try {
    app.preferences.rulerUnits = Units.PIXELS;
    if (app.documents.length === 0) throw new Error("请先在 Photoshop 里打开一个文档");
    target = app.activeDocument;
    _yobisAssertDoc(target, expectedDocId);

    var file = new File(path);
    if (!file.exists) throw new Error("找不到要置入的图层图片");

    x = Math.round(Number(x));
    y = Math.round(Number(y));
    width = Math.round(Number(width));
    height = Math.round(Number(height));
    if (!(width >= 1 && height >= 1)) throw new Error("图层尺寸无效");

    srcDoc = app.open(file);
    var srcW = Number(srcDoc.width.as("px"));
    var srcH = Number(srcDoc.height.as("px"));
    if (Math.abs(srcW - width) >= 0.5 || Math.abs(srcH - height) >= 0.5) {
      srcDoc.resizeImage(UnitValue(width, "px"), UnitValue(height, "px"), null, ResampleMethod.BICUBIC);
    }
    var sourceLayer = srcDoc.activeLayer;
    var sourceBounds = sourceLayer.bounds;
    var sourceLeft = Number(sourceBounds[0].as("px"));
    var sourceTop = Number(sourceBounds[1].as("px"));

    sourceLayer.duplicate(target, ElementPlacement.PLACEATBEGINNING);
    app.activeDocument = target;
    var layer = target.activeLayer;
    var dupBounds = layer.bounds;
    layer.translate(
      x + sourceLeft - Number(dupBounds[0].as("px")),
      y + sourceTop - Number(dupBounds[1].as("px"))
    );
    srcDoc.close(SaveOptions.DONOTSAVECHANGES);
    srcDoc = null;
    layer.name = layerName || "YOBIS 图层";
    return '{"ok":true,"layer":"' + _yobisEsc(layer.name) + '"}';
  } catch (err) {
    if (srcDoc !== null) { try { srcDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (e) {} }
    return _yobisFail(err.message);
  } finally {
    app.preferences.rulerUnits = oldUnits;
  }
}

// 把一张图片作为新图层放进当前文档。
// mode: "canvas" 铺满画布；"selection" 贴合选区并按选区做蒙版（保留软边）。
// expectedDocId / expectedSelection 来自任务开始时的快照，用于拒绝写入被换掉的文档或改动过的选区。
function YOBIS_placeFile(path, layerName, mode, expectedDocId, expectedSelection) {
  var oldUnits = app.preferences.rulerUnits;
  var srcDoc = null;
  var target = null;
  try {
    app.preferences.rulerUnits = Units.PIXELS;

    // 这两种方式不依赖当前文档：一个新建画布，一个直接把图片作为独立文档打开。
    if (mode === "newdoc" || mode === "openfile") {
      var standalone = new File(path);
      if (!standalone.exists) throw new Error("找不到要置入的图片");
      srcDoc = app.open(standalone);
      var docW = Number(srcDoc.width.as("px"));
      var docH = Number(srcDoc.height.as("px"));
      var docRes = Number(srcDoc.resolution) || 72;
      var name = layerName || "YOBIS";

      if (mode === "openfile") {
        // 保持 srcDoc 打开：这就是“在新文件中打开”，不改尺寸、不加图层。
        var openedName = srcDoc.name;
        srcDoc = null;
        return '{"ok":true,"opened":true,"document":"' + _yobisEsc(openedName) +
          '","width":' + Math.round(docW) + ',"height":' + Math.round(docH) + '}';
      }

      // 文档名不能带路径分隔符等非法字符，否则 duplicate 会失败。
      var docName = String(name).replace(/[\\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").slice(0, 60);
      if (!docName || docName.replace(/\s/g, "") === "") docName = "YOBIS";

      // newdoc：直接把打开的文件复制成新文档——图就在里面，尺寸与比例天然一致。
      // 早期实现是「新建空文档 + 跨文档复制图层」，跨文档 duplicate 在部分版本会静默失败，
      // 结果就是只建出一个空文档；复制文档没有这个问题。
      var created = srcDoc.duplicate(docName);
      srcDoc.close(SaveOptions.DONOTSAVECHANGES);
      srcDoc = null;
      app.activeDocument = created;
      // 重命名与解锁都不该让整个流程失败：失败也要先把图交给用户。
      try { created.activeLayer.name = name; } catch (eRename) {}
      try { if (created.activeLayer.isBackgroundLayer) created.activeLayer.isBackgroundLayer = false; } catch (eUnlock) {}
      return '{"ok":true,"newDocument":true,"document":"' + _yobisEsc(created.name) +
        '","layer":"' + _yobisEsc(created.activeLayer.name) + '","width":' +
        Math.round(Number(created.width.as("px"))) + ',"height":' +
        Math.round(Number(created.height.as("px"))) + ',"aligned":true}';
    }

    if (app.documents.length === 0) throw new Error("请先在 Photoshop 里打开一个文档");

    target = app.activeDocument;
    _yobisAssertDoc(target, expectedDocId);

    var bounds = null;
    var selRect = null;
    if (mode === "selection") {
      selRect = _yobisSelBounds(target);
      if (!selRect) throw new Error("当前没有选区，请先框选区域");
      _yobisAssertSelection(target, expectedSelection);
      bounds = [
        UnitValue(selRect.left, "px"),
        UnitValue(selRect.top, "px"),
        UnitValue(selRect.right, "px"),
        UnitValue(selRect.bottom, "px")
      ];
    }

    var file = new File(path);
    if (!file.exists) throw new Error("找不到要置入的图片");

    var left = 0, top = 0, right = Number(target.width.as("px")), bottom = Number(target.height.as("px"));
    if (bounds) {
      left = Number(bounds[0].as("px"));
      top = Number(bounds[1].as("px"));
      right = Number(bounds[2].as("px"));
      bottom = Number(bounds[3].as("px"));
    }
    var targetW = right - left;
    var targetH = bottom - top;
    if (targetW <= 0 || targetH <= 0) throw new Error("目标区域尺寸无效");

    // Copy the full source canvas, not its non-transparent layer bounds. This
    // preserves transparent margins and exact element offsets on canvas mode.
    srcDoc = app.open(file);
    var srcW = Number(srcDoc.width.as("px"));
    var srcH = Number(srcDoc.height.as("px"));
    if (Math.abs(srcW - targetW) >= 0.5 || Math.abs(srcH - targetH) >= 0.5) {
      srcDoc.resizeImage(UnitValue(targetW, "px"), UnitValue(targetH, "px"), null, ResampleMethod.BICUBIC);
    }
    var sourceLayer = srcDoc.activeLayer;
    var sourceBounds = sourceLayer.bounds;
    var sourceLeft = Number(sourceBounds[0].as("px"));
    var sourceTop = Number(sourceBounds[1].as("px"));
    if (!bounds) {
      sourceLayer.duplicate(target, ElementPlacement.PLACEATBEGINNING);
      app.activeDocument = target;
      var layer = target.activeLayer;
      var duplicateBounds = layer.bounds;
      layer.translate(sourceLeft - Number(duplicateBounds[0].as("px")), sourceTop - Number(duplicateBounds[1].as("px")));
      srcDoc.close(SaveOptions.DONOTSAVECHANGES);
      srcDoc = null;
      layer.name = layerName || "YOBIS";
      try { target.selection.deselect(); } catch (e3) {}
      return '{"ok":true,"layer":"' + _yobisEsc(layer.name) + '","masked":false,"width":' + Math.round(targetW) + ',"height":' + Math.round(targetH) + ',"aligned":true}';
    }

    srcDoc.selection.selectAll();
    srcDoc.selection.copy();
    srcDoc.close(SaveOptions.DONOTSAVECHANGES);
    srcDoc = null;
    app.activeDocument = target;
    var layer = target.paste();
    if (layer === null || layer === undefined) throw new Error("粘贴失败，请确认文档未锁定");
    layer.name = layerName || "YOBIS";

    var pastedBounds = layer.bounds;
    var pastedLeft = Number(pastedBounds[0].as("px"));
    var pastedTop = Number(pastedBounds[1].as("px"));
    var pastedRight = Number(pastedBounds[2].as("px"));
    var pastedBottom = Number(pastedBounds[3].as("px"));
    var pastedW = pastedRight - pastedLeft;
    var pastedH = pastedBottom - pastedTop;
    if (pastedW > 0 && pastedH > 0) {
      // Source canvas was already resized above: only compensate for paste's
      // centering, retaining the original non-transparent content offset.
      layer.translate(left + sourceLeft - pastedLeft, top + sourceTop - pastedTop);
    } else {
      throw new Error("无法读取生成图层边界，已停止以免错位");
    }

    var masked = false;
    if (bounds) {
      // 用当前选区生成“显示选区”图层蒙版，保留软边
      var desc = new ActionDescriptor();
      var ref = new ActionReference();
      ref.putClass(charIDToTypeID("Chnl"));
      desc.putReference(charIDToTypeID("Nw  "), ref);
      var ref2 = new ActionReference();
      ref2.putEnumerated(charIDToTypeID("Chnl"), charIDToTypeID("Chnl"), charIDToTypeID("Msk "));
      desc.putReference(charIDToTypeID("At  "), ref2);
      desc.putEnumerated(charIDToTypeID("Usng"), charIDToTypeID("UsrM"), charIDToTypeID("RvlS"));
      executeAction(charIDToTypeID("Mk  "), desc, DialogModes.NO);
      masked = true;
      target.selection.deselect();
    } else {
      try { target.selection.deselect(); } catch (e3) {}
    }

    return '{"ok":true,"layer":"' + _yobisEsc(layer.name) + '","masked":' + masked +
      ',"width":' + Math.round(targetW) + ',"height":' + Math.round(targetH) + "}";
  } catch (err) {
    if (srcDoc !== null) {
      try { srcDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (e4) {}
    }
    return _yobisFail(err.message);
  } finally {
    app.preferences.rulerUnits = oldUnits;
  }
}
