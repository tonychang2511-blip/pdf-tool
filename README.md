# PDF 工具

免費的 PDF 桌面程式，Windows 和 Mac 都能用，用來取代付費的 PDF 專業版。所有處理都在你自己的電腦上進行，檔案不會上傳到網路。

## 功能

| 功能 | 說明 |
|---|---|
| 檢視 | 縮放、搜尋、目錄、縮圖、列印 |
| 註解 | 螢光筆、文字框、手繪、插入圖片、註解 |
| 簽名 | 手寫、打字或上傳簽名圖片，可以存起來重複使用 |
| 填表 | PDF 表單欄位直接點擊填寫 |
| 改字 | 拖曳出一個框，會帶入原本的文字讓你修改，並可用白底蓋掉舊字 |
| 頁面整理 | 旋轉、刪除、拖曳排序、擷取頁面、插入其他 PDF 的頁面 |
| 合併 / 分割 | 多個 PDF 合併成一個；依每頁、每 N 頁或自訂範圍分割 |
| 文字辨識 OCR | 掃描檔加上文字層，之後就能搜尋和複製（繁中、簡中、英、日、義），不需要網路 |
| 轉成 Word | 會還原表格、段落和圖片 |
| 壓縮 | 無損整理，或把頁面轉成圖片大幅縮小 |
| 圖片轉 PDF | JPG、PNG 等圖片合成一個 PDF |

## 下載安裝

到右邊的 **Releases** 下載最新版：

- **Windows**：`PDFTool_x.x.x_x64-setup.exe`，雙擊安裝，不需要系統管理員權限。
  如果出現「Windows 已保護您的電腦」，按「其他資訊」→「仍要執行」（因為程式沒有付費購買數位簽章）。
- **Mac（Apple 晶片，M1 以後的機型）**：`PDFTool_x.x.x_aarch64.dmg`，把程式拖進「應用程式」。
  第一次開啟如果出現「已損毀」或「無法打開」，打開「終端機」貼上下面這行，按 Enter 後再開一次：
  ```
  xattr -cr /Applications/PDFTool.app
  ```

### 設成預設的 PDF 程式

- **Windows**：在任一 PDF 上按右鍵 →「開啟檔案」→「選擇其他應用程式」→ 選 PDFTool，勾選「一律使用此應用程式」。
- **Mac**：在任一 PDF 上按右鍵 →「取得資訊」→「打開檔案的應用程式」選 PDFTool →「全部更改」。

## 使用重點

- 所有修改都要按 **儲存**（Ctrl+S / ⌘S）才會寫進檔案，存檔時可以選擇覆蓋原檔或另存新檔。
- **改字**：按工具列的「改字」，在頁面上拖曳出一個框，框裡原本的文字會自動帶入。改好按「加入」。點一下已加入的文字可以再修改或刪除。
- 其他功能在 **更多工具** 選單裡。

## 已知限制

- 「改字」是把舊字蓋掉、在上面放新字，不是直接修改原本的文字物件。新字是高解析度圖片，看起來正常、可以列印，但不能搜尋或選取。
- 轉 Word 遇到合併儲存格、沒有框線的表格、多欄排版時，可能需要在 Word 裡微調。掃描檔請先做 OCR 再轉。
- 頁面整理、合併、分割後的檔案，原本的書籤（目錄）不會保留。

## 開發

需要 Node.js 22、Rust、Python 3.12。

```bash
npm install
# 先打包 PDF 轉 Word 元件（檔名要加上平台代號，例如 pdf2word-aarch64-apple-darwin）
pip install -r sidecar/requirements.txt
cd sidecar && pyinstaller --onefile --name pdf2word --collect-data docx pdf2word.py && cd ..
cp sidecar/dist/pdf2word src-tauri/binaries/pdf2word-$(rustc -vV | sed -n 's/host: //p')
npm run tauri dev
```

推送到 `main` 後，GitHub Actions 會自動打包 Windows 和 Mac 安裝檔並發佈到 Releases。要出新版時，修改 `package.json` 和 `src-tauri/tauri.conf.json` 的版本號。

## 使用的開源專案

[PDF.js](https://github.com/mozilla/pdf.js)（Apache-2.0）、[pdf-lib](https://github.com/Hopding/pdf-lib)（MIT）、[Tesseract.js](https://github.com/naptha/tesseract.js)（Apache-2.0）、[pdf2docx](https://github.com/ArtifexSoftware/pdf2docx) 與 [PyMuPDF](https://github.com/pymupdf/PyMuPDF)（AGPL-3.0）、[Tauri](https://tauri.app)（MIT / Apache-2.0）。

因為使用了 AGPL 授權的元件，本專案也採用 AGPL-3.0 授權。
