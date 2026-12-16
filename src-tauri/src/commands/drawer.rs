// MARK#EZVE.COM
use crate::commands::{run_blocking, with_mutation_lock};
use crate::encoding;
use crate::error::{AppError, AppResult};
use crate::paths::{
    app_dir, display_path, drawer_walker, ensure_app_dirs, is_safe_relative, level_walker,
    normalize, resolve_in_drawer,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ATTACHMENT_BYTES: u64 = 100 * 1024 * 1024;
/// Recursion guard for the returned tree, not a product limit. The old value of
/// 20 silently hid files in deeper drawers (a 25-level chain lost its leaf) and
/// nothing can be expanded back, because the truncated directory came back with
/// `children: Some([])`. 64 clears any realistic note hierarchy while still
/// bounding the recursive assembly and the frontend's tree walks.
const MAX_TREE_DEPTH: usize = 64;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<Entry>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawerInfo {
    pub root: String,
    pub name: String,
    pub entries: Vec<Entry>,
    /// False when neither the program folder nor the user config folder could
    /// be prepared for attachments. The drawer is still usable for reading.
    pub app_dirs_ok: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocPayload {
    pub content: String,
    /// Modification time in ms since the epoch, or `None` when the OS could not
    /// report one. The two states must stay apart: `write_doc` treats `None` as
    /// "this tab was never stamped", not as "skip the conflict check" (E40-2).
    pub mtime: Option<u64>,
    /// `utf8` | `gbk` | `gb18030` | `big5` | `shift_jis` | `euc-jp` | `euc-kr` | `ansi`
    pub encoding: String,
    /// `lf` | `crlf`
    pub eol: String,
    pub bom: bool,
    /// True when some bytes could not be decoded and became U+FFFD.
    pub lossy: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub mtime: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentResult {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetFile {
    pub name: String,
    /// App-relative path, e.g. `themes/Nord.css`
    pub path: String,
    pub content: String,
}

/// Modification time in ms since the epoch.
///
/// `None` means the OS could not report one. It is deliberately not `0`: `0` is
/// a valid timestamp (1970) on exotic file systems, and conflating the two used
/// to disable the save conflict check entirely (E40-2).
fn mtime_ms(meta: &fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
}

fn to_rel(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

/// One walker entry that is waiting for its parent directory to be assembled.
struct Pending {
    /// Drawer-relative path, used as the key for this entry's own children.
    rel: PathBuf,
    entry: Entry,
}

/// Builds the whole drawer tree in a single walk. The ignore-aware walker
/// already yields every allowed file and directory with its type, so the old
/// implementation's second `fs::read_dir` pass per directory was pure
/// duplication (20 000 files: ~0.85 s before, ~0.67 s after in release builds).
///
/// Entries are bucketed by parent while walking and then assembled level by
/// level, which keeps the previous output exactly: directories before files,
/// case-insensitive name order, `children: Some([])` for empty directories.
fn read_tree(root: &Path) -> AppResult<Vec<Entry>> {
    let mut by_parent: HashMap<PathBuf, Vec<Pending>> = HashMap::new();
    for result in drawer_walker(root) {
        let Ok(item) = result else { continue };
        if item.depth() == 0 || item.depth() > MAX_TREE_DEPTH {
            continue;
        }
        let Ok(rel) = item.path().strip_prefix(root) else {
            continue;
        };
        let Some(entry) = walker_entry(root, &item) else {
            continue;
        };
        let parent = rel.parent().unwrap_or(Path::new("")).to_path_buf();
        by_parent.entry(parent).or_default().push(Pending {
            rel: rel.to_path_buf(),
            entry,
        });
    }
    Ok(take_level(&mut by_parent, Path::new("")))
}

/// Turns one walker entry into a tree node, or `None` for entries the tree
/// never shows (symlinks and other special files).
fn walker_entry(root: &Path, item: &ignore::DirEntry) -> Option<Entry> {
    let file_type = item.file_type()?;
    let (kind, mtime) = if file_type.is_dir() {
        ("dir", None)
    } else if file_type.is_file() {
        (
            "file",
            item.metadata().ok().and_then(|meta| mtime_ms(&meta)),
        )
    } else {
        return None;
    };
    Some(Entry {
        name: item.file_name().to_string_lossy().to_string(),
        path: to_rel(root, item.path()),
        kind: kind.into(),
        mtime,
        children: None,
    })
}

/// Assembles one directory level from the `by_parent` buckets, recursing into
/// directories and sorting each level the same way the tree has always sorted.
fn take_level(by_parent: &mut HashMap<PathBuf, Vec<Pending>>, rel: &Path) -> Vec<Entry> {
    let level = by_parent.remove(rel).unwrap_or_default();
    let mut entries: Vec<Entry> = level
        .into_iter()
        .map(|Pending { rel, mut entry }| {
            if entry.kind == "dir" {
                entry.children = Some(take_level(by_parent, &rel));
            }
            entry
        })
        .collect();
    sort_entries(&mut entries);
    entries
}

fn sort_entries(entries: &mut [Entry]) {
    entries.sort_by(|a, b| match (a.kind.as_str(), b.kind.as_str()) {
        ("dir", "file") => Ordering::Less,
        ("file", "dir") => Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
}

#[tauri::command]
pub async fn open_drawer(path: String) -> AppResult<DrawerInfo> {
    run_blocking(move || open_drawer_blocking(path)).await
}

fn open_drawer_blocking(path: String) -> AppResult<DrawerInfo> {
    let root = PathBuf::from(&path);
    if !root.is_dir() {
        return Err(AppError::coded("not_a_folder", path));
    }
    let root = root.canonicalize()?;
    // App folders (themes/templates/attachments) live next to the executable,
    // so opening a drawer stays read-only until the user edits something.
    //
    // A failure here used to be swallowed; the user only found out when a
    // pasted attachment could not be saved. The drawer still opens (reading
    // never needs these folders), but the result says it is degraded so the
    // shell can warn once instead of failing silently (A-64).
    let app_dirs_ok = ensure_app_dirs().is_ok();

    let entries = read_tree(&root)?;
    let name = root
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "Drawer".into());

    Ok(DrawerInfo {
        root: display_path(&root),
        name,
        entries,
        app_dirs_ok,
    })
}

/// Reads a single directory level lazily, honoring the same ignore rules as
/// the full tree without scanning the rest of the drawer. `rel` is the
/// drawer-relative path of the directory to read (`""` for the top level); the
/// returned entries have `children: None` so the caller expands on demand.
#[tauri::command]
pub async fn list_dir_level(drawer: String, rel: String) -> AppResult<Vec<Entry>> {
    run_blocking(move || list_dir_level_blocking(drawer, rel)).await
}

fn list_dir_level_blocking(drawer: String, rel: String) -> AppResult<Vec<Entry>> {
    let root = PathBuf::from(&drawer);
    let dir = if rel.trim().is_empty() {
        root.clone()
    } else {
        resolve_in_drawer(&root, &rel)?
    };
    if !dir.is_dir() {
        return Err(AppError::coded("not_a_folder", rel));
    }
    Ok(build_level(&root, &dir))
}

/// Builds one level of `Entry` for `dir` from a single walker pass, so
/// `.gitignore` / `.drawerignore` semantics match the full tree. Directories
/// are returned with `children: None` (lazily loaded on expand).
fn build_level(root: &Path, dir: &Path) -> Vec<Entry> {
    let mut entries = Vec::new();
    for result in level_walker(dir) {
        let Ok(item) = result else { continue };
        // `level_walker` caps the walk at two levels; only the direct children
        // of `dir` belong in this listing, and it never needs their contents.
        if item.depth() != 1 {
            continue;
        }
        let Some(entry) = walker_entry(root, &item) else {
            continue;
        };
        entries.push(entry);
    }
    sort_entries(&mut entries);
    entries
}

/// Lists read-only app assets (`themes/*.css`, `templates/*.md`) from the
/// executable's folder. Returns decoded text so the frontend never needs a
/// filesystem scope outside the drawer.
fn read_assets(root: &Path, dir_name: &str, extension: &str) -> AppResult<Vec<AssetFile>> {
    let dir = root.join(dir_name);
    let mut items = Vec::new();
    let read = match fs::read_dir(&dir) {
        Ok(read) => read,
        Err(_) => return Ok(items),
    };
    for item in read.flatten() {
        let path = item.path();
        let matches = path
            .extension()
            .map(|ext| ext.to_string_lossy().eq_ignore_ascii_case(extension))
            .unwrap_or(false);
        if !path.is_file() || !matches {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else { continue };
        let Ok(decoded) = encoding::decode(&bytes) else {
            continue;
        };
        let name = item.file_name().to_string_lossy().to_string();
        items.push(AssetFile {
            path: format!("{dir_name}/{name}"),
            content: decoded.text,
            name,
        });
    }
    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(items)
}

#[tauri::command]
pub fn list_app_assets(kind: String) -> AppResult<Vec<AssetFile>> {
    let (dir_name, extension) = match kind.as_str() {
        "themes" => ("themes", "css"),
        "templates" => ("templates", "md"),
        other => return Err(AppError::coded("asset_kind_unknown", other)),
    };
    read_assets(&ensure_app_dirs()?, dir_name, extension)
}

#[tauri::command]
pub async fn read_doc(drawer: String, rel: String) -> AppResult<DocPayload> {
    run_blocking(move || read_doc_blocking(drawer, rel)).await
}

fn read_doc_blocking(drawer: String, rel: String) -> AppResult<DocPayload> {
    let root = PathBuf::from(&drawer);
    let path = resolve_in_drawer(&root, &rel)?;
    let meta = fs::metadata(&path).map_err(|_| AppError::coded("file_missing", &rel))?;
    if !meta.is_file() {
        return Err(AppError::coded("not_a_file", &rel));
    }
    read_doc_at(&path)
}

/// Reads and decodes one file; shared by `read_doc` and `open_file`.
fn read_doc_at(path: &Path) -> AppResult<DocPayload> {
    let meta = fs::metadata(path).map_err(|_| AppError::coded("file_missing", path.display()))?;
    if !meta.is_file() {
        return Err(AppError::coded("not_a_file", path.display()));
    }
    let bytes = fs::read(path)?;
    let decoded = encoding::decode(&bytes)?;
    let eol = encoding::detect_eol(&decoded.text);
    Ok(DocPayload {
        content: encoding::normalize_eol(&decoded.text),
        mtime: mtime_ms(&meta),
        encoding: decoded.encoding,
        eol: eol.to_string(),
        bom: decoded.bom,
        lossy: decoded.lossy,
    })
}

/// 文件 ▸ 以编码重新打开: decode the same bytes as exactly `encoding`.
/// This never guesses and never writes; the caller decides whether to keep the
/// result. Invalid sequences become U+FFFD and are reported through `lossy`.
#[tauri::command]
pub async fn read_doc_as(drawer: String, rel: String, encoding: String) -> AppResult<DocPayload> {
    run_blocking(move || read_doc_as_blocking(drawer, rel, encoding)).await
}

fn read_doc_as_blocking(drawer: String, rel: String, encoding: String) -> AppResult<DocPayload> {
    if !encoding::is_supported(&encoding) {
        return Err(AppError::coded("encoding_unsupported", &encoding));
    }
    let root = PathBuf::from(&drawer);
    let path = resolve_in_drawer(&root, &rel)?;
    let meta = fs::metadata(&path).map_err(|_| AppError::coded("file_missing", &rel))?;
    if !meta.is_file() {
        return Err(AppError::coded("not_a_file", &rel));
    }
    let bytes = fs::read(&path)?;
    let decoded = encoding::decode_as(&bytes, &encoding)?;
    let eol = encoding::detect_eol(&decoded.text);
    Ok(DocPayload {
        content: encoding::normalize_eol(&decoded.text),
        mtime: mtime_ms(&meta),
        encoding: decoded.encoding,
        eol: eol.to_string(),
        bom: decoded.bom,
        lossy: decoded.lossy,
    })
}

/// Single-file mode: reads exactly one file. Its parent folder becomes the
/// read/write base; nothing is scanned or watched.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFileInfo {
    /// Canonical parent folder, forward slashes, no Windows verbatim prefix.
    pub root: String,
    /// File name relative to `root`.
    pub rel: String,
    /// Display name of the file.
    pub name: String,
    pub doc: DocPayload,
}

#[tauri::command]
pub async fn open_file(path: String) -> AppResult<OpenFileInfo> {
    run_blocking(move || open_file_blocking(path)).await
}

fn open_file_blocking(path: String) -> AppResult<OpenFileInfo> {
    let raw = PathBuf::from(&path);
    let canonical = raw
        .canonicalize()
        .map_err(|_| AppError::coded("file_missing", &path))?;
    if !canonical.is_file() {
        return Err(AppError::coded("not_a_file", &path));
    }
    let parent = canonical
        .parent()
        .ok_or_else(|| AppError::coded("file_folder_unknown", ""))?;
    let rel = canonical
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .ok_or_else(|| AppError::coded("file_name_invalid", ""))?;
    let doc = read_doc_at(&canonical)?;
    Ok(OpenFileInfo {
        root: display_path(parent),
        name: rel.clone(),
        rel,
        doc,
    })
}

/// Writes `bytes` through a sibling temporary file, then renames it over the
/// target. A crash, full disk, or network share hiccup leaves the old note
/// intact instead of truncating it mid-write.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::coded("file_folder_unknown", ""))?;
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "note".into());
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let temp = parent.join(format!(".{name}.{}.{stamp}.tmp", std::process::id()));

    let staged = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp)?;
        file.write_all(bytes)?;
        // Flush before the rename makes the new contents visible.
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = staged {
        let _ = fs::remove_file(&temp);
        return Err(AppError::Io(error));
    }
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(AppError::Io(error));
    }
    Ok(())
}

#[tauri::command]
pub async fn write_doc(
    drawer: String,
    rel: String,
    content: String,
    mtime: Option<u64>,
    force: bool,
    encoding: String,
    eol: String,
    bom: bool,
) -> AppResult<WriteResult> {
    run_blocking(move || write_doc_blocking(drawer, rel, content, mtime, force, encoding, eol, bom))
        .await
}

fn write_doc_blocking(
    drawer: String,
    rel: String,
    content: String,
    mtime: Option<u64>,
    force: bool,
    encoding: String,
    eol: String,
    bom: bool,
) -> AppResult<WriteResult> {
    with_mutation_lock(move || {
        let root = PathBuf::from(&drawer);
        let path = resolve_in_drawer(&root, &rel)?;
        // Validate before touching the filesystem: a rejected request used to leave
        // the newly created folder behind (TASKS E40-6).
        if eol != "lf" && eol != "crlf" {
            return Err(AppError::coded("eol_unsupported", &eol));
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }

        // `mtime` is the stamp the tab was opened with. `None` means no stamp was
        // ever taken (the OS refused to report one at read time); that is treated as
        // "unknown", not as "no check" — overwriting a file we never measured would
        // silently drop an edit made elsewhere (E40-2).
        if path.exists() && !force {
            let current = fs::metadata(&path).ok().and_then(|meta| mtime_ms(&meta));
            if mtime != current {
                return Err(AppError::Conflict(current.unwrap_or(0)));
            }
        }

        let with_eol = encoding::apply_eol(&content, &eol);
        let bytes = encoding::encode(&with_eol, &encoding, bom)?;
        write_atomic(&path, &bytes)?;
        let meta = fs::metadata(&path)?;
        Ok(WriteResult {
            mtime: mtime_ms(&meta),
        })
    })
}

#[tauri::command]
pub async fn create_entry(drawer: String, rel: String, kind: String) -> AppResult<()> {
    run_blocking(move || create_entry_blocking(drawer, rel, kind)).await
}

fn create_entry_blocking(drawer: String, rel: String, kind: String) -> AppResult<()> {
    with_mutation_lock(move || {
        let root = PathBuf::from(&drawer);
        let path = resolve_in_drawer(&root, &rel)?;
        if path.exists() {
            return Err(AppError::coded("path_exists", &rel));
        }
        match kind.as_str() {
            "dir" => {
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent)?;
                }
                // `create_dir`, not `create_dir_all`: the latter silently accepts an
                // existing directory, which would report success for a folder
                // somebody else just made (TASKS E40-1).
                match fs::create_dir(&path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        return Err(AppError::coded("path_exists", &rel));
                    }
                    Err(error) => return Err(AppError::Io(error)),
                }
            }
            "file" => {
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent)?;
                }
                // `create_new` instead of a plain create: the `exists()` probe above
                // and this write are not atomic, and a file that appeared in between
                // belongs to someone else (TASKS E40-1).
                match fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&path)
                {
                    Ok(_) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        return Err(AppError::coded("path_exists", &rel));
                    }
                    Err(error) => return Err(AppError::Io(error)),
                }
            }
            other => return Err(AppError::coded("entry_kind_unknown", other)),
        }
        Ok(())
    })
}

