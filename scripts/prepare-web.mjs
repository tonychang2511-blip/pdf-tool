// 準備前端檔案：下載 PDF.js 檢視器，複製函式庫與我們自己的程式到 dist/
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const cache = path.join(root, ".cache");
const PDFJS_VERSION = "6.5.438";

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, "lib"), { recursive: true });
fs.mkdirSync(cache, { recursive: true });

// 1. PDF.js 檢視器
const zipPath = path.join(cache, `pdfjs-${PDFJS_VERSION}-dist.zip`);
if (!fs.existsSync(zipPath)) {
  const url = `https://github.com/mozilla/pdf.js/releases/download/v${PDFJS_VERSION}/pdfjs-${PDFJS_VERSION}-dist.zip`;
  console.log("下載", url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下載 PDF.js 失敗：${res.status}`);
  fs.writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
}
new AdmZip(zipPath).extractAllTo(path.join(dist, "pdfjs"), true);
const web = path.join(dist, "pdfjs", "web");
for (const f of ["compressed.tracemonkey-pldi-09.pdf", "debugger.mjs", "debugger.css"]) {
  fs.rmSync(path.join(web, f), { force: true });
}
// 刪掉 source map 縮小體積
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (p.endsWith(".map")) fs.rmSync(p);
  }
};
walk(path.join(dist, "pdfjs"));

// 2. 函式庫
const copy = (from, to) => fs.copyFileSync(path.join(root, from), path.join(dist, to));
copy("node_modules/pdf-lib/dist/pdf-lib.min.js", "lib/pdf-lib.min.js");
copy("node_modules/tesseract.js/dist/tesseract.min.js", "lib/tesseract.min.js");
copy("node_modules/tesseract.js/dist/worker.min.js", "lib/tesseract.worker.min.js");
// OCR 引擎核心與語言資料放進程式裡，離線也能用
fs.mkdirSync(path.join(dist, "lib", "tesseract-core"), { recursive: true });
for (const f of fs.readdirSync(path.join(root, "node_modules/tesseract.js-core"))) {
  if (f.endsWith("-lstm.wasm.js")) copy(`node_modules/tesseract.js-core/${f}`, `lib/tesseract-core/${f}`);
}
fs.mkdirSync(path.join(dist, "lib", "tessdata"), { recursive: true });
for (const lang of ["chi_tra", "chi_sim", "eng", "jpn", "ita"]) {
  copy(`node_modules/@tesseract.js-data/${lang}/4.0.0_best_int/${lang}.traineddata.gz`, `lib/tessdata/${lang}.traineddata.gz`);
}

// 3. 我們的程式
for (const f of fs.readdirSync(path.join(root, "web-src"))) {
  copy(path.join("web-src", f), f);
}

// 4. 把我們的程式掛進 viewer.html（要放在 viewer.mjs 之前）
const htmlPath = path.join(web, "viewer.html");
let html = fs.readFileSync(htmlPath, "utf8");
const inject = [
  '<link rel="stylesheet" href="../../bridge.css">',
  '<script src="../../lib/pdf-lib.min.js"></script>',
  '<script src="../../lib/tesseract.min.js"></script>',
  '<script src="../../bridge.js"></script>',
].join("\n    ");
const marker = '<script src="viewer.mjs" type="module"></script>';
if (!html.includes(marker)) throw new Error("viewer.html 格式改變，找不到 viewer.mjs");
html = html.replace(marker, `${inject}\n    ${marker}`);
html = html.replace(/<title>.*?<\/title>/, "<title>PDF 工具</title>");
fs.writeFileSync(htmlPath, html);

console.log("前端準備完成 →", dist);
