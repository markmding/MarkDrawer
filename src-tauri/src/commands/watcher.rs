// MARK#EZVE.COM
use crate::error::{AppError, AppResult};
use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

/// Minimum gap between two `drawer:changed` / `files:changed` emissions.
/// Bursty activity (a `git pull`, a bulk save) collapses into one event.
const FLUSH_WINDOW: Duration = Duration::from_millis(200);

/// One changed path plus what happened to it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedPath {
    pub path: String,
    /// `modify` | `create` | `remove`
    pub kind: String,
}

fn event_kind(event: &notify::Event) -> String {
    if event.kind.is_create() {
        "create".into()
    } else if event.kind.is_remove() {
        "remove".into()
    } else {
        "modify".into()
    }
}

/// Coalesces fast notify callbacks: events are batched and emitted once the
/// burst goes quiet for [`FLUSH_WINDOW`].
///
/// The timer is started by the first event of a burst and flushes whatever has
/// accumulated. An earlier implementation only flushed when a *later* event
/// arrived after the window, so a single isolated change could stay pending
/// until the next unrelated change.
struct Coalescer {
    event: &'static str,
    pending: Mutex<Vec<ChangedPath>>,
}

impl Coalescer {
    fn new(event: &'static str) -> Arc<Self> {
        Arc::new(Self {
            event,
            pending: Mutex::new(Vec::new()),
        })
    }

    fn push(self: &Arc<Self>, app: &AppHandle, change: ChangedPath) {
        let should_schedule = {
            let mut pending = self.pending.lock().unwrap_or_else(|err| err.into_inner());
            pending.push(change);
            // Only the first event of a burst starts a timer; later events join
            // the same batch.
            pending.len() == 1
        };
        if !should_schedule {
            return;
        }

        let this = Arc::clone(self);
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(FLUSH_WINDOW);
            this.flush(&app);
        });
    }

    fn flush(&self, app: &AppHandle) {
        let batch = {
            let mut pending = self.pending.lock().unwrap_or_else(|err| err.into_inner());
            if pending.is_empty() {
                return;
            }
            std::mem::take(&mut *pending)
        };
        let _ = app.emit(self.event, batch);
    }
}

/// Two independent watcher slots so the recursive drawer watcher and the
/// per-file single-file watchers never kill each other. Each slot owns its own
/// coalescer so the two event streams stay independent.
///
/// `files` is acquired before `file_targets` everywhere; keeping the order
/// fixed prevents `watch_files` and `unwatch_files` from deadlocking.
#[derive(Default)]
pub struct WatcherState {
    drawer: Mutex<Option<notify::RecommendedWatcher>>,
    files: Mutex<Option<notify::RecommendedWatcher>>,
    file_targets: Mutex<Vec<PathBuf>>,
}

fn normalize_display(path: &Path) -> String {
    // Matches `paths::display_path` semantics (strip `\\?\` prefix) for the
    // case where a non-canonical path (e.g. `\\?\UNC\...`) is passed in.
    let text = path.to_string_lossy().replace('\\', "/");
    if let Some(rest) = text.strip_prefix("//?/UNC/") {
        return format!("//{rest}");
    }
    if let Some(rest) = text.strip_prefix("//?/unc/") {
        return format!("//{rest}");
    }
    text.strip_prefix("//?/").unwrap_or(&text).to_string()
}

/// Compares two paths the way a watcher event arrives: same spelling after the
/// `\\?\` prefix is stripped, and case-insensitive on Windows, where
/// `E:\Notes\a.md` and `e:\notes\A.md` are the same file.
fn same_file_key(left: &Path, right: &Path) -> bool {
    let left = normalize_display(left);
    let right = normalize_display(right);
    #[cfg(windows)]
    {
        left.to_lowercase() == right.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

/// Starts (or restarts) recursive watching for the given drawer.
/// Emits `drawer:changed` with a list of changed absolute paths.
#[tauri::command]
pub fn watch_drawer(app: AppHandle, state: State<'_, WatcherState>, root: String) -> AppResult<()> {
    let path = PathBuf::from(&root);
    if !path.is_dir() {
        return Err(AppError::coded("not_a_folder", &root));
    }

    let mut guard = state
        .drawer
        .lock()
        .map_err(|_| AppError::coded("watcher_locked", ""))?;
    // The previous registration stays in place until the new one is actually
    // running. Clearing the slot first meant a failed `recommended_watcher` or
    // `watch()` destroyed the only watcher the drawer had, and nothing ever
    // retried, so external edits silently stopped appearing (TASKS E40-5).
    let handle = app.clone();
    let coalescer = Coalescer::new("drawer:changed");
    // The search index only needs to know *that* something in the drawer
    // changed; the next query walks the tree and works out the details. Marking
    // from the raw event (rather than only for text files) also covers a folder
    // removal, whose event carries the folder path and would otherwise look like
    // an entry the index does not care about.
    let drawer_root = root.clone();
    let theme_dir = crate::paths::app_dir().join("themes");
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else { return };
        if !(event.kind.is_modify() || event.kind.is_create() || event.kind.is_remove()) {
            return;
        }
        let kind = event_kind(&event);
        for path in &event.paths {
            // Themes are watched too (to hot-reload CSS) but live outside the
            // drawer, so they can never affect the index.
            if !path.starts_with(&theme_dir) {
                crate::index::mark_dirty(&drawer_root);
            }
            coalescer.push(
                &handle,
                ChangedPath {
                    path: normalize_display(path),
                    kind: kind.clone(),
                },
            );
        }
    })
    .map_err(|error| AppError::coded("watcher_failed", error))?;

    watcher
        .watch(&path, RecursiveMode::Recursive)
        .map_err(|error| AppError::coded("watcher_failed", error))?;

    // Themes live next to the executable; watch them too so saving a .css file
    // still hot-reloads without touching the drawer.
    let themes = crate::paths::app_dir().join("themes");
    if themes.is_dir() {
        let _ = watcher.watch(&themes, RecursiveMode::Recursive);
    }

    // Only now hand the slot over: every step above can fail, and a failure
    // must leave the previous drawer watched (TASKS E40-5).
    *guard = Some(watcher);
    Ok(())
}