#[tauri::command]
pub async fn rename_entry(drawer: String, from: String, to: String) -> AppResult<()> {
    run_blocking(move || rename_entry_blocking(drawer, from, to)).await
}

fn rename_entry_blocking(drawer: String, from: String, to: String) -> AppResult<()> {
    with_mutation_lock(move || {
        let root = PathBuf::from(&drawer);
        let source = resolve_in_drawer(&root, &from)?;
        let target = resolve_in_drawer(&root, &to)?;
        // `rel = "."` resolves to the drawer itself; renaming it would move the
        // whole drawer out from under the open index and watcher.
        if normalize(&source) == normalize(&root) || normalize(&target) == normalize(&root) {
            return Err(AppError::coded("root_rename_blocked", ""));
        }
        if !source.exists() {
            return Err(AppError::coded("path_missing", &from));
        }
        if target.exists() {
            return Err(AppError::coded("path_exists", &to));
        }
        // Same accepted window as A-65: the probe and the rename are not atomic, and
        // a file created in between would be replaced rather than refused (TASKS
        // E40-1).
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(&source, &target)?;
        Ok(())
    })
}

/// Moves an entry into the drawer-local trash instead of deleting it
/// permanently. The trash folder is hidden from the tree/search and keeps the
/// original path so the UI can restore it.
#[tauri::command]
pub async fn delete_entry(drawer: String, rel: String) -> AppResult<()> {
    run_blocking(move || delete_entry_blocking(drawer, rel)).await
}

