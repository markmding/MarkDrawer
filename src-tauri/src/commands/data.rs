// MARK#EZVE.COM
//! App-owned data directory (settings, search index).
//!
//! Two canonical locations, both ending in `data/`:
//!   - primary: `<exe>/data` (portable installs carry data with the program)
//!   - fallback: `<app_config_dir>/data`, i.e. `%APPDATA%/com.ezve.markdrawer/data`
//! The Settings dialog shows both plus which one is currently active, so a
//! path under `target/release/data` is clearly understood as the primary.

use crate::error::{AppError, AppResult};
use crate::paths::{app_dir, data_root, display_path, probe_data_dir, DataDirState, DATA_DIR_NAME};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const SETTINGS_FILE: &str = "settings.json";
/// Open-tab session, kept apart from `settings.json`: preferences are stable and
/// hand-editable, while this file changes whenever a tab opens, closes, switches
/// view or becomes active. Writing both into one file would rewrite the settings
/// on every tab event and make the file hard to edit by hand.
const SESSION_FILE: &str = "session.json";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataDirInfo {
    /// Currently used directory (kept for older callers).
    pub path: String,
    /// True when the user-space fallback is active (kept for older callers).
    pub fallback: bool,
    /// Directory containing the running executable, so users can verify that
    /// the primary data folder really follows the portable install.
    pub executable_dir: String,
    /// `<exe>/data`, always shown in Settings.
    pub primary_path: String,
    /// `%APPDATA%/com.ezve.markdrawer/data`, always shown in Settings.
    pub fallback_path: String,
    /// `primary` | `fallback` | `unavailable`.
    pub active: String,
}

struct Resolved {
    path: PathBuf,
    primary: PathBuf,
    /// `None` when the OS user-space directory cannot be determined at all.
    fallback: Option<PathBuf>,
    active: &'static str,
}

/// Picks the data directory. Infallible by design: every candidate probe reports
/// its own state, so callers get a usable answer (possibly `unavailable`) instead
/// of an error. The `?` wrapper this used to carry had no error branch left
/// (AUDIT A-16 / TASKS E16).
fn resolve(app: &AppHandle) -> Resolved {
    let primary = app_dir().join(DATA_DIR_NAME);
    // `app_config_dir()` can fail on locked-down hosts; the primary is then the
    // only candidate and its writability decides primary/unavailable.
    let fallback = app
        .path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(DATA_DIR_NAME));

    // The process-wide root is initialised in setup and shared with the index,
    // so prefer its recorded state over probing again here.
    let (path, state) = match data_root() {
        Some((dir, state)) => (dir.to_path_buf(), state),
        None => probe_data_dir(&primary, fallback.as_deref()),
    };
    let active = match state {
        DataDirState::Primary => "primary",
        DataDirState::Fallback => "fallback",
        DataDirState::Unavailable => "unavailable",
    };

    Resolved {
        path,
        primary,
        fallback,
        active,
    }
}

fn info(resolved: &Resolved) -> DataDirInfo {
    DataDirInfo {
        path: display_path(&resolved.path),
        fallback: resolved.active == "fallback",
        executable_dir: display_path(&app_dir()),
        primary_path: display_path(&resolved.primary),
        fallback_path: resolved
            .fallback
            .as_ref()
            .map(|path| display_path(path))
            .unwrap_or_default(),
        active: resolved.active.to_string(),
    }
}

/// Resolved paths shown in Settings so users can verify the rule themselves.
#[tauri::command]
pub fn settings_data_dir(app: AppHandle) -> AppResult<DataDirInfo> {
    Ok(info(&resolve(&app)))
}