#[tauri::command]
pub fn unwatch_drawer(state: State<'_, WatcherState>) -> AppResult<()> {
    let mut guard = state
        .drawer
        .lock()
        .map_err(|_| AppError::coded("watcher_locked", ""))?;
    *guard = None;
    Ok(())
}

/// Watches a set of individual files (each file's own folder, non-recursively).
/// Emits `files:changed` with the changed absolute paths, filtered down to only
/// the exact files we asked for so sibling activity in the same folder never
/// triggers a spurious refresh.
#[tauri::command]
pub fn watch_files(
    app: AppHandle,
    state: State<'_, WatcherState>,
    paths: Vec<String>,
) -> AppResult<()> {
    let files: Vec<PathBuf> = paths
        .iter()
        .filter(|path| !path.contains("://"))
        .map(PathBuf::from)
        .collect();

    let mut guard = state
        .files
        .lock()
        .map_err(|_| AppError::coded("watcher_locked", ""))?;
    let mut targets_guard = state
        .file_targets
        .lock()
        .map_err(|_| AppError::coded("watcher_locked", ""))?;

    if files.is_empty() {
        // Nothing to watch is the one case that must drop the old watcher, and
        // it cannot fail.
        *guard = None;
        *targets_guard = Vec::new();
        return Ok(());
    }

    let mut set = BTreeSet::new();
    for file in &files {
        if file.is_file() {
            if let Some(parent) = file.parent() {
                set.insert(parent.to_path_buf());
            }
        }
    }

    let targets: Vec<PathBuf> = files.clone();
    let handle = app.clone();
    let coalescer = Coalescer::new("files:changed");
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else { return };
        if !(event.kind.is_modify() || event.kind.is_create() || event.kind.is_remove()) {
            return;
        }
        let kind = event_kind(&event);
        for path in &event.paths {
            // notify echoes whatever casing the watched directory reports, and
            // Windows paths are case-insensitive, so a raw `Path` comparison
            // only matched when the tab happened to be opened with the same
            // spelling (TASKS E40-7).
            if !targets.iter().any(|target| same_file_key(target, path)) {
                continue;
            }
            coalescer.push(
                &handle,
                ChangedPath {
                    path: normalize_display(path),
                    kind: kind.clone(),
                },
            );
        }
    })
    .map_err(|error| AppError::coded("watcher_failed", error))?;

    for dir in &set {
        let _ = watcher.watch(dir, RecursiveMode::NonRecursive);
    }

    // Same shape as `watch_drawer`: a failed build above must leave the
    // previous file watcher (and its targets) untouched (TASKS E40-5).
    *guard = Some(watcher);
    *targets_guard = files;
    Ok(())
}

#[tauri::command]
pub fn unwatch_files(state: State<'_, WatcherState>) -> AppResult<()> {
    let mut guard = state
        .files
        .lock()
        .map_err(|_| AppError::coded("watcher_locked", ""))?;
    *guard = None;
    let mut targets = state
        .file_targets
        .lock()
        .map_err(|_| AppError::coded("watcher_locked", ""))?;
    targets.clear();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_file_key_ignores_the_verbatim_prefix() {
        assert!(same_file_key(
            Path::new(r"\\?\E:\Notes\a.md"),
            Path::new(r"E:\Notes\a.md")
        ));
        assert!(same_file_key(
            Path::new(r"\\?\UNC\server\share\a.md"),
            Path::new(r"\\server\share\a.md")
        ));
    }

    #[cfg(windows)]
    #[test]
    fn same_file_key_is_case_insensitive_on_windows() {
        assert!(same_file_key(
            Path::new(r"E:\Notes\a.md"),
            Path::new(r"e:\notes\A.MD")
        ));
        assert!(!same_file_key(
            Path::new(r"E:\Notes\a.md"),
            Path::new(r"E:\Notes\b.md")
        ));
    }

    #[cfg(not(windows))]
    #[test]
    fn same_file_key_is_case_sensitive_elsewhere() {
        assert!(!same_file_key(
            Path::new("/notes/a.md"),
            Path::new("/notes/A.md")
        ));
    }
}