fn delete_entry_blocking(drawer: String, rel: String) -> AppResult<()> {
    with_mutation_lock(move || {
        let root = PathBuf::from(&drawer);
        let path = resolve_in_drawer(&root, &rel)?;
        if normalize(&path) == normalize(&root) {
            return Err(AppError::coded("root_delete_blocked", ""));
        }
        if !path.exists() {
            return Err(AppError::coded("path_missing", &rel));
        }
        crate::commands::trash::move_to_trash(&root, &path, &rel)
    })
}

fn sanitize_file_name(name: &str) -> AppResult<String> {
    let base = Path::new(name)
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .filter(|value| !value.is_empty() && value != "." && value != "..")
        .ok_or_else(|| AppError::coded("attachment_name_invalid", ""))?;
    Ok(base
        .chars()
        .map(|ch| if "<>:\"/\\|?*".contains(ch) { '_' } else { ch })
        .collect())
}

fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let candidate = dir.join(name);
    if !candidate.exists() {
        return candidate;
    }
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());
    let ext = path
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    for index in 1..10_000 {
        let candidate = dir.join(format!("{stem}-{index}{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{stem}-{}{ext}", std::process::id()))
}

#[tauri::command]
pub async fn save_attachment(
    drawer: String,
    name: String,
    data: String,
) -> AppResult<AttachmentResult> {
    run_blocking(move || save_attachment_blocking(drawer, name, data)).await
}