/// Decodes a data-file read and drops a leading UTF-8 BOM.
///
/// The BOM is *valid* UTF-8, so `String::from_utf8` happily keeps it — and then
/// `JSON.parse` in the frontend throws, the caller's `catch` falls back to the
/// built-in defaults, and the next setting change overwrites the user's file.
/// Notepad's "UTF-8 with BOM" and PowerShell 5's `Set-Content -Encoding utf8`
/// both produce such a file, and users do hand-edit `settings.json` to move a
/// portable install's paths.
fn decode_json_text(bytes: Vec<u8>, file: &str) -> AppResult<String> {
    String::from_utf8(bytes)
        .map(strip_bom)
        .map_err(|_| AppError::coded("data_file_not_utf8", file))
}

/// Removes at most one leading BOM: a second one is corruption, not encoding, and
/// silently eating the whole prefix would hide a genuinely broken file.
fn strip_bom(text: String) -> String {
    match text.strip_prefix('\u{FEFF}') {
        Some(rest) => rest.to_string(),
        None => text,
    }
}

/// Reads the settings file. `None` means a fresh install; the frontend then
/// migrates any legacy localStorage state into it.
#[tauri::command]
pub fn load_settings(app: AppHandle) -> AppResult<Option<String>> {
    let resolved = resolve(&app);
    let path = resolved.path.join(SETTINGS_FILE);
    if !path.exists() {
        return Ok(None);
    }
    decode_json_text(fs::read(&path)?, SETTINGS_FILE).map(Some)
}

/// Atomically writes the settings file and reports the resolved directory.
#[tauri::command]
pub fn save_settings(app: AppHandle, json: String) -> AppResult<DataDirInfo> {
    let resolved = resolve(&app);
    crate::commands::drawer::write_atomic(&resolved.path.join(SETTINGS_FILE), json.as_bytes())?;
    Ok(info(&resolved))
}

/// Picks the archive name for `stamp`, numbering past an existing one.
///
/// Two calls cannot realistically land in the same millisecond, but a clock that
/// stands still (or a restored snapshot) must never overwrite the earlier archive:
/// that archive is the only copy of the user's hand-edited file.
fn archive_name(dir: &Path, stamp: u128) -> PathBuf {
    let mut target = dir.join(format!("settings.broken-{stamp}.json"));
    let mut attempt = 1;
    while target.exists() {
        target = dir.join(format!("settings.broken-{stamp}-{attempt}.json"));
        attempt += 1;
    }
    target
}

