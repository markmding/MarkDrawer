// MARK#EZVE.COM
//!
//! Drawer-local trash. Deleting an entry never removes data directly: it is
//! moved under `.mark-drawer-trash/<id>/payload` with a `meta.json` sidecar that
//! records the original drawer-relative path, so the UI can restore it later.
//!
//! Entries written before this layout (flat `<timestamp>-<name>` files or
//! folders) are still listed. Their original folder is unknown, so restoring
//! puts them back in the drawer root under their stripped name.

use crate::error::{AppError, AppResult};
use crate::paths::{is_safe_relative, normalize, resolve_in_drawer};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const TRASH_DIR: &str = ".mark-drawer-trash";
const META_FILE: &str = "meta.json";
const PAYLOAD: &str = "payload";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrashMeta {
    /// Original drawer-relative path, forward slashes.
    original_rel: String,
    /// Milliseconds since the Unix epoch.
    deleted_at: u64,
    /// `file` or `dir`.
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashItem {
    pub id: String,
    pub name: String,
    /// `None` when the entry predates the metadata layout.
    pub original_rel: Option<String>,
    /// `None` when even the legacy timestamp prefix is unreadable.
    pub deleted_at: Option<u64>,
    pub kind: String,
    pub size: Option<u64>,
    /// True for pre-`meta.json` entries; restoring them targets the drawer root.
    pub legacy: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Rejects ids that could escape the trash folder. Ids are generated as
/// `<millis>` or `<millis>-<index>`; anything with a separator is not ours.
fn trash_entry(root: &Path, id: &str) -> AppResult<PathBuf> {
    let id = id.trim();
    if id.is_empty()
        || id == "."
        || id == ".."
        || id.contains('/')
        || id.contains('\\')
        || id.contains(':')
        || Path::new(id).is_absolute()
    {
        return Err(AppError::coded("trash_entry_invalid", ""));
    }
    let trash = normalize(&root.join(TRASH_DIR));
    let path = normalize(&trash.join(id));
    if path.parent() != Some(trash.as_path()) {
        return Err(AppError::coded("trash_entry_invalid", ""));
    }
    Ok(path)
}

fn read_meta(entry: &Path) -> AppResult<TrashMeta> {
    let bytes = fs::read(entry.join(META_FILE))
        .map_err(|_| AppError::coded("trash_entry_meta_missing", ""))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| AppError::coded("trash_entry_meta_broken", error))
}

fn write_meta(entry: &Path, meta: &TrashMeta) -> AppResult<()> {
    let bytes = serde_json::to_vec_pretty(meta)
        .map_err(|error| AppError::coded("trash_meta_write_failed", error))?;
    fs::write(entry.join(META_FILE), bytes)?;
    Ok(())
}

/// Moves `path` into the drawer trash, recording its original relative path.
/// The caller has already validated that `path` is inside the drawer.
pub fn move_to_trash(root: &Path, path: &Path, rel: &str) -> AppResult<()> {
    let trash = root.join(TRASH_DIR);
    fs::create_dir_all(&trash)?;

    let stamp = now_ms();
    // `id` is a timestamp, so two deletes in the same millisecond collide. The
    // old `exists()` probe followed by `create_dir_all` could let both processes
    // pick the same id and silently share one entry; `create_dir` fails with
    // `AlreadyExists` instead, which makes the loop the claim itself (TASKS
    // E40-1).
    let mut entry = None;
    for attempt in 0..10_000u32 {
        let id = if attempt == 0 {
            stamp.to_string()
        } else {
            format!("{stamp}-{attempt}")
        };
        let candidate = trash.join(&id);
        match fs::create_dir(&candidate) {
            Ok(()) => {
                entry = Some(candidate);
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(AppError::Io(error)),
        }
    }
    let entry = entry.ok_or_else(|| AppError::coded("trash_id_exhausted", ""))?;

    let is_file = path.is_file();
    let meta = TrashMeta {
        original_rel: rel.replace('\\', "/"),
        deleted_at: stamp,
        kind: if is_file { "file" } else { "dir" }.into(),
        size: if is_file {
            fs::metadata(path).ok().map(|value| value.len())
        } else {
            None
        },
    };
    if let Err(error) = write_meta(&entry, &meta) {
        let _ = fs::remove_dir_all(&entry);
        return Err(error);
    }

    if let Err(error) = fs::rename(path, entry.join(PAYLOAD)) {
        // The note is still where it was; drop the half-prepared metadata so a
        // failed delete never leaves a phantom trash entry.
        let _ = fs::remove_dir_all(&entry);
        return Err(error.into());
    }
    Ok(())
}

/// Strips the `<millis>-` prefix used by the pre-metadata layout. The collision
/// suffix (`<millis>-<index>-`) is left in place: names can legitimately start
/// with digits, so only the first numeric segment is safe to remove.
fn legacy_name(id: &str) -> String {
    let rest = id.trim_start_matches(|ch: char| ch.is_ascii_digit());
    if rest.len() == id.len() {
        return id.to_string();
    }
    let rest = rest.strip_prefix('-').unwrap_or(rest);
    if rest.is_empty() {
        id.to_string()
    } else {
        rest.to_string()
    }
}

fn legacy_stamp(id: &str) -> Option<u64> {
    let digits: String = id.chars().take_while(|ch| ch.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse().ok()
}

fn list_trash_blocking(drawer: String) -> AppResult<Vec<TrashItem>> {
    let root = PathBuf::from(&drawer);
    let trash = root.join(TRASH_DIR);
    let mut items = Vec::new();
    let Ok(read) = fs::read_dir(&trash) else {
        return Ok(items);
    };

    for entry in read.flatten() {
        let id = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        // The metadata layout is recognisable by payload + meta. A directory
        // with `payload` but unreadable metadata is still ours; keep it visible
        // so the user can delete it instead of it lingering invisibly.
        let has_payload = is_dir && path.join(PAYLOAD).exists();
        let meta = if is_dir && path.join(META_FILE).is_file() {
            read_meta(&path).ok()
        } else {
            None
        };

        if let Some(meta) = meta {
            let name = Path::new(&meta.original_rel)
                .file_name()
                .map(|value| value.to_string_lossy().to_string())
                .unwrap_or_else(|| id.clone());
            items.push(TrashItem {
                id,
                name,
                original_rel: Some(meta.original_rel),
                deleted_at: Some(meta.deleted_at),
                kind: meta.kind,
                size: meta.size,
                legacy: false,
            });
        } else if has_payload {
            let payload = path.join(PAYLOAD);
            items.push(TrashItem {
                id: id.clone(),
                name: id.clone(),
                original_rel: None,
                deleted_at: None,
                kind: if payload.is_dir() { "dir" } else { "file" }.into(),
                size: payload.metadata().ok().map(|value| value.len()),
                legacy: true,
            });
        } else {
            let kind = if is_dir { "dir" } else { "file" };
            items.push(TrashItem {
                id: id.clone(),
                name: legacy_name(&id),
                original_rel: None,
                deleted_at: legacy_stamp(&id),
                kind: kind.into(),
                size: if is_dir {
                    None
                } else {
                    path.metadata().ok().map(|value| value.len())
                },
                legacy: true,
            });
        }
    }

    items.sort_by(|a, b| {
        b.deleted_at
            .unwrap_or(0)
            .cmp(&a.deleted_at.unwrap_or(0))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(items)
}

#[tauri::command]
pub async fn list_trash(drawer: String) -> AppResult<Vec<TrashItem>> {
    crate::commands::run_blocking(move || list_trash_blocking(drawer)).await
}

/// Restores one entry and returns the drawer-relative path it landed on.
///
/// A target that already exists is never overwritten: the trash entry stays
/// untouched so the user can rename the file and try again.
fn restore_trash_blocking(drawer: String, id: String) -> AppResult<String> {
    let root = PathBuf::from(&drawer);
    let entry = trash_entry(&root, &id)?;
    if !entry.exists() {
        return Err(AppError::coded("trash_entry_missing", id));
    }

    let is_dir = entry.is_dir();
    let (original, payload) = if is_dir && entry.join(PAYLOAD).exists() {
        let meta = read_meta(&entry)?;
        (meta.original_rel, entry.join(PAYLOAD))
    } else if is_dir && entry.join(META_FILE).exists() {
        return Err(AppError::coded("trash_entry_damaged", ""));
    } else {
        // Legacy flat entry: the original folder is unknown.
        (legacy_name(&id), entry.clone())
    };

    let original = original.replace('\\', "/");
    if original.is_empty() || original == "." || !is_safe_relative(&original) {
        return Err(AppError::coded("trash_original_invalid", original));
    }
    let target = resolve_in_drawer(&root, &original)?;
    // A tampered meta.json must not be able to restore into the trash itself.
    let trash = normalize(&root.join(TRASH_DIR));
    if normalize(&target).starts_with(&trash) {
        return Err(AppError::coded("trash_restore_into_trash", ""));
    }
    if target.exists() {
        return Err(AppError::coded("trash_target_exists", original));
    }
    // `exists()` and the rename below are not atomic, and on Windows
    // `fs::rename` replaces an existing file, so a file created in that window
    // would be overwritten. There is no create-new rename primitive; this is the
    // same accepted window as A-65 and the probe stays as the guard (TASKS
    // E40-1).
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }

    fs::rename(&payload, &target)?;
    if is_dir {
        // Legacy entries are the folder itself; it has moved, so this is a
        // no-op there. Metadata entries only leave `meta.json` behind.
        let _ = fs::remove_dir_all(&entry);
    }
    Ok(original)
}

#[tauri::command]
pub async fn restore_trash(drawer: String, id: String) -> AppResult<String> {
    crate::commands::run_blocking(move || restore_trash_blocking(drawer, id)).await
}

fn purge_trash_blocking(drawer: String, id: String) -> AppResult<()> {
    let root = PathBuf::from(&drawer);
    let entry = trash_entry(&root, &id)?;
    if !entry.exists() {
        return Err(AppError::coded("trash_entry_missing", id));
    }
    if entry.is_dir() {
        fs::remove_dir_all(&entry)?;
    } else {
        fs::remove_file(&entry)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn purge_trash(drawer: String, id: String) -> AppResult<()> {
    crate::commands::run_blocking(move || purge_trash_blocking(drawer, id)).await
}

fn empty_trash_blocking(drawer: String) -> AppResult<usize> {
    let root = PathBuf::from(&drawer);
    let trash = root.join(TRASH_DIR);
    let Ok(read) = fs::read_dir(&trash) else {
        return Ok(0);
    };
    let count = read.flatten().count();
    fs::remove_dir_all(&trash)?;
    Ok(count)
}

#[tauri::command]
pub async fn empty_trash(drawer: String) -> AppResult<usize> {
    crate::commands::run_blocking(move || empty_trash_blocking(drawer)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_drawer() -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("markdrawer-trash-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn delete(drawer: &Path, rel: &str) -> AppResult<()> {
        let path = resolve_in_drawer(drawer, rel)?;
        move_to_trash(drawer, &path, rel)
    }

    #[test]
    fn delete_writes_metadata_and_lists_original_path() {
        let root = temp_drawer();
        fs::create_dir_all(root.join("notes")).unwrap();
        fs::write(root.join("notes/a.md"), "# a").unwrap();
        let drawer = root.to_string_lossy().to_string();

        delete(&root, "notes/a.md").unwrap();
        assert!(!root.join("notes/a.md").exists());

        let items = list_trash_blocking(drawer).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "a.md");
        assert_eq!(items[0].original_rel.as_deref(), Some("notes/a.md"));
        assert_eq!(items[0].kind, "file");
        assert!(!items[0].legacy);
        assert!(items[0].deleted_at.unwrap() > 0);

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn restore_round_trips_file_and_directory() {
        let root = temp_drawer();
        fs::create_dir_all(root.join("notes/deep")).unwrap();
        fs::write(root.join("notes/a.md"), "# a").unwrap();
        fs::write(root.join("notes/deep/b.md"), "# b").unwrap();
        let drawer = root.to_string_lossy().to_string();

        delete(&root, "notes/a.md").unwrap();
        delete(&root, "notes/deep").unwrap();
        assert!(!root.join("notes/a.md").exists());
        assert!(!root.join("notes/deep").exists());

        let items = list_trash_blocking(drawer.clone()).unwrap();
        assert_eq!(items.len(), 2);
        let file = items.iter().find(|item| item.name == "a.md").unwrap();
        let dir = items.iter().find(|item| item.name == "deep").unwrap();

        assert_eq!(
            restore_trash_blocking(drawer.clone(), file.id.clone()).unwrap(),
            "notes/a.md"
        );
        assert_eq!(
            restore_trash_blocking(drawer.clone(), dir.id.clone()).unwrap(),
            "notes/deep"
        );
        assert_eq!(fs::read_to_string(root.join("notes/a.md")).unwrap(), "# a");
        assert_eq!(
            fs::read_to_string(root.join("notes/deep/b.md")).unwrap(),
            "# b"
        );
        assert!(list_trash_blocking(drawer).unwrap().is_empty());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn restore_refuses_existing_target_and_keeps_the_entry() {
        let root = temp_drawer();
        fs::write(root.join("a.md"), "old").unwrap();
        let drawer = root.to_string_lossy().to_string();
        delete(&root, "a.md").unwrap();
        fs::write(root.join("a.md"), "new").unwrap();

        let items = list_trash_blocking(drawer.clone()).unwrap();
        assert!(restore_trash_blocking(drawer.clone(), items[0].id.clone()).is_err());
        assert_eq!(fs::read_to_string(root.join("a.md")).unwrap(), "new");
        assert_eq!(list_trash_blocking(drawer).unwrap().len(), 1);

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn legacy_entries_restore_to_the_drawer_root() {
        let root = temp_drawer();
        let trash = root.join(TRASH_DIR);
        fs::create_dir_all(&trash).unwrap();
        fs::write(trash.join("1700000000000-old.md"), "legacy").unwrap();
        let drawer = root.to_string_lossy().to_string();

        let items = list_trash_blocking(drawer.clone()).unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0].legacy);
        assert_eq!(items[0].name, "old.md");
        assert_eq!(items[0].deleted_at, Some(1_700_000_000_000));

        assert_eq!(
            restore_trash_blocking(drawer.clone(), items[0].id.clone()).unwrap(),
            "old.md"
        );
        assert_eq!(fs::read_to_string(root.join("old.md")).unwrap(), "legacy");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn rejects_ids_that_escape_the_trash_folder() {
        let root = temp_drawer();
        let drawer = root.to_string_lossy().to_string();
        assert!(restore_trash_blocking(drawer.clone(), "../note.md".into()).is_err());
        assert!(purge_trash_blocking(drawer.clone(), "..".into()).is_err());
        assert!(restore_trash_blocking(drawer, "C:note.md".into()).is_err());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn purge_and_empty_remove_entries() {
        let root = temp_drawer();
        fs::write(root.join("a.md"), "a").unwrap();
        fs::write(root.join("b.md"), "b").unwrap();
        let drawer = root.to_string_lossy().to_string();
        delete(&root, "a.md").unwrap();
        delete(&root, "b.md").unwrap();

        let items = list_trash_blocking(drawer.clone()).unwrap();
        purge_trash_blocking(drawer.clone(), items[0].id.clone()).unwrap();
        assert_eq!(list_trash_blocking(drawer.clone()).unwrap().len(), 1);

        assert_eq!(empty_trash_blocking(drawer.clone()).unwrap(), 1);
        assert!(list_trash_blocking(drawer).unwrap().is_empty());
        assert!(!root.join(TRASH_DIR).exists());

        fs::remove_dir_all(&root).ok();
    }
}