fn save_attachment_blocking(
    drawer: String,
    name: String,
    data: String,
) -> AppResult<AttachmentResult> {
    with_mutation_lock(move || {
        let safe_name = sanitize_file_name(&name)?;
        let bytes = STANDARD
            .decode(data.as_bytes())
            .map_err(|error| AppError::coded("attachment_decode_failed", error))?;
        // The read side (`read_attachment_file`) already refuses anything above the
        // cap, so writing it here created an attachment that could never be loaded
        // again (TASKS E40-6).
        if let Some(message) = attachment_size_error(bytes.len() as u64) {
            return Err(AppError::coded("attachment_too_large", message));
        }

        // Attachments belong to the app (next to the exe). If that folder is not
        // writable — e.g. a per-machine install under Program Files — fall back to
        // the drawer so pasting images still works.
        let attachments = match ensure_app_dirs() {
            Ok(root) => root.join("attachments"),
            Err(_) => PathBuf::from(&drawer).join("attachments"),
        };
        fs::create_dir_all(&attachments)?;

        let target = unique_path(&attachments, &safe_name);
        // Same atomic path as a note: a half-written attachment is unreadable and
        // would keep the name, so the paste silently "succeeded" with broken bytes.
        write_atomic(&target, &bytes)?;

        let stored = target
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or(safe_name);
        Ok(AttachmentResult {
            path: format!("attachments/{stored}"),
            name: stored,
        })
    })
}

