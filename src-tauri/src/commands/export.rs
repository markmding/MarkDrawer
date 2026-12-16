// MARK#EZVE.COM
use crate::error::{AppError, AppResult};
use crate::paths::{is_safe_relative, normalize};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFile {
    pub path: String,
    /// `utf8` (default) or `base64`
    pub encoding: String,
    pub content: String,
}

/// Extensions that can run code or auto-run when a folder is opened on Windows.
/// A folder export must never drop these next to a user's files, even if the
/// note references such an attachment.
const FORBIDDEN_EXPORT_EXTENSIONS: &[&str] = &[
    "exe", "bat", "cmd", "com", "scr", "pif", "vbs", "vbe", "js", "jse", "wsf", "wsh", "msh",
    "ps1", "ps2", "psc1", "lnk", "url", "reg", "msi", "msp", "cpl", "hta", "jar", "dll", "msix",
];

fn has_forbidden_extension(path: &Path) -> bool {
    path.extension()
        .map(|value| value.to_string_lossy().to_ascii_lowercase())
        .is_some_and(|ext| FORBIDDEN_EXPORT_EXTENSIONS.contains(&ext.as_str()))
}

/// Writes a folder export (index.html + attachments) into `dest`.
#[tauri::command]
pub fn write_export_files(dest: String, files: Vec<ExportFile>) -> AppResult<usize> {
    let dest = PathBuf::from(&dest);
    fs::create_dir_all(&dest)?;
    let dest_norm = normalize(&dest);

    let mut written = 0usize;
    for file in files {
        if !is_safe_relative(&file.path) {
            return Err(AppError::coded("export_path_invalid", &file.path));
        }
        let target = normalize(&dest_norm.join(&file.path));
        if !target.starts_with(&dest_norm) {
            return Err(AppError::coded("export_path_escape", &file.path));
        }
        if has_forbidden_extension(&target) {
            return Err(AppError::coded("export_executable_blocked", &file.path));
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let bytes = match file.encoding.as_str() {
            "base64" => STANDARD
                .decode(file.content.as_bytes())
                .map_err(|error| AppError::coded("export_attachment_encoding", error))?,
            _ => file.content.into_bytes(),
        };
        // Atomic like every other write: exporting over an existing file must not
        // truncate it first, or an interrupted write loses the previous export.
        crate::commands::write_atomic(&target, &bytes)?;
        written += 1;
    }
    Ok(written)
}

/// Writes a single UTF-8 file (single-file HTML export / future PDF sidecar).
///
/// The webview can invoke any command, so this only accepts document export
/// extensions. That prevents a compromised page from dropping arbitrary files
/// (for example a startup script) anywhere on the disk.
#[tauri::command]
pub fn write_export_file(path: String, content: String) -> AppResult<()> {
    let target = PathBuf::from(&path);
    let extension = target
        .extension()
        .map(|value| value.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(extension.as_str(), "html" | "htm") {
        return Err(AppError::coded("export_extension_invalid", ""));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    crate::commands::write_atomic(&target, content.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "markdrawer-export-{label}-{}-{stamp}",
            std::process::id()
        ))
    }

    #[test]
    fn single_export_only_accepts_html() {
        let target = temp_dir("single").join("note.exe");
        let error =
            write_export_file(target.to_string_lossy().to_string(), "x".into()).unwrap_err();
        assert!(error.to_string().starts_with("export_extension_invalid"));
        assert!(!target.exists());
    }

    #[test]
    fn folder_export_rejects_executable_attachments() {
        let dest = temp_dir("folder");
        let error = write_export_files(
            dest.to_string_lossy().to_string(),
            vec![ExportFile {
                path: "evil.bat".into(),
                encoding: "utf8".into(),
                content: "x".into(),
            }],
        )
        .unwrap_err();
        assert!(error.to_string().starts_with("export_executable_blocked"));
        assert!(error.to_string().contains("evil.bat"));
        let _ = fs::remove_dir_all(&dest);
    }

    /** Re-exporting replaces the file through temp + rename, leaving no sidecars. */
    #[test]
    fn single_export_overwrites_atomically() {
        let dir = temp_dir("overwrite");
        let target = dir.join("note.html");
        write_export_file(target.to_string_lossy().to_string(), "<p>first</p>".into()).unwrap();
        write_export_file(target.to_string_lossy().to_string(), "<p>second</p>".into()).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "<p>second</p>");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name() != "note.html")
            .collect();
        assert!(leftovers.is_empty(), "临时文件未清理：{leftovers:?}");
        let _ = fs::remove_dir_all(&dir);
    }
}