/// Renames a settings file the frontend could not parse, so the next save cannot
/// destroy it (TASKS E43).
///
/// `load_settings` hands the raw text to `JSON.parse`; when that throws, the
/// frontend runs on the built-in defaults for the session, and without this step
/// the first setting change would write those defaults over a file that may be
/// one comma away from valid. `None` means there was nothing to move.
fn archive_broken_settings(dir: &Path) -> AppResult<Option<PathBuf>> {
    let path = dir.join(SETTINGS_FILE);
    if !path.exists() {
        return Ok(None);
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    let target = archive_name(dir, stamp);
    fs::rename(&path, &target)?;
    Ok(Some(target))
}

/// Keeps a corrupt `data/settings.json` as `settings.broken-<stamp>.json` and
/// returns that path, or `None` when there was nothing to move.
///
/// The frontend calls this only after its own parse failed, and blocks all writes
/// for the session if the rename itself errors — a locked file must not be
/// replaced by defaults either.
#[tauri::command]
pub fn quarantine_settings(app: AppHandle) -> AppResult<Option<String>> {
    let resolved = resolve(&app);
    let archived = archive_broken_settings(&resolved.path)?;
    Ok(archived.map(|path| display_path(&path)))
}

/// Reads the last recorded open-tab session. `None` means the feature has never
/// run (or the file was removed); a broken file is not deleted here so the user
/// can inspect it, the frontend just starts with no restored tabs.
#[tauri::command]
pub fn load_session(app: AppHandle) -> AppResult<Option<String>> {
    let resolved = resolve(&app);
    let path = resolved.path.join(SESSION_FILE);
    if !path.exists() {
        return Ok(None);
    }
    let bytes = fs::read(&path)?;
    decode_json_text(bytes, SESSION_FILE).map(Some)
}

/// Atomically replaces the session file. The previous record stays untouched on
/// any failure (temp file + rename), so a crash mid-write cannot lose it.
#[tauri::command]
pub fn save_session(app: AppHandle, json: String) -> AppResult<()> {
    let resolved = resolve(&app);
    crate::commands::drawer::write_atomic(&resolved.path.join(SESSION_FILE), json.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        archive_broken_settings, archive_name, decode_json_text, SESSION_FILE, SETTINGS_FILE,
    };
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// Unique empty folder per test, cleaned up by the caller.
    fn temp_dir() -> std::path::PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("markdrawer-data-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_broken_settings_file_is_renamed_and_kept() {
        let dir = temp_dir();
        let settings = dir.join("settings.json");
        // The shape E43 reports: truncated JSON, which `JSON.parse` rejects while
        // the text itself is still perfectly readable.
        fs::write(&settings, "{\"theme\":\"dark\"").unwrap();

        let archived = archive_broken_settings(&dir).unwrap().expect("archived");
        assert!(
            !settings.exists(),
            "the original name must be free to rewrite"
        );
        assert_eq!(
            fs::read_to_string(&archived).unwrap(),
            "{\"theme\":\"dark\"",
            "the user's bytes must survive the move"
        );
        assert!(archived
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("settings.broken-"));
        // Nothing left to move: a second call is a no-op, never an error.
        assert!(archive_broken_settings(&dir).unwrap().is_none());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_missing_settings_file_has_nothing_to_archive() {
        let dir = temp_dir();
        assert!(archive_broken_settings(&dir).unwrap().is_none());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn archive_names_never_reuse_an_existing_file() {
        let dir = temp_dir();
        let first = dir.join("settings.broken-42.json");
        fs::write(&first, "one").unwrap();
        assert_eq!(
            archive_name(&dir, 42),
            dir.join("settings.broken-42-1.json")
        );
        fs::write(dir.join("settings.broken-42-1.json"), "two").unwrap();
        assert_eq!(
            archive_name(&dir, 42),
            dir.join("settings.broken-42-2.json")
        );
        // Both earlier archives are untouched by the lookup.
        assert_eq!(fs::read_to_string(&first).unwrap(), "one");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_leading_bom_is_stripped_so_json_parse_survives() {
        // PowerShell 5 / Notepad "UTF-8 with BOM": the BOM must not reach
        // `JSON.parse`, or the caller falls back to defaults and later overwrites
        // the user's settings file.
        let with_bom = "\u{FEFF}{\"theme\":\"dark\"}".as_bytes().to_vec();
        assert_eq!(
            decode_json_text(with_bom, SETTINGS_FILE).unwrap(),
            "{\"theme\":\"dark\"}"
        );
    }

    #[test]
    fn plain_utf8_is_returned_unchanged() {
        let plain = "{\"theme\":\"dark\"}\n".as_bytes().to_vec();
        assert_eq!(
            decode_json_text(plain, SETTINGS_FILE).unwrap(),
            "{\"theme\":\"dark\"}\n"
        );
    }

    #[test]
    fn only_the_leading_bom_is_removed() {
        let inner = "\u{FEFF}\u{FEFF}{}".as_bytes().to_vec();
        assert_eq!(
            decode_json_text(inner, SETTINGS_FILE).unwrap(),
            "\u{FEFF}{}"
        );
    }

    #[test]
    fn undecodable_bytes_keep_naming_the_file() {
        let broken = vec![0xff_u8, 0xfe, 0x00];
        let error = decode_json_text(broken, SESSION_FILE).unwrap_err();
        // The code is language-neutral; the file name stays in the detail, so a
        // missing translation still says which file was skipped (E41).
        assert!(error.to_string().starts_with("data_file_not_utf8: "));
        assert!(error.to_string().contains("session.json"));
    }
}
