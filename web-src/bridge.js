/* PDF 工具：把 PDF.js 檢視器接上桌面功能（開檔、存檔）並加上工具面板。
 * 這支程式在 viewer.mjs 之前載入。 */
(() => {
  "use strict";

  const T = window.__TAURI__;
  const isTauri = !!T;
  const isMac = /Mac/i.test(navigator.platform);
  const invoke = (cmd, args, opts) => T.core.invoke(cmd, args, opts);
  const { PDFDocument, degrees, rgb } = window.PDFLib;

  // ---------- 狀態 ----------
  const state = {
    path: null, // 目前檔案的完整路徑（桌面版）
    name: "document.pdf",
    textEdits: [], // 改字/加字的內容 {id,page,rect:[x1,y1,x2,y2],text,size,color,bold,cover}
    textMode: false,
    dirtyByUs: false, // 頁面整理/OCR 等工具改過，但還沒存檔
  };
  let app; // PDFViewerApplication

  // ---------- PDF.js 啟動設定 ----------
  document.addEventListener("webviewerloaded", () => {
    const o = window.PDFViewerApplicationOptions;
    o.set("defaultUrl", "");
    o.set("disablePreferences", true);
    o.set("localeProperties", { lang: navigator.language?.startsWith("zh-CN") ? "zh-CN" : "zh-TW" });
    o.set("enableSignatureEditor", true);
    o.set("enableHighlightFloatingButton", true);
    o.set("enableComment", true);
    o.set("historyUpdateUrl", false);
    o.set("disableHistory", true);
  });

  // macOS 的內建瀏覽器元件不支援網頁列印，改成用「預覽程式」開啟後列印
  if (isTauri && isMac) {
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key?.toLowerCase() === "p" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          printViaSystem();
        }
      },
      true
    );
  }

  // ---------- 小工具 ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const h = (tag, attrs = {}, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") el.className = v;
      else if (k === "style") el.style.cssText = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, "");
      else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : String(kid));
    return el;
  };
  const baseName = (p) => p.split(/[\\/]/).pop();
  const dirName = (p) => p.slice(0, Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")));
  const sep = (p) => (p.includes("\\") ? "\\" : "/");
  const stem = (n) => n.replace(/\.[^.]+$/, "");
  const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB");

  function toast(msg, ms = 3000) {
    let t = $("#ptToast");
    if (!t) document.body.append((t = h("div", { id: "ptToast" })));
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(t._timer);
    if (ms) t._timer = setTimeout(() => t.classList.remove("show"), ms);
  }

  async function alertMsg(msg, title = "PDF 工具") {
    if (isTauri) await T.dialog.message(msg, { title });
    else alert(msg);
  }
  async function confirmMsg(msg, title = "PDF 工具") {
    if (isTauri) return T.dialog.ask(msg, { title, kind: "warning" });
    return confirm(msg);
  }

  // 忙碌遮罩
  function busy(msg) {
    let b = $("#ptBusy");
    if (!b) document.body.append((b = h("div", { id: "ptBusy" }, h("div", { class: "ptBusyBox" }, h("div", { class: "ptSpinner" }), h("div", { class: "ptBusyMsg" })))));
    if (msg === false) {
      b.classList.remove("show");
      return;
    }
    $(".ptBusyMsg", b).textContent = msg;
    b.classList.add("show");
  }

  // ---------- 檔案讀寫（桌面版用 Tauri，瀏覽器測試時用替代方式） ----------
  async function readBytes(path) {
    const buf = await invoke("read_file", { path });
    return new Uint8Array(buf);
  }
  async function writeBytes(path, bytes) {
    await invoke("write_file", bytes, { headers: { "x-path": encodeURIComponent(path) } });
  }

  function browserPick(accept, multiple) {
    return new Promise((resolve) => {
      const inp = h("input", { type: "file", accept, multiple, style: "display:none" });
      inp.onchange = async () => {
        const out = [];
        for (const f of inp.files) out.push({ path: null, name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
        inp.remove();
        resolve(out);
      };
      document.body.append(inp);
      inp.click();
    });
  }

  /** 選檔案，回傳 [{path,name,bytes}] */
  async function pickFiles({ multiple = false, kind = "pdf" } = {}) {
    const exts = kind === "pdf" ? ["pdf"] : ["jpg", "jpeg", "png", "webp", "bmp", "gif"];
    if (!isTauri) return browserPick(exts.map((e) => "." + e).join(","), multiple);
    let res = await T.dialog.open({
      multiple,
      filters: [{ name: kind === "pdf" ? "PDF 文件" : "圖片", extensions: exts }],
    });
    if (!res) return [];
    if (!Array.isArray(res)) res = [res];
    const out = [];
    for (const path of res) out.push({ path, name: baseName(path), bytes: await readBytes(path) });
    return out;
  }

  /** 存檔。回傳存檔路徑（瀏覽器版回傳 null 但仍會下載） */
  async function saveAs(bytes, defaultName, ext = "pdf") {
    if (!isTauri) {
      const a = h("a", { href: URL.createObjectURL(new Blob([bytes])), download: defaultName });
      document.body.append(a);
      a.click();
      a.remove();
      return "(download)";
    }
    const defaultPath = state.path ? dirName(state.path) + sep(state.path) + defaultName : defaultName;
    const path = await T.dialog.save({
      defaultPath,
      filters: [{ name: ext === "pdf" ? "PDF 文件" : ext.toUpperCase(), extensions: [ext] }],
    });
    if (!path) return null;
    await writeBytes(path, bytes);
    return path;
  }

  async function pickFolder() {
    if (!isTauri) return "(download)";
    return T.dialog.open({ directory: true, defaultPath: state.path ? dirName(state.path) : undefined });
  }

  async function setTitle(name) {
    const title = name ? `${name} - PDF 工具` : "PDF 工具";
    document.title = title;
    if (isTauri) {
      try {
        await T.window.getCurrentWindow().setTitle(title);
      } catch {}
    }
  }

  // ---------- 開啟 / 儲存 ----------
  async function loadBytes(bytes, name, path = null, keepPage = false) {
    const page = keepPage ? app.page : 1;
    state.path = path;
    state.name = name || "document.pdf";
    state.textEdits = [];
    state.dirtyByUs = false;
    renderAllTextEdits();
    await app.open({ data: bytes.slice(), filename: state.name });
    if (keepPage) {
      await app.pdfViewer.pagesPromise?.catch(() => {});
      app.page = Math.min(page, app.pagesCount);
    }
    setTitle(state.name);
  }

  async function openFileDialog() {
    if (!(await confirmDiscard())) return;
    const files = await pickFiles();
    if (files[0]) await loadBytes(files[0].bytes, files[0].name, files[0].path);
  }

  async function openPath(path) {
    try {
      await loadBytes(await readBytes(path), baseName(path), path);
    } catch (e) {
      alertMsg("無法開啟檔案：\n" + e);
    }
  }

  function isDirty() {
    return !!app?.pdfDocument && (state.dirtyByUs || state.textEdits.length > 0 || app.pdfDocument.annotationStorage.size > 0);
  }

  async function confirmDiscard() {
    if (!isDirty()) return true;
    return confirmMsg("目前的檔案有修改還沒儲存，確定要放棄嗎？");
  }

  /** 取得「目前畫面上的 PDF」：包含註解、簽名、填表、改字 */
  async function getCurrentBytes() {
    if (!app.pdfDocument) throw new Error("請先開啟 PDF");
    app.pdfViewer._layerProperties?.annotationEditorUIManager?.endCurrentEditing?.();
    let bytes = await app.pdfDocument.saveDocument();
    if (state.textEdits.length) bytes = await applyTextEdits(bytes, state.textEdits);
    return bytes;
  }

  async function saveCurrent() {
    if (!app.pdfDocument) return;
    try {
      busy("正在儲存…");
      const bytes = await getCurrentBytes();
      busy(false);
      const path = await saveAs(bytes, state.name);
      if (!path) return;
      if (isTauri) {
        // 重新載入存好的檔案，讓畫面跟檔案一致
        await loadBytes(bytes, baseName(path), path, true);
        toast("已儲存：" + baseName(path));
      }
    } catch (e) {
      busy(false);
      console.error(e);
      alertMsg("儲存失敗：\n" + (e.message || e));
    }
  }

  async function printViaSystem() {
    if (!app?.pdfDocument) return;
    try {
      busy("準備列印…");
      const bytes = await getCurrentBytes();
      const tmp = await invoke("temp_path", { name: "列印-" + state.name });
      await writeBytes(tmp, bytes);
      await invoke("open_with_system", { path: tmp });
      toast("已用「預覽程式」開啟，請按 ⌘P 列印", 5000);
    } catch (e) {
      alertMsg("列印失敗：" + e);
    } finally {
      busy(false);
    }
  }

  // =========================================================
  // 改字 / 加文字
  // =========================================================
  const FONT_STACK = '"Microsoft JhengHei","微軟正黑體","PingFang TC","Heiti TC","Noto Sans CJK TC","Noto Sans TC",sans-serif';

  function wrapLines(ctx, text, maxWidth) {
    const lines = [];
    for (const para of text.split("\n")) {
      let line = "";
      // 英文以單字為單位、中文以字為單位換行
      const tokens = para.match(/[A-Za-z0-9.,;:!?'"()\-]+\s*|\s+|./gu) || [""];
      for (const tk of tokens) {
        if (ctx.measureText(line + tk).width > maxWidth && line) {
          lines.push(line.trimEnd());
          line = tk.trimStart();
        } else line += tk;
      }
      lines.push(line);
    }
    return lines;
  }

  /** 把文字畫成高解析度圖片（任何字型、中文都不會變亂碼） */
  function renderTextPng(edit, wPt, hPt) {
    const k = 4; // 每 pt 4 像素 ≈ 288 dpi
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.ceil(wPt * k));
    c.height = Math.max(1, Math.ceil(hPt * k));
    const ctx = c.getContext("2d");
    ctx.font = `${edit.bold ? "bold " : ""}${edit.size * k}px ${FONT_STACK}`;
    ctx.fillStyle = edit.color;
    ctx.textBaseline = "top";
    const lh = edit.size * 1.25 * k;
    const pad = 1 * k;
    wrapLines(ctx, edit.text, c.width - pad * 2).forEach((ln, i) => ctx.fillText(ln, pad, pad + i * lh + edit.size * 0.1 * k));
    return new Promise((r) => c.toBlob(async (b) => r(new Uint8Array(await b.arrayBuffer())), "image/png"));
  }

  async function applyTextEdits(bytes, edits) {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const pages = doc.getPages();
    for (const e of edits) {
      const page = pages[e.page];
      if (!page) continue;
      const [x1, y1, x2, y2] = e.rect;
      const w = x2 - x1,
        hh = y2 - y1;
      if (e.cover) page.drawRectangle({ x: x1, y: y1, width: w, height: hh, color: rgb(1, 1, 1) });
      if (e.text.trim()) {
        const img = await doc.embedPng(await renderTextPng(e, w, hh));
        page.drawImage(img, { x: x1, y: y1, width: w, height: hh });
      }
    }
    return doc.save();
  }

  function pageViewOf(index) {
    return app.pdfViewer.getPageView(index);
  }

  function renderTextEditsOnPage(pageIndex) {
    const pv = pageViewOf(pageIndex);
    if (!pv?.div) return;
    pv.div.querySelectorAll(".ptEdit").forEach((n) => n.remove());
    const vp = pv.viewport;
    for (const e of state.textEdits.filter((x) => x.page === pageIndex)) {
      const [ax, ay] = vp.convertToViewportPoint(e.rect[0], e.rect[1]);
      const [bx, by] = vp.convertToViewportPoint(e.rect[2], e.rect[3]);
      const el = h("div", {
        class: "ptEdit" + (e.cover ? " cover" : ""),
        title: "點一下可修改或刪除",
        style: `left:${Math.min(ax, bx)}px;top:${Math.min(ay, by)}px;width:${Math.abs(bx - ax)}px;height:${Math.abs(by - ay)}px;` + `font:${e.bold ? "bold " : ""}${e.size * vp.scale}px/1.25 ${FONT_STACK};color:${e.color};padding:${vp.scale}px;`,
      });
      el.textContent = e.text;
      el.addEventListener("pointerdown", (ev) => ev.stopPropagation());
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openTextEditor(e);
      });
      pv.div.append(el);
    }
  }
  function renderAllTextEdits() {
    if (!app?.pdfViewer) return;
    for (let i = 0; i < app.pagesCount; i++) renderTextEditsOnPage(i);
  }

  /** 抓框框裡原本的文字，當作預設內容 */
  async function textInRect(pageIndex, rect) {
    const page = await app.pdfDocument.getPage(pageIndex + 1);
    const tc = await page.getTextContent();
    const [x1, y1, x2, y2] = rect;
    const items = [];
    for (const it of tc.items) {
      if (!it.str) continue;
      const [, , c, d, x, y] = it.transform;
      const size = Math.hypot(c, d) || it.height || 10;
      const cx = x + it.width / 2,
        cy = y + size / 3;
      if (cx >= x1 && cx <= x2 && cy >= y1 && cy <= y2) items.push({ str: it.str, x, y, size, eol: it.hasEOL });
    }
    if (!items.length) return { text: "", size: 12 };
    items.sort((a, b) => b.y - a.y || a.x - b.x);
    let text = "",
      lastY = null;
    for (const it of items) {
      if (lastY !== null && Math.abs(it.y - lastY) > it.size * 0.5) text += "\n";
      text += it.str;
      lastY = it.y;
    }
    const sizes = items.map((i) => i.size).sort((a, b) => a - b);
    return { text, size: Math.round(sizes[sizes.length >> 1] * 2) / 2 };
  }

  function setTextMode(on) {
    state.textMode = on;
    document.body.classList.toggle("ptTextMode", on);
    $("#ptTextModeBtn")?.classList.toggle("toggled", on);
    if (on) {
      try {
        app.pdfViewer.annotationEditorMode = { mode: 0 };
      } catch {}
      toast("改字模式：在頁面上拖曳出一個框，就能輸入文字（按 Esc 離開）", 5000);
    }
  }

  // 拖曳畫框
  function installTextModeHandlers() {
    const container = $("#viewerContainer");
    let drag = null;
    container.addEventListener(
      "pointerdown",
      (ev) => {
        if (!state.textMode || ev.button !== 0) return;
        const pageDiv = ev.target.closest?.(".page");
        if (!pageDiv) return;
        ev.preventDefault();
        ev.stopPropagation();
        const idx = Number(pageDiv.dataset.pageNumber) - 1;
        const r = pageDiv.getBoundingClientRect();
        const box = h("div", { class: "ptDragBox" });
        pageDiv.append(box);
        drag = { idx, pageDiv, r, x0: ev.clientX - r.left, y0: ev.clientY - r.top, box };
        container.setPointerCapture(ev.pointerId);
      },
      true
    );
    container.addEventListener("pointermove", (ev) => {
      if (!drag) return;
      const x = ev.clientX - drag.r.left,
        y = ev.clientY - drag.r.top;
      Object.assign(drag.box.style, {
        left: Math.min(x, drag.x0) + "px",
        top: Math.min(y, drag.y0) + "px",
        width: Math.abs(x - drag.x0) + "px",
        height: Math.abs(y - drag.y0) + "px",
      });
    });
    container.addEventListener("pointerup", async (ev) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      d.box.remove();
      let x = ev.clientX - d.r.left,
        y = ev.clientY - d.r.top;
      // 只點一下：給一個預設大小的框
      if (Math.abs(x - d.x0) < 6 && Math.abs(y - d.y0) < 6) {
        x = d.x0 + 200;
        y = d.y0 + 30;
      }
      const vp = pageViewOf(d.idx).viewport;
      const [ax, ay] = vp.convertToPdfPoint(Math.min(x, d.x0), Math.min(y, d.y0));
      const [bx, by] = vp.convertToPdfPoint(Math.max(x, d.x0), Math.max(y, d.y0));
      const rect = [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
      const found = await textInRect(d.idx, rect);
      openTextEditor({ id: null, page: d.idx, rect, text: found.text, size: found.size || 12, color: "#000000", bold: false, cover: !!found.text });
    });
    window.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && state.textMode && !$("#ptModal.show")) setTextMode(false);
    });
  }

  function openTextEditor(edit) {
    const isNew = !edit.id;
    const ta = h("textarea", { rows: 5, class: "ptTextarea" });
    ta.value = edit.text;
    const size = h("input", { type: "number", min: 4, max: 200, step: 0.5, value: edit.size, style: "width:70px" });
    const color = h("input", { type: "color", value: edit.color });
    const bold = h("input", { type: "checkbox", checked: edit.bold });
    const cover = h("input", { type: "checkbox", checked: edit.cover });
    const body = h(
      "div",
      {},
      h("p", { class: "ptHint" }, edit.text && isNew ? "已自動帶入框內原本的文字，直接修改即可。" : "輸入要放在這個位置的文字。"),
      ta,
      h(
        "div",
        { class: "ptRow" },
        h("label", {}, "字級 ", size, " pt"),
        h("label", {}, "顏色 ", color),
        h("label", {}, bold, " 粗體"),
        h("label", {}, cover, " 用白底蓋掉原本內容")
      )
    );
    const buttons = [
      !isNew && {
        label: "刪除",
        cls: "danger",
        fn: () => {
          state.textEdits = state.textEdits.filter((x) => x.id !== edit.id);
          renderTextEditsOnPage(edit.page);
          return true;
        },
      },
      { label: "取消", fn: () => true },
      {
        label: isNew ? "加入" : "更新",
        cls: "primary",
        fn: () => {
          Object.assign(edit, { text: ta.value, size: Number(size.value) || 12, color: color.value, bold: bold.checked, cover: cover.checked });
          if (isNew) {
            edit.id = Date.now() + Math.random();
            state.textEdits.push(edit);
          }
          renderTextEditsOnPage(edit.page);
          return true;
        },
      },
    ].filter(Boolean);
    showModal(isNew ? "加入文字" : "修改文字", body, buttons);
    setTimeout(() => ta.focus(), 50);
  }

  // =========================================================
  // 對話框
  // =========================================================
  function showModal(title, body, buttons = [{ label: "關閉", fn: () => true }], wide = false) {
    let m = $("#ptModal");
    if (!m) document.body.append((m = h("div", { id: "ptModal" })));
    m.innerHTML = "";
    const close = () => m.classList.remove("show");
    const foot = h("div", { class: "ptModalFoot" });
    for (const b of buttons) {
      const btn = h("button", { class: "ptBtn " + (b.cls || "") }, b.label);
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          if ((await b.fn(btn)) !== false) close();
        } finally {
          btn.disabled = false;
        }
      };
      foot.append(btn);
    }
    m.append(h("div", { class: "ptModalBox" + (wide ? " wide" : "") }, h("div", { class: "ptModalHead" }, h("span", {}, title), h("button", { class: "ptClose", onclick: close, title: "關閉" }, "×")), h("div", { class: "ptModalBody" }, body), foot));
    m.classList.add("show");
    m.onkeydown = (e) => e.key === "Escape" && close();
    return { close, el: m };
  }

  function needDoc() {
    if (!app.pdfDocument) {
      alertMsg("請先開啟一個 PDF");
      return false;
    }
    return true;
  }

  /** 解析 "1-3, 5, 8-" 成 0 起算頁碼陣列 */
  function parseRanges(spec, total) {
    const out = [];
    for (let part of spec.replace(/，/g, ",").split(",")) {
      part = part.trim();
      if (!part) continue;
      const m = part.match(/^(\d*)\s*[-~]\s*(\d*)$/);
      if (m) {
        const a = m[1] ? +m[1] : 1,
          b = m[2] ? +m[2] : total;
        for (let i = a; i <= Math.min(b, total); i++) out.push(i - 1);
      } else if (/^\d+$/.test(part) && +part >= 1 && +part <= total) out.push(+part - 1);
      else throw new Error("看不懂頁碼：" + part);
    }
    return out;
  }

  async function thumbnail(pdfDoc, pageNo, maxW = 130) {
    const page = await pdfDoc.getPage(pageNo);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: maxW / vp1.width });
    const c = h("canvas");
    c.width = vp.width;
    c.height = vp.height;
    await page.render({ canvasContext: c.getContext("2d"), viewport: vp, canvas: c }).promise;
    return c;
  }

  // =========================================================
  // 工具 1：合併 PDF
  // =========================================================
  async function toolMerge() {
    const items = [];
    if (app.pdfDocument) items.push({ name: "（目前開啟）" + state.name, current: true });
    const list = h("ol", { class: "ptList" });
    const redraw = () => {
      list.innerHTML = "";
      items.forEach((it, i) => {
        list.append(
          h(
            "li",
            {},
            h("span", { class: "ptGrow" }, it.name),
            h("button", { class: "ptMini", title: "上移", onclick: () => i > 0 && (items.splice(i - 1, 0, items.splice(i, 1)[0]), redraw()) }, "↑"),
            h("button", { class: "ptMini", title: "下移", onclick: () => i < items.length - 1 && (items.splice(i + 1, 0, items.splice(i, 1)[0]), redraw()) }, "↓"),
            h("button", { class: "ptMini", title: "移除", onclick: () => (items.splice(i, 1), redraw()) }, "✕")
          )
        );
      });
      if (!items.length) list.append(h("li", { class: "ptHint" }, "還沒有檔案"));
    };
    redraw();
    const add = h("button", { class: "ptBtn" }, "＋ 加入 PDF 檔案…");
    add.onclick = async () => {
      for (const f of await pickFiles({ multiple: true })) items.push(f);
      redraw();
    };
    showModal("合併 PDF", h("div", {}, h("p", { class: "ptHint" }, "依照清單順序合併成一個檔案。"), list, add), [
      { label: "取消", fn: () => true },
      {
        label: "合併並存檔",
        cls: "primary",
        fn: async () => {
          if (items.length < 2) return alertMsg("請至少加入兩個檔案"), false;
          try {
            busy("合併中…");
            const out = await PDFDocument.create();
            for (const it of items) {
              const bytes = it.current ? await getCurrentBytes() : it.bytes;
              const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
              (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p));
            }
            const bytes = await out.save();
            busy(false);
            const path = await saveAs(bytes, "合併.pdf");
            if (path && isTauri) await loadBytes(bytes, baseName(path), path);
          } catch (e) {
            busy(false);
            alertMsg("合併失敗：" + e.message);
            return false;
          }
        },
      },
    ]);
  }

  // =========================================================
  // 工具 2：頁面整理（旋轉、刪除、排序、擷取、插入）
  // =========================================================
  async function toolPages() {
    if (!needDoc()) return;
    busy("讀取頁面…");
    let srcBytes;
    try {
      srcBytes = await getCurrentBytes();
    } catch (e) {
      busy(false);
      return alertMsg(e.message);
    }
    // 每個項目：來源檔(0=目前)、頁碼、旋轉
    const sources = [srcBytes];
    const pdfjsDocs = [app.pdfDocument];
    let cards = [];
    for (let i = 0; i < app.pagesCount; i++) cards.push({ src: 0, idx: i, rot: 0, sel: false });
    busy(false);

    const grid = h("div", { class: "ptGrid" });
    const thumbCache = new Map();
    let dragFrom = null;
    const redraw = async () => {
      grid.innerHTML = "";
      cards.forEach((c, i) => {
        const key = c.src + ":" + c.idx;
        const holder = h("div", { class: "ptThumb" });
        const card = h(
          "div",
          { class: "ptCard" + (c.sel ? " sel" : ""), draggable: "true" },
          holder,
          h(
            "div",
            { class: "ptCardBar" },
            h("input", { type: "checkbox", checked: c.sel, onchange: (e) => ((c.sel = e.target.checked), card.classList.toggle("sel", c.sel)) }),
            h("span", { class: "ptGrow" }, String(i + 1)),
            h("button", { class: "ptMini", title: "向左轉", onclick: () => ((c.rot = (c.rot + 270) % 360), (holder.style.transform = `rotate(${c.rot}deg)`)) }, "⟲"),
            h("button", { class: "ptMini", title: "向右轉", onclick: () => ((c.rot = (c.rot + 90) % 360), (holder.style.transform = `rotate(${c.rot}deg)`)) }, "⟳"),
            h("button", { class: "ptMini", title: "刪除此頁", onclick: () => (cards.splice(i, 1), redraw()) }, "🗑")
          )
        );
        holder.style.transform = `rotate(${c.rot}deg)`;
        card.addEventListener("dragstart", () => (dragFrom = i));
        card.addEventListener("dragover", (e) => e.preventDefault());
        card.addEventListener("drop", (e) => {
          e.preventDefault();
          if (dragFrom == null || dragFrom === i) return;
          cards.splice(i, 0, cards.splice(dragFrom, 1)[0]);
          dragFrom = null;
          redraw();
        });
        grid.append(card);
        (thumbCache.get(key) ? Promise.resolve(thumbCache.get(key)) : thumbnail(pdfjsDocs[c.src], c.idx + 1).then((cv) => (thumbCache.set(key, cv), cv))).then((cv) => {
          const clone = h("canvas");
          clone.width = cv.width;
          clone.height = cv.height;
          clone.getContext("2d").drawImage(cv, 0, 0);
          holder.append(clone);
        });
      });
    };
    redraw();

    const build = async (subset) => {
      const out = await PDFDocument.create();
      const loaded = await Promise.all(sources.map((b) => PDFDocument.load(b, { ignoreEncryption: true })));
      for (const c of subset) {
        const [p] = await out.copyPages(loaded[c.src], [c.idx]);
        p.setRotation(degrees((p.getRotation().angle + c.rot) % 360));
        out.addPage(p);
      }
      return out.save();
    };
    const selectAll = h("button", { class: "ptBtn" }, "全選 / 全不選");
    selectAll.onclick = () => {
      const v = !cards.every((c) => c.sel);
      cards.forEach((c) => (c.sel = v));
      redraw();
    };
    const rotSel = (deg) => () => {
      cards.forEach((c) => c.sel && (c.rot = (c.rot + deg) % 360));
      redraw();
    };
    const delSel = h("button", { class: "ptBtn" }, "刪除所選");
    delSel.onclick = () => {
      cards = cards.filter((c) => !c.sel);
      redraw();
    };
    const insert = h("button", { class: "ptBtn" }, "＋ 插入其他 PDF 的頁面");
    insert.onclick = async () => {
      for (const f of await pickFiles({ multiple: true })) {
        const s = sources.length;
        sources.push(f.bytes);
        const d = await window.pdfjsLib.getDocument({ data: f.bytes.slice() }).promise;
        pdfjsDocs.push(d);
        for (let i = 0; i < d.numPages; i++) cards.push({ src: s, idx: i, rot: 0, sel: false });
      }
      redraw();
    };
    const body = h(
      "div",
      {},
      h("p", { class: "ptHint" }, "拖曳縮圖可以調整順序；勾選後可批次旋轉、刪除或擷取成新檔。"),
      h("div", { class: "ptRow" }, selectAll, h("button", { class: "ptBtn", onclick: rotSel(270) }, "所選向左轉"), h("button", { class: "ptBtn", onclick: rotSel(90) }, "所選向右轉"), delSel, insert),
      grid
    );
    showModal(
      "頁面整理",
      body,
      [
        { label: "取消", fn: () => true },
        {
          label: "擷取所選頁成新檔…",
          fn: async () => {
            const sel = cards.filter((c) => c.sel);
            if (!sel.length) return alertMsg("請先勾選要擷取的頁面"), false;
            busy("處理中…");
            const bytes = await build(sel);
            busy(false);
            await saveAs(bytes, stem(state.name) + "_擷取.pdf");
            return false;
          },
        },
        {
          label: "套用變更",
          cls: "primary",
          fn: async () => {
            if (!cards.length) return alertMsg("至少要保留一頁"), false;
            busy("處理中…");
            const bytes = await build(cards);
            busy(false);
            const { path, name } = state;
            await loadBytes(bytes, name, path);
            state.dirtyByUs = true;
            toast("已套用，記得按「儲存」");
          },
        },
      ],
      true
    );
  }

  // =========================================================
  // 工具 3：分割
  // =========================================================
  async function toolSplit() {
    if (!needDoc()) return;
    const total = app.pagesCount;
    const mode = h("select", {}, h("option", { value: "each" }, "每一頁存成一個檔案"), h("option", { value: "n" }, "每 N 頁一個檔案"), h("option", { value: "ranges" }, "自訂範圍（每組一個檔案）"));
    const n = h("input", { type: "number", min: 1, value: 2, style: "width:70px" });
    const ranges = h("input", { type: "text", placeholder: "例：1-3; 4-6; 7-", style: "width:260px" });
    const nRow = h("div", { class: "ptRow" }, "每 ", n, " 頁");
    const rRow = h("div", { class: "ptRow" }, ranges, h("span", { class: "ptHint" }, "用分號隔開每個檔案"));
    const upd = () => {
      nRow.style.display = mode.value === "n" ? "" : "none";
      rRow.style.display = mode.value === "ranges" ? "" : "none";
    };
    mode.onchange = upd;
    upd();
    showModal("分割 PDF", h("div", {}, h("p", { class: "ptHint" }, `目前檔案共 ${total} 頁。`), h("div", { class: "ptRow" }, mode), nRow, rRow), [
      { label: "取消", fn: () => true },
      {
        label: "選擇存放資料夾並分割",
        cls: "primary",
        fn: async () => {
          let groups = [];
          try {
            if (mode.value === "each") groups = [...Array(total).keys()].map((i) => [i]);
            else if (mode.value === "n") {
              const k = Math.max(1, +n.value || 1);
              for (let i = 0; i < total; i += k) groups.push([...Array(Math.min(k, total - i)).keys()].map((j) => i + j));
            } else
              groups = ranges.value
                .split(/[;；\n]/)
                .map((s) => s.trim())
                .filter(Boolean)
                .map((s) => parseRanges(s, total));
          } catch (e) {
            return alertMsg(e.message), false;
          }
          groups = groups.filter((g) => g.length);
          if (!groups.length) return alertMsg("沒有可分割的頁面"), false;
          const folder = await pickFolder();
          if (!folder) return false;
          try {
            busy("分割中…");
            const src = await PDFDocument.load(await getCurrentBytes(), { ignoreEncryption: true });
            const base = stem(state.name);
            for (let gi = 0; gi < groups.length; gi++) {
              const g = groups[gi];
              const out = await PDFDocument.create();
              (await out.copyPages(src, g)).forEach((p) => out.addPage(p));
              const label = g.length === 1 ? `第${g[0] + 1}頁` : `第${g[0] + 1}-${g[g.length - 1] + 1}頁`;
              const fname = `${base}_${label}.pdf`;
              const bytes = await out.save();
              if (isTauri) await writeBytes(folder + sep(folder) + fname, bytes);
              else await saveAs(bytes, fname);
            }
            busy(false);
            toast(`完成，共 ${groups.length} 個檔案`);
            if (isTauri) invoke("open_with_system", { path: folder }).catch(() => {});
          } catch (e) {
            busy(false);
            alertMsg("分割失敗：" + e.message);
            return false;
          }
        },
      },
    ]);
  }

  // =========================================================
  // 工具 4：OCR（掃描檔變成可搜尋、可複製文字）
  // =========================================================
  async function toolOcr() {
    if (!needDoc()) return;
    const total = app.pagesCount;
    const lang = h("select", {}, h("option", { value: "chi_tra+eng" }, "繁體中文＋英文"), h("option", { value: "chi_sim+eng" }, "簡體中文＋英文"), h("option", { value: "eng" }, "英文"), h("option", { value: "jpn+eng" }, "日文＋英文"), h("option", { value: "ita+eng" }, "義大利文＋英文"));
    const pages = h("input", { type: "text", placeholder: `全部（1-${total}）`, style: "width:180px" });
    const skip = h("input", { type: "checkbox", checked: true });
    const quality = h("select", {}, h("option", { value: "2.5" }, "標準（較快）"), h("option", { value: "4" }, "高精度（較慢，小字較準）"));
    showModal(
      "文字辨識 OCR",
      h(
        "div",
        {},
        h("p", { class: "ptHint" }, "把掃描的頁面加上「看不見的文字層」，之後就能搜尋、選取、複製文字，也比較能轉成 Word。頁面外觀不會改變。不需要網路。"),
        h("div", { class: "ptRow" }, "語言 ", lang),
        h("div", { class: "ptRow" }, "頁面 ", pages),
        h("div", { class: "ptRow" }, "辨識品質 ", quality),
        h("label", { class: "ptRow" }, skip, " 略過本來就有文字的頁面")
      ),
      [
        { label: "取消", fn: () => true },
        {
          label: "開始辨識",
          cls: "primary",
          fn: async () => {
            let list;
            try {
              list = pages.value.trim() ? parseRanges(pages.value, total) : [...Array(total).keys()];
            } catch (e) {
              return alertMsg(e.message), false;
            }
            runOcr(list, lang.value, skip.checked, +quality.value);
          },
        },
      ]
    );
  }

  async function runOcr(list, lang, skipText, scale) {
    let worker;
    try {
      busy("載入辨識引擎…（第一次會比較久）");
      worker = await Tesseract.createWorker(lang, 1, {
        workerPath: new URL("../../lib/tesseract.worker.min.js", location.href).href,
        corePath: new URL("../../lib/tesseract-core/", location.href).href,
        langPath: new URL("../../lib/tessdata", location.href).href,
        cacheMethod: "none",
        logger: (m) => {
          if (m.status && m.status !== "recognizing text") busy("載入辨識引擎：" + m.status + (m.progress ? ` ${Math.round(m.progress * 100)}%` : ""));
        },
      });
      // 自動判斷版面（tesseract.js 預設是「單一文字區塊」，表格會漏字）
      await worker.setParameters({ tessedit_pageseg_mode: "3", preserve_interword_spaces: "1" });
      const base = await PDFDocument.load(await getCurrentBytes(), { ignoreEncryption: true });
      const basePages = base.getPages();
      let done = 0,
        skipped = 0;
      for (const idx of list) {
        busy(`辨識中… 第 ${idx + 1} 頁（${done + skipped + 1}/${list.length}）`);
        const page = await app.pdfDocument.getPage(idx + 1);
        if (skipText) {
          const tc = await page.getTextContent();
          if (tc.items.map((i) => i.str).join("").trim().length > 20) {
            skipped++;
            continue;
          }
        }
        // 以不旋轉的方向渲染，文字層才會對齊
        const vp1 = page.getViewport({ scale: 1, rotation: 0 });
        const s = Math.min(scale, 5000 / Math.max(vp1.width, vp1.height));
        const vp = page.getViewport({ scale: s, rotation: 0 });
        const c = document.createElement("canvas");
        c.width = Math.round(vp.width);
        c.height = Math.round(vp.height);
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: ctx, viewport: vp, canvas: c, annotationMode: 0 }).promise;
        const { data } = await worker.recognize(c, { pdfTitle: "ocr", pdfTextOnly: true }, { pdf: true, text: false, blocks: false });
        const ocrDoc = await PDFDocument.load(new Uint8Array(data.pdf));
        const [emb] = await base.embedPdf(ocrDoc, [0]);
        const [x1, y1, x2, y2] = page.view;
        basePages[idx].drawPage(emb, { x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
        done++;
        page.cleanup();
      }
      const bytes = await base.save();
      busy(false);
      const { path, name } = state;
      await loadBytes(bytes, name, path, true);
      state.dirtyByUs = true;
      await alertMsg(`辨識完成：處理 ${done} 頁` + (skipped ? `，略過 ${skipped} 頁（已有文字）` : "") + "。\n請記得按「儲存」。");
    } catch (e) {
      busy(false);
      console.error(e);
      alertMsg("辨識失敗：" + (e.message || e) );
    } finally {
      worker?.terminate();
    }
  }

  // =========================================================
  // 工具 5：轉 Word
  // =========================================================
  async function toolWord() {
    if (!needDoc()) return;
    if (!isTauri) return alertMsg("轉 Word 只有桌面版可以用");
    const total = app.pagesCount;
    const pages = h("input", { type: "text", placeholder: `全部（1-${total}）`, style: "width:180px" });
    const scanned = await looksScanned();
    showModal(
      "轉成 Word",
      h(
        "div",
        {},
        scanned ? h("p", { class: "ptWarn" }, "這份檔案看起來是掃描檔（沒有文字層）。建議先用「文字辨識 OCR」，不然轉出來只會是圖片。") : null,
        h("p", { class: "ptHint" }, "會盡量還原表格、段落和圖片。合併儲存格、沒有框線的表格、多欄排版可能需要在 Word 裡再微調。"),
        h("div", { class: "ptRow" }, "頁面 ", pages)
      ),
      [
        { label: "取消", fn: () => true },
        {
          label: "選擇存檔位置並轉換",
          cls: "primary",
          fn: async () => {
            try {
              if (pages.value.trim()) parseRanges(pages.value, total);
            } catch (e) {
              return alertMsg(e.message), false;
            }
            const defaultPath = (state.path ? dirName(state.path) + sep(state.path) : "") + stem(state.name) + ".docx";
            const out = await T.dialog.save({ defaultPath, filters: [{ name: "Word 文件", extensions: ["docx"] }] });
            if (!out) return false;
            let unlisten;
            try {
              busy("轉換中…（大檔案可能要幾分鐘）");
              unlisten = await T.event.listen("pdf2word-progress", (e) => {
                const line = String(e.payload || "");
                const m = line.match(/\((\d+)\/(\d+)\)/);
                if (m) busy(`轉換中… 第 ${m[1]} / ${m[2]} 頁`);
              });
              const tmp = await invoke("temp_path", { name: "convert.pdf" });
              await writeBytes(tmp, await getCurrentBytes());
              await invoke("pdf_to_word", { input: tmp, output: out, pages: pages.value.trim() || null });
              busy(false);
              if (await confirmMsg("轉換完成！要現在用 Word 開啟嗎？")) await invoke("open_with_system", { path: out });
            } catch (e) {
              busy(false);
              alertMsg(String(e));
              return false;
            } finally {
              unlisten?.();
            }
          },
        },
      ]
    );
  }

  async function looksScanned() {
    const n = Math.min(app.pagesCount, 3);
    let chars = 0;
    for (let i = 1; i <= n; i++) {
      const tc = await (await app.pdfDocument.getPage(i)).getTextContent();
      chars += tc.items.map((x) => x.str).join("").trim().length;
    }
    return chars < 10;
  }

  // =========================================================
  // 工具 6：壓縮
  // =========================================================
  async function toolCompress() {
    if (!needDoc()) return;
    const mode = h(
      "select",
      {},
      h("option", { value: "light" }, "輕度：整理檔案結構（不影響品質）"),
      h("option", { value: "150" }, "中度：頁面轉成 150 dpi 圖片"),
      h("option", { value: "100" }, "強力：頁面轉成 100 dpi 圖片")
    );
    showModal("壓縮 PDF", h("div", {}, h("div", { class: "ptRow" }, mode), h("p", { class: "ptHint" }, "中度和強力會把每一頁變成圖片，檔案會小很多，但文字就不能選取或搜尋了（之後可以再跑 OCR）。適合掃描檔或要寄 email 的檔案。")), [
      { label: "取消", fn: () => true },
      {
        label: "壓縮並另存",
        cls: "primary",
        fn: async () => {
          try {
            busy("壓縮中…");
            const before = await getCurrentBytes();
            let bytes;
            if (mode.value === "light") {
              const d = await PDFDocument.load(before, { ignoreEncryption: true });
              bytes = await d.save({ useObjectStreams: true });
            } else {
              const dpi = +mode.value;
              const out = await PDFDocument.create();
              for (let i = 1; i <= app.pagesCount; i++) {
                busy(`壓縮中… 第 ${i} / ${app.pagesCount} 頁`);
                const page = await app.pdfDocument.getPage(i);
                const vp1 = page.getViewport({ scale: 1 });
                const vp = page.getViewport({ scale: dpi / 72 });
                const c = document.createElement("canvas");
                c.width = Math.round(vp.width);
                c.height = Math.round(vp.height);
                const ctx = c.getContext("2d");
                ctx.fillStyle = "#fff";
                ctx.fillRect(0, 0, c.width, c.height);
                await page.render({ canvasContext: ctx, viewport: vp, canvas: c, annotationMode: 2, annotationStorage: app.pdfDocument.annotationStorage }).promise;
                const jpg = await new Promise((r) => c.toBlob(async (b) => r(new Uint8Array(await b.arrayBuffer())), "image/jpeg", 0.72));
                const img = await out.embedJpg(jpg);
                out.addPage([vp1.width, vp1.height]).drawImage(img, { x: 0, y: 0, width: vp1.width, height: vp1.height });
                page.cleanup();
              }
              bytes = await out.save({ useObjectStreams: true });
            }
            busy(false);
            if (bytes.length >= before.length) {
              await alertMsg(`壓縮後沒有變小（${fmtSize(before.length)} → ${fmtSize(bytes.length)}），這個檔案已經很精簡了。`);
              return false;
            }
            const path = await saveAs(bytes, stem(state.name) + "_壓縮.pdf");
            if (path) toast(`完成：${fmtSize(before.length)} → ${fmtSize(bytes.length)}`, 6000);
          } catch (e) {
            busy(false);
            alertMsg("壓縮失敗：" + e.message);
            return false;
          }
        },
      },
    ]);
  }

  // =========================================================
  // 工具 7：圖片轉 PDF
  // =========================================================
  async function toolImages() {
    const files = await pickFiles({ multiple: true, kind: "image" });
    if (!files.length) return;
    try {
      busy("處理圖片…");
      const out = await PDFDocument.create();
      for (const f of files) {
        let img;
        const lower = f.name.toLowerCase();
        if (/\.jpe?g$/.test(lower)) img = await out.embedJpg(f.bytes);
        else if (/\.png$/.test(lower)) img = await out.embedPng(f.bytes);
        else {
          const bmp = await createImageBitmap(new Blob([f.bytes]));
          const c = document.createElement("canvas");
          c.width = bmp.width;
          c.height = bmp.height;
          c.getContext("2d").drawImage(bmp, 0, 0);
          img = await out.embedPng(await new Promise((r) => c.toBlob(async (b) => r(new Uint8Array(await b.arrayBuffer())), "image/png")));
        }
        // 放在 A4 頁面上，依圖片方向決定直式或橫式
        const A4 = img.width > img.height ? [842, 595] : [595, 842];
        const s = Math.min((A4[0] - 40) / img.width, (A4[1] - 40) / img.height, 1.5);
        const w = img.width * s,
          hh = img.height * s;
        out.addPage(A4).drawImage(img, { x: (A4[0] - w) / 2, y: (A4[1] - hh) / 2, width: w, height: hh });
      }
      const bytes = await out.save();
      busy(false);
      const path = await saveAs(bytes, stem(files[0].name) + ".pdf");
      if (path && isTauri) await loadBytes(bytes, baseName(path), path);
    } catch (e) {
      busy(false);
      alertMsg("轉換失敗：" + e.message);
    }
  }

  // =========================================================
  // 工具列
  // =========================================================
  function toolbarButton(id, label, title, onclick) {
    return h("button", { id, class: "toolbarButton ptLabeled", type: "button", title, onclick }, label);
  }

  function buildToolbar() {
    const left = $("#toolbarViewerLeft");
    const group = h(
      "div",
      { class: "toolbarHorizontalGroup ptGroup" },
      toolbarButton("ptOpenBtn", "開啟", "開啟 PDF（Ctrl+O）", openFileDialog),
      toolbarButton("ptSaveBtn", "儲存", "另存 PDF（Ctrl+S）", saveCurrent),
      toolbarButton("ptTextModeBtn", "改字", "改字／加文字：在頁面上拖曳出框", () => {
        if (!needDoc()) return;
        setTextMode(!state.textMode);
      })
    );
    const menuBtn = toolbarButton("ptToolsBtn", "更多工具 ▾", "合併、分割、頁面整理、OCR、轉 Word…", (e) => {
      e.stopPropagation();
      menu.classList.toggle("show");
    });
    const item = (label, fn) =>
      h(
        "button",
        {
          class: "ptMenuItem",
          onclick: () => {
            menu.classList.remove("show");
            fn();
          },
        },
        label
      );
    const menu = h(
      "div",
      { id: "ptMenu" },
      item("📑 頁面整理（旋轉、刪除、排序、擷取）", toolPages),
      item("➕ 合併多個 PDF", toolMerge),
      item("✂️ 分割 PDF", toolSplit),
      h("hr"),
      item("🔍 文字辨識 OCR", toolOcr),
      item("📝 轉成 Word", toolWord),
      item("🗜️ 壓縮 PDF", toolCompress),
      item("🖼️ 圖片轉 PDF", toolImages),
      h("hr"),
      item("❓ 使用說明", showHelp)
    );
    group.append(h("div", { class: "ptMenuWrap" }, menuBtn, menu));
    document.addEventListener("click", () => menu.classList.remove("show"));
    const anchor = $("#viewsManagerToggleButton")?.parentElement;
    if (anchor && anchor.parentElement === left) anchor.after(group);
    else left.prepend(group);
  }

  function showHelp() {
    showModal(
      "使用說明",
      h(
        "div",
        { class: "ptHelp" },
        h("p", {}, h("b", {}, "註解："), "右上角的工具列有「螢光筆、文字、畫筆、圖片、簽名」。選取文字後也會跳出螢光筆按鈕。"),
        h("p", {}, h("b", {}, "簽名："), "按簽名按鈕，可以手寫、打字或上傳簽名圖片，存過的簽名下次可以直接用。"),
        h("p", {}, h("b", {}, "填表："), "有表單欄位的 PDF 直接點欄位輸入即可。"),
        h("p", {}, h("b", {}, "改字："), "按「改字」後在頁面上拖曳出一個框，會自動帶入框內原本的文字，改完按「加入」。勾選「用白底蓋掉原本內容」就會覆蓋舊字。點一下已加入的文字可以再修改或刪除。"),
        h("p", {}, h("b", {}, "儲存："), "所有修改都要按「儲存」才會寫進檔案（Ctrl+S / ⌘S）。"),
        h("p", {}, h("b", {}, "其他："), "「更多工具」裡有頁面整理、合併、分割、OCR、轉 Word、壓縮、圖片轉 PDF。")
      )
    );
  }

  // 攔截 PDF.js 自己的「開啟 / 下載 / 列印」，改走桌面版流程
  function hookViewer() {
    const bus = app.eventBus;
    // EventBus 物件被 seal 了，所以改掛在它的 prototype 上，只攔截這一個 bus
    const proto = Object.getPrototypeOf(bus);
    const orig = proto.dispatch;
    proto.dispatch = function (name, data) {
      if (this === bus) {
        if (name === "openfile") return void openFileDialog();
        if (name === "fileinputchange") {
          // 拖進來的檔案
          const f = data?.fileInput?.files?.[0];
          if (f)
            confirmDiscard().then(async (ok) => ok && loadBytes(new Uint8Array(await f.arrayBuffer()), f.name, null));
          return;
        }
        if (name === "download") return void saveCurrent();
        if (name === "print" && isTauri && isMac) return void printViaSystem();
      }
      return orig.call(this, name, data);
    };
    window.addEventListener(
      "keydown",
      (e) => {
        const k = e.key?.toLowerCase();
        if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === "s" || k === "o")) {
          e.preventDefault();
          e.stopImmediatePropagation();
          k === "s" ? saveCurrent() : openFileDialog();
        }
      },
      true
    );
    // 換頁、縮放後重畫改字框
    const redraw = () => setTimeout(renderAllTextEdits, 0);
    bus.on("pagerendered", (e) => renderTextEditsOnPage(e.pageNumber - 1));
    bus.on("scalechanging", redraw);
    bus.on("rotationchanging", redraw);
    bus.on("pagesinit", redraw);
    // PDF.js 進入註解模式時，自動離開改字模式
    bus.on("annotationeditormodechanged", (e) => e.mode > 0 && state.textMode && setTextMode(false));
  }

  async function boot() {
    app = window.PDFViewerApplication;
    await app.initializedPromise;
    buildToolbar();
    hookViewer();
    installTextModeHandlers();
    setTitle(null);

    if (isTauri) {
      // 關閉視窗前確認
      const win = T.window.getCurrentWindow();
      win.onCloseRequested(async (e) => {
        if (isDirty() && !(await confirmMsg("有修改還沒儲存，確定要關閉嗎？"))) e.preventDefault();
      });
      // 雙擊 PDF 開啟
      const openPending = async () => {
        const files = await invoke("take_pending_files");
        if (files.length) await openPath(files[files.length - 1]);
      };
      await T.event.listen("open-files", openPending);
      await openPending();
    }
    if (!app.pdfDocument) showWelcome();
  }

  function showWelcome() {
    if ($("#ptWelcome")) return;
    const w = h(
      "div",
      { id: "ptWelcome" },
      h("div", { class: "ptWelcomeBox" }, h("h1", {}, "PDF 工具"), h("p", {}, "把 PDF 拖進來，或"), h("button", { class: "ptBtn primary big", onclick: openFileDialog }, "開啟 PDF 檔案"), h("div", { class: "ptRow center" }, h("button", { class: "ptBtn", onclick: toolMerge }, "合併 PDF"), h("button", { class: "ptBtn", onclick: toolImages }, "圖片轉 PDF")))
    );
    $("#viewerContainer").append(w);
    window.PDFViewerApplication.eventBus.on("documentloaded", () => w.remove(), { once: true });
  }

  window.addEventListener("DOMContentLoaded", () => {
    // 等 viewer.mjs 建好 PDFViewerApplication
    const wait = () => (window.PDFViewerApplication?.initializedPromise ? boot().catch(console.error) : setTimeout(wait, 30));
    wait();
  });

  // 給測試用
  window.__ptState = state;
})();
