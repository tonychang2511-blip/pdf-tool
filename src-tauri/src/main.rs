// Windows 正式版不要跳出黑色主控台視窗
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::sync::Mutex;

use percent_encoding::percent_decode_str;
use tauri::ipc::{InvokeBody, Request, Response};
#[allow(unused_imports)]
use tauri::{Emitter, Manager, RunEvent, State};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;

/// 啟動時（或 macOS 上雙擊檔案時）要開啟的 PDF
#[derive(Default)]
struct PendingFiles(Mutex<Vec<String>>);

fn is_pdf(p: &str) -> bool {
    p.to_lowercase().ends_with(".pdf")
}

/// 前端啟動完成後來拿「要開哪個檔」
#[tauri::command]
fn take_pending_files(state: State<PendingFiles>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

/// 讀取檔案，直接回傳二進位資料（比 JSON 陣列快很多）
#[tauri::command]
fn read_file(path: String) -> Result<Response, String> {
    std::fs::read(&path)
        .map(Response::new)
        .map_err(|e| format!("無法讀取 {path}：{e}"))
}

/// 寫入檔案：資料放在 request body，路徑放在 header（URL 編碼）
#[tauri::command]
fn write_file(request: Request<'_>) -> Result<(), String> {
    let raw = request
        .headers()
        .get("x-path")
        .ok_or("缺少路徑")?
        .to_str()
        .map_err(|e| e.to_string())?;
    let path = percent_decode_str(raw).decode_utf8_lossy().to_string();
    let InvokeBody::Raw(data) = request.body() else {
        return Err("資料格式錯誤".into());
    };
    std::fs::write(&path, data).map_err(|e| format!("無法寫入 {path}：{e}"))
}

/// 暫存資料夾裡的一個路徑
#[tauri::command]
fn temp_path(name: String) -> String {
    let dir = std::env::temp_dir().join("pdf-tool");
    let _ = std::fs::create_dir_all(&dir);
    dir.join(name).to_string_lossy().to_string()
}

/// 用系統預設程式打開檔案（例如轉好的 Word）
#[tauri::command]
fn open_with_system(app: tauri::AppHandle, path: String) -> Result<(), String> {
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

/// 在檔案總管 / Finder 顯示檔案
#[tauri::command]
fn reveal_in_folder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    app.opener()
        .reveal_item_in_dir(PathBuf::from(path))
        .map_err(|e| e.to_string())
}

/// PDF 轉 Word：呼叫內附的 pdf2word 小程式（Python pdf2docx 打包）
#[tauri::command]
async fn pdf_to_word(
    app: tauri::AppHandle,
    input: String,
    output: String,
    pages: Option<String>,
) -> Result<(), String> {
    let mut args = vec![input, output];
    if let Some(p) = pages.filter(|p| !p.trim().is_empty()) {
        args.push("--pages".into());
        args.push(p);
    }
    let cmd = app
        .shell()
        .sidecar("pdf2word")
        .map_err(|e| format!("找不到轉檔元件：{e}"))?
        .args(args);
    let (mut rx, _child) = cmd.spawn().map_err(|e| format!("無法啟動轉檔：{e}"))?;
    let mut log = String::new();
    let mut code: Option<i32> = None;
    while let Some(ev) = rx.recv().await {
        match ev {
            CommandEvent::Stdout(line) | CommandEvent::Stderr(line) => {
                let s = String::from_utf8_lossy(&line).to_string();
                let _ = app.emit("pdf2word-progress", s.trim().to_string());
                log.push_str(&s);
                log.push('\n');
            }
            CommandEvent::Terminated(t) => code = t.code,
            _ => {}
        }
    }
    if code == Some(0) {
        Ok(())
    } else {
        let tail: String = log
            .lines()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        Err(format!("轉檔失敗（代碼 {code:?}）\n{tail}"))
    }
}

fn main() {
    // Windows / Linux：雙擊 PDF 時，檔案路徑放在命令列參數
    let initial: Vec<String> = std::env::args().skip(1).filter(|a| is_pdf(a)).collect();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .manage(PendingFiles(Mutex::new(initial)))
        .invoke_handler(tauri::generate_handler![
            take_pending_files,
            read_file,
            write_file,
            temp_path,
            open_with_system,
            reveal_in_folder,
            pdf_to_word
        ])
        .build(tauri::generate_context!())
        .expect("啟動失敗");

    app.run(|handle, event| {
        // macOS：雙擊或拖到 Dock 圖示開檔
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let RunEvent::Opened { urls } = &event {
            let files: Vec<String> = urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .map(|p| p.to_string_lossy().to_string())
                .filter(|p| is_pdf(p))
                .collect();
            if !files.is_empty() {
                handle
                    .state::<PendingFiles>()
                    .0
                    .lock()
                    .unwrap()
                    .extend(files.clone());
                let _ = handle.emit("open-files", files);
            }
        }
        let _ = (handle, &event);
    });
}