/// One place for the attachment cap, so the write side and the read side can
/// never disagree and produce a file that is saved but unreadable (TASKS E40-6).
/// Returns the language-neutral size pair the `attachment_too_large` copy wants.
fn attachment_size_error(len: u64) -> Option<String> {
    (len > MAX_ATTACHMENT_BYTES).then(|| {
        format!(
            "{} MB / {} MB",
            len / (1024 * 1024),
            MAX_ATTACHMENT_BYTES / (1024 * 1024)
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::search::search_drawer_blocking;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_drawer() -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("markdrawer-test-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    // ---- single-file mode (`open_file`) ----

    #[test]
    fn open_file_returns_parent_root_and_doc_without_touching_siblings() {
        let root = temp_drawer();
        let file = root.join("AGENTS.md");
        fs::write(&file, "# Agent rules\n\nbody\n").unwrap();
        // Sibling noise in the same folder must not be read or scanned.
        for index in 0..8 {
            fs::write(root.join(format!("noise{index}.md")), "x").unwrap();
        }
        fs::create_dir_all(root.join("nested")).unwrap();
        fs::write(root.join("nested/deep.md"), "deep").unwrap();

        let info = open_file_blocking(file.to_string_lossy().to_string()).unwrap();

        let root_display = display_path(&root.canonicalize().unwrap());
        assert_eq!(info.root, root_display);
        assert_eq!(info.rel, "AGENTS.md");
        assert_eq!(info.name, "AGENTS.md");
        assert_eq!(info.doc.content, "# Agent rules\n\nbody\n");
        assert_eq!(info.doc.encoding, "utf8");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn open_file_rejects_directories_missing_and_binary_files() {
        let root = temp_drawer();
        fs::create_dir_all(root.join("sub")).unwrap();

        // a directory is not a file
        assert!(open_file_blocking(root.join("sub").to_string_lossy().to_string()).is_err());
        // a missing file
        assert!(open_file_blocking(root.join("nope.md").to_string_lossy().to_string()).is_err());
        // binary content (NUL byte) is rejected with a clear error
        let bin = root.join("x.md");
        fs::write(&bin, b"a\0b").unwrap();
        assert!(open_file_blocking(bin.to_string_lossy().to_string()).is_err());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn read_doc_as_redecodes_the_same_bytes_without_guessing() {
        let root = temp_drawer();
        let drawer = root.to_string_lossy().to_string();

        write_doc_blocking(
            drawer.clone(),
            "note.md".into(),
            "中文\n".into(),
            None,
            true,
            "gbk".into(),
            "lf".into(),
            false,
        )
        .unwrap();

        let auto = read_doc_blocking(drawer.clone(), "note.md".into()).unwrap();
        assert_eq!(auto.encoding, "gbk");
        assert_eq!(auto.content, "中文\n");
        assert!(!auto.lossy);

        // Explicit UTF-8 on GBK bytes must be lossy, never silently "fixed".
        let wrong = read_doc_as_blocking(drawer.clone(), "note.md".into(), "utf8".into()).unwrap();
        assert!(wrong.lossy);
        assert!(wrong.content.contains('\u{FFFD}'));

        // Reopening as the right encoding restores the text and reports it.
        let right = read_doc_as_blocking(drawer.clone(), "note.md".into(), "gbk".into()).unwrap();
        assert_eq!(right.content, "中文\n");
        assert_eq!(right.encoding, "gbk");
        assert!(!right.lossy);

        assert!(read_doc_as_blocking(drawer, "note.md".into(), "koi8-r".into()).is_err());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn gbk_crlf_roundtrip() {
        let root = temp_drawer();
        let drawer = root.to_string_lossy().to_string();

        write_doc_blocking(
            drawer.clone(),
            "note.md".into(),
            "中文\n第二行\n".into(),
            None,
            true,
            "gbk".into(),
            "crlf".into(),
            false,
        )
        .unwrap();

        let raw = fs::read(root.join("note.md")).unwrap();
        assert_eq!(&raw[..2], &[0xD6, 0xD0]); // 中 in GBK
        assert!(raw.windows(2).any(|pair| pair == b"\r\n"));

        let doc = read_doc_blocking(drawer, "note.md".into()).unwrap();
        assert_eq!(doc.content, "中文\n第二行\n");
        assert_eq!(doc.encoding, "gbk");
        assert_eq!(doc.eol, "crlf");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn rename_entry_refuses_the_drawer_root() {
        let root = temp_drawer();
        let drawer = root.to_string_lossy().to_string();
        fs::write(root.join("a.md"), "x").unwrap();

        // `.` resolves to the drawer itself; letting it through would move the
        // whole drawer out from under the open index and watcher (E40-1).
        let error = rename_entry_blocking(drawer.clone(), ".".into(), "moved".into()).unwrap_err();
        assert!(error.to_string().starts_with("root_rename_blocked"));
        assert!(rename_entry_blocking(drawer.clone(), "a.md".into(), ".".into()).is_err());
        assert!(
            root.join("a.md").exists(),
            "a refusal must not move anything"
        );

        // A normal rename still works.
        rename_entry_blocking(drawer, "a.md".into(), "b.md".into()).unwrap();
        assert!(root.join("b.md").exists());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn create_entry_refuses_an_existing_target_without_touching_it() {
        let root = temp_drawer();
        let drawer = root.to_string_lossy().to_string();
        fs::write(root.join("taken.md"), "keep me").unwrap();
        fs::create_dir_all(root.join("taken-dir")).unwrap();

        // The existence probe and the creation are not atomic; both kinds must
        // still refuse instead of silently succeeding on the existing entry
        // (TASKS E40-1).
        assert!(create_entry_blocking(drawer.clone(), "taken.md".into(), "file".into()).is_err());
        assert_eq!(
            fs::read_to_string(root.join("taken.md")).unwrap(),
            "keep me",
            "a refused create must not truncate the existing file"
        );
        assert!(create_entry_blocking(drawer.clone(), "taken-dir".into(), "dir".into()).is_err());

        create_entry_blocking(drawer.clone(), "new.md".into(), "file".into()).unwrap();
        assert_eq!(fs::read(root.join("new.md")).unwrap().len(), 0);
        // `create_dir` still gets its missing parent from `create_dir_all`.
        create_entry_blocking(drawer.clone(), "deep/nested".into(), "dir".into()).unwrap();
        assert!(root.join("deep/nested").is_dir());
        // An unknown kind is rejected before anything lands on disk.
        assert!(create_entry_blocking(drawer.clone(), "mystery".into(), "socket".into()).is_err());
        assert!(!root.join("mystery").exists());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn attachment_size_error_matches_the_read_cap() {
        // The write path rejects what the read path would refuse, so an
        // oversized paste cannot produce an unreadable attachment.
        assert!(attachment_size_error(MAX_ATTACHMENT_BYTES).is_none());
        assert!(attachment_size_error(MAX_ATTACHMENT_BYTES + 1).is_some());
        assert!(attachment_size_error(0).is_none());
    }

    #[test]
    fn a_stamp_less_tab_still_reports_a_conflict() {
        let root = temp_drawer();
        let drawer = root.to_string_lossy().to_string();

        let written = write_doc_blocking(
            drawer.clone(),
            "note.md".into(),
            "v1\n".into(),
            None,
            true,
            "utf8".into(),
            "lf".into(),
            false,
        )
        .unwrap();
        let stamp = written.mtime;
        assert!(stamp.is_some(), "a successful write must report a stamp");

        // The tab that wrote it carries that stamp, so the next save is clean.
        write_doc_blocking(
            drawer.clone(),
            "note.md".into(),
            "v2\n".into(),
            stamp,
            false,
            "utf8".into(),
            "lf".into(),
            false,
        )
        .unwrap();

        // A tab whose base stamp could not be read is not "unchecked": the file
        // exists and was never measured, so the write must be reported (E40-2).
        let error = write_doc_blocking(
            drawer,
            "note.md".into(),
            "v3\n".into(),
            None,
            false,
            "utf8".into(),
            "lf".into(),
            false,
        )
        .unwrap_err();
        assert!(
            error.to_string().starts_with("CONFLICT:"),
            "expected a conflict, got {error}"
        );
        assert_eq!(fs::read_to_string(root.join("note.md")).unwrap(), "v2\n");

        fs::remove_dir_all(&root).ok();
    }

    fn collect_names(entries: &[Entry], out: &mut Vec<String>) {
        for entry in entries {
            out.push(entry.name.clone());
            if let Some(children) = &entry.children {
                collect_names(children, out);
            }
        }
    }

    #[test]
    fn respects_gitignore_and_drawerignore_in_tree_and_search() {
        let root = temp_drawer();
        fs::write(root.join("keep.md"), "# keep\nneedle").unwrap();
        fs::write(root.join("secret.md"), "needle").unwrap();
        fs::write(root.join(".gitignore"), "secret.md\ndrafts/\n").unwrap();
        fs::create_dir_all(root.join("drafts")).unwrap();
        fs::write(root.join("drafts/note.md"), "needle").unwrap();
        fs::write(root.join(".drawerignore"), "private/\n").unwrap();
        fs::create_dir_all(root.join("private")).unwrap();
        fs::write(root.join("private/hidden.md"), "needle").unwrap();
        // Legacy ignore file name from the pre-rename era still works.
        fs::write(root.join(".markupignore"), "legacy/\n").unwrap();
        fs::create_dir_all(root.join("legacy")).unwrap();
        fs::write(root.join("legacy/old.md"), "needle").unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/dep.md"), "needle").unwrap();

        let drawer = root.to_string_lossy().to_string();
        let info = open_drawer_blocking(drawer.clone()).unwrap();
        let mut names = Vec::new();
        collect_names(&info.entries, &mut names);

        assert!(names.iter().any(|name| name == "keep.md"));
        assert!(!names.iter().any(|name| name == "secret.md"));
        assert!(!names.iter().any(|name| name == "note.md"));
        assert!(!names.iter().any(|name| name == "hidden.md"));
        assert!(!names.iter().any(|name| name == "old.md"));
        assert!(!names.iter().any(|name| name == "node_modules"));

        let hits = search_drawer_blocking(drawer, "needle".into(), None).unwrap();
        assert!(!hits.degraded, "the persistent index should be usable here");
        assert_eq!(hits.hits.len(), 1, "ignored files must not be searchable");
        assert_eq!(hits.hits[0].path, "keep.md");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn read_tree_sorts_levels_and_caps_depth() {
        let root = temp_drawer();
        fs::write(root.join("b.md"), "b").unwrap();
        fs::write(root.join("A.md"), "a").unwrap();
        fs::create_dir_all(root.join("Empty")).unwrap();
        fs::create_dir_all(root.join("zeta/inner")).unwrap();
        fs::write(root.join("zeta/inner/deep.md"), "d").unwrap();

        // A chain one level past the cap: the directory at the cap stays (with
        // an empty child list), anything deeper must not enter the tree.
        let mut chain = root.clone();
        for _ in 0..MAX_TREE_DEPTH + 2 {
            chain = chain.join("d");
            fs::create_dir_all(&chain).unwrap();
        }
        fs::write(chain.join("too-deep.md"), "x").unwrap();

        let entries = read_tree(&root).unwrap();
        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, vec!["d", "Empty", "zeta", "A.md", "b.md"]);
        assert_eq!(
            entries[1]
                .children
                .as_deref()
                .map(|children| children.len()),
            Some(0),
            "an empty directory keeps an empty child list"
        );

        let zeta = &entries[2];
        let inner = &zeta.children.as_ref().unwrap()[0];
        assert_eq!(inner.name, "inner");
        assert_eq!(inner.children.as_ref().unwrap()[0].name, "deep.md");

        fn chain_depth(entries: &[Entry]) -> usize {
            let mut depth = 0;
            let mut level = entries;
            loop {
                let Some(next) = level.iter().find(|entry| entry.name == "d") else {
                    return depth;
                };
                depth += 1;
                level = next.children.as_deref().unwrap_or(&[]);
            }
        }
        fn contains(entries: &[Entry], name: &str) -> bool {
            entries.iter().any(|entry| {
                entry.name == name
                    || entry
                        .children
                        .as_deref()
                        .map(|children| contains(children, name))
                        .unwrap_or(false)
            })
        }
        assert_eq!(chain_depth(&entries), MAX_TREE_DEPTH);
        assert!(!contains(&entries, "too-deep.md"));

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn read_tree_keeps_25_level_chains_visible() {
        // E10 regression: the old cap of 20 truncated a 25-level chain, so the
        // deepest note never appeared in the sidebar and the directory at the
        // cap came back with `children: Some([])`, which cannot be expanded.
        let root = temp_drawer();
        let mut chain = root.clone();
        let mut rel = String::new();
        for level in 1..=25 {
            let name = format!("l{level:02}");
            chain = chain.join(&name);
            fs::create_dir_all(&chain).unwrap();
            rel = if rel.is_empty() {
                name
            } else {
                format!("{rel}/{name}")
            };
        }
        fs::write(chain.join("bottom.md"), "# bottom").unwrap();

        let entries = read_tree(&root).unwrap();
        let mut level: &[Entry] = &entries;
        let mut walked = 0;
        loop {
            let Some(next) = level.iter().find(|entry| entry.name.starts_with('l')) else {
                break;
            };
            walked += 1;
            level = next.children.as_deref().unwrap_or(&[]);
        }
        assert_eq!(walked, 25, "every level of the chain must survive");
        assert!(
            level.iter().any(|entry| entry.name == "bottom.md"),
            "the note at the bottom of a {rel} chain must be visible"
        );

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn list_dir_level_reads_only_one_level_and_respects_ignore() {
        let root = temp_drawer();
        fs::write(root.join("top.md"), "# top\nneedle").unwrap();
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("sub/inner.md"), "needle").unwrap();
        // A deeper file that must never appear when listing one level.
        fs::create_dir_all(root.join("sub/deep")).unwrap();
        fs::write(root.join("sub/deep/hidden.md"), "needle").unwrap();
        // Ignored entries stay hidden even in a one-level listing.
        fs::create_dir_all(root.join("ignored")).unwrap();
        fs::write(root.join("ignored/skip.md"), "needle").unwrap();
        fs::write(root.join(".gitignore"), "ignored/\n").unwrap();

        let drawer = root.to_string_lossy().to_string();

        // Top level: `sub` and `top.md` show up; `ignored` is filtered out;
        // `sub`'s children are NOT populated (lazy).
        let top = list_dir_level_blocking(drawer.clone(), "".into()).unwrap();
        let top_names: Vec<&str> = top.iter().map(|entry| entry.name.as_str()).collect();
        assert!(top_names.iter().any(|name| *name == "top.md"));
        assert!(top_names.iter().any(|name| *name == "sub"));
        assert!(!top_names.iter().any(|name| *name == "ignored"));
        let sub = top.iter().find(|entry| entry.name == "sub").unwrap();
        assert_eq!(sub.kind, "dir");
        assert!(
            sub.children.is_none(),
            "lazy listing must not populate children"
        );

        // One level into `sub`: `inner.md` and the `deep` dir appear.
        let nested = list_dir_level_blocking(drawer.clone(), "sub".into()).unwrap();
        let nested_names: Vec<&str> = nested.iter().map(|entry| entry.name.as_str()).collect();
        assert!(nested_names.iter().any(|name| *name == "inner.md"));
        assert!(nested_names.iter().any(|name| *name == "deep"));

        // A directory that doesn't exist is rejected, not a silent empty list.
        assert!(list_dir_level_blocking(drawer.clone(), "nope".into()).is_err());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn list_dir_level_rejects_out_of_drawer_paths() {
        let root = temp_drawer();
        fs::write(root.join("a.md"), "x").unwrap();
        let drawer = root.to_string_lossy().to_string();

        assert!(list_dir_level_blocking(drawer.clone(), "../".into()).is_err());
        assert!(list_dir_level_blocking(drawer, "C:".into()).is_err());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn lists_app_assets_and_skips_other_extensions() {
        let root = temp_drawer();
        fs::create_dir_all(root.join("themes")).unwrap();
        fs::create_dir_all(root.join("templates")).unwrap();
        fs::write(root.join("themes/MyTheme.css"), "body { color: red }").unwrap();
        fs::write(root.join("themes/readme.txt"), "ignored").unwrap();
        fs::write(root.join("templates/日记.md"), "# 日记\n").unwrap();

        let themes = read_assets(&root, "themes", "css").unwrap();
        assert_eq!(themes.len(), 1);
        assert_eq!(themes[0].name, "MyTheme.css");
        assert_eq!(themes[0].path, "themes/MyTheme.css");
        assert_eq!(themes[0].content, "body { color: red }");

        let templates = read_assets(&root, "templates", "md").unwrap();
        assert_eq!(templates.len(), 1);
        assert_eq!(templates[0].path, "templates/日记.md");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn delete_moves_entry_into_trash() {
        let root = temp_drawer();
        fs::write(root.join("keep.md"), "# keep").unwrap();

        let drawer = root.to_string_lossy().to_string();
        delete_entry_blocking(drawer, "keep.md".into()).unwrap();

        assert!(!root.join("keep.md").exists());
        let trash = root.join(".mark-drawer-trash");
        let entries: Vec<_> = fs::read_dir(&trash).unwrap().flatten().collect();
        assert_eq!(entries.len(), 1);
        assert!(entries[0].path().join("payload").is_file());
        assert!(entries[0].path().join("meta.json").is_file());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn tantivy_finds_chinese_substrings() {
        let root = temp_drawer();
        fs::write(root.join("a.md"), "# 中文标题\n这是中文检索测试").unwrap();
        fs::write(root.join("b.md"), "无关内容").unwrap();

        let drawer = root.to_string_lossy().to_string();
        let hits = search_drawer_blocking(drawer, "中文".into(), None).unwrap();
        assert!(hits.hits.iter().any(|hit| hit.path == "a.md"));
        assert!(!hits.hits.iter().any(|hit| hit.path == "b.md"));

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn index_handles_punctuated_and_latin_queries_without_scanning() {
        let root = temp_drawer();
        fs::write(root.join("a.md"), "# Note\nfunc note:1 done").unwrap();
        fs::write(root.join("b.md"), "other").unwrap();
        let drawer = root.to_string_lossy().to_string();

        // `:` and `(` are query syntax when unquoted; the literal form must let
        // them through so the indexed path is used instead of the slow scan.
        for query in ["note:1", "func", "note:1 done", "a (b)"] {
            let hits = search_drawer_blocking(drawer.clone(), query.into(), None).unwrap();
            assert!(
                !hits.degraded,
                "{query} should be answered by the index, not a file scan"
            );
        }

        let hits = search_drawer_blocking(drawer, "note:1".into(), None).unwrap();
        assert_eq!(hits.hits.len(), 1);
        assert_eq!(hits.hits[0].path, "a.md");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn keeps_file_intact_when_encoding_cannot_represent_text() {
        let root = temp_drawer();
        let drawer = root.to_string_lossy().to_string();

        write_doc_blocking(
            drawer.clone(),
            "note.md".into(),
            "原始内容\n".into(),
            None,
            true,
            "utf8".into(),
            "lf".into(),
            false,
        )
        .unwrap();

        let result = write_doc_blocking(
            drawer.clone(),
            "note.md".into(),
            "含 emoji 🙂\n".into(),
            None,
            true,
            "gbk".into(),
            "lf".into(),
            false,
        );
        assert!(result.is_err());

        let doc = read_doc_blocking(drawer, "note.md".into()).unwrap();
        assert_eq!(doc.content, "原始内容\n");
        assert_eq!(doc.encoding, "utf8");

        fs::remove_dir_all(&root).ok();
    }
}

fn read_attachment_file(path: &Path) -> AppResult<Option<String>> {
    let Ok(meta) = fs::metadata(path) else {
        return Ok(None);
    };
    if !meta.is_file() || attachment_size_error(meta.len()).is_some() {
        return Ok(None);
    }
    let bytes = fs::read(path)?;
    Ok(Some(STANDARD.encode(bytes)))
}

/// Reads an attachment by its drawer-relative Markdown path. Drawer files win
/// (documents created before attachments became app-level still render), then
/// the app-level `attachments/` folder next to the executable is consulted.
#[tauri::command]
pub async fn read_attachment(drawer: String, rel: String) -> AppResult<Option<String>> {
    run_blocking(move || read_attachment_blocking(drawer, rel)).await
}

fn read_attachment_blocking(drawer: String, rel: String) -> AppResult<Option<String>> {
    let root = PathBuf::from(&drawer);
    if let Ok(path) = resolve_in_drawer(&root, &rel) {
        if let Some(data) = read_attachment_file(&path)? {
            return Ok(Some(data));
        }
    }
    let trimmed = rel.trim();
    if !trimmed.is_empty() && is_safe_relative(trimmed) {
        if let Some(data) = read_attachment_file(&app_dir().join(trimmed))? {
            return Ok(Some(data));
        }
    }
    Ok(None)
}
