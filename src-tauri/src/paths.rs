// MARK#EZVE.COM
use crate::error::{AppError, AppResult};
use ignore::{Walk, WalkBuilder};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

/// Directories that never show up in the tree or the search index.
pub const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".obsidian",
    ".trash",
    ".markup",
    ".mark-drawer-trash",
    // Trash folder used before the MarkDrawer rename; still hidden so old
    // drawers look clean.
    ".markup-trash",
];

/// Forward-slashed path without Windows' verbatim prefix.
///
/// `canonicalize()` returns `\\?\C:\...` (and `\\?\UNC\server\share` for
/// network paths), which is correct for IO but ugly in the UI and awkward to
/// compare against paths supplied by Explorer.
pub fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if let Some(rest) = text.strip_prefix("//?/UNC/") {
        return format!("//{rest}");
    }
    if let Some(rest) = text.strip_prefix("//?/unc/") {
        return format!("//{rest}");
    }
    text.strip_prefix("//?/").unwrap_or(&text).to_string()
}

/// Lexically normalizes a path (no filesystem access, so it also works for
/// paths that do not exist yet). Resolves `.` and `..` components.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// True when `path` is a symbolic link, Windows junction, or another reparse
/// point. Missing paths report `false`.
fn is_link_like(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Joins a drawer-relative path and guarantees the result stays inside the
/// drawer — the core of the F1 security rule.
///
/// Lexical normalization alone is not enough: a symlink or NTFS junction inside
/// the drawer can point outside it while its textual path still starts with the
/// drawer root. Every existing component below the root is therefore checked
/// for a reparse point.
pub fn resolve_in_drawer(drawer: &Path, rel: &str) -> AppResult<PathBuf> {
    let rel = rel.trim();
    if rel.is_empty() {
        return Err(AppError::coded("path_empty", ""));
    }
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return Err(AppError::OutsideDrawer(rel.to_string()));
    }
    let drawer_norm = normalize(drawer);
    let target = normalize(&drawer_norm.join(rel_path));
    if !target.starts_with(&drawer_norm) {
        return Err(AppError::OutsideDrawer(rel.to_string()));
    }

    if let Ok(inside) = target.strip_prefix(&drawer_norm) {
        let mut probe = drawer_norm.clone();
        for component in inside.components() {
            if let Component::Normal(part) = component {
                probe.push(part);
                if is_link_like(&probe) {
                    return Err(AppError::OutsideDrawer(rel.to_string()));
                }
            }
        }
    }

    Ok(target)
}

/// Drawer traversal that honors `.gitignore`, `.ignore`, `.drawerignore` and
/// the legacy `.markupignore` name.
///
/// - `require_git(false)`: apply `.gitignore` even when the folder is not a repo
/// - `parents(false)`: never read ignore files outside the drawer
/// - `git_global(false)`: ignore the user's global git excludes
/// - hidden files are skipped; hard-coded build folders are pruned as well
pub fn drawer_walker(root: &Path) -> Walk {
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(true)
        .parents(false)
        .ignore(true)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false);
    builder.add_custom_ignore_filename(".drawerignore");
    builder.add_custom_ignore_filename(".markupignore");
    builder.filter_entry(|entry| {
        if entry.depth() == 0 {
            return true;
        }
        let name = entry.file_name().to_string_lossy();
        !SKIP_DIRS.contains(&name.as_ref())
    });
    builder.build()
}

/// Traversal with the same ignore rules as [`drawer_walker`] but capped to one
/// level, so a lazily-expanded directory never forces the rest of the drawer
/// to be scanned. `max_depth(Some(2))` lets the walker descend exactly into the
/// requested directory's children.
pub fn level_walker(root: &Path) -> Walk {
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(true)
        .parents(false)
        .ignore(true)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .max_depth(Some(2));
    builder.add_custom_ignore_filename(".drawerignore");
    builder.add_custom_ignore_filename(".markupignore");
    builder.filter_entry(|entry| {
        if entry.depth() == 0 {
            return true;
        }
        let name = entry.file_name().to_string_lossy();
        !SKIP_DIRS.contains(&name.as_ref())
    });
    builder.build()
}

/// Folders owned by the application, not by the drawer. They live next to the
/// executable so opening a note never scatters app folders into the user's
/// document folders.
pub const APP_DIRS: &[&str] = &["attachments", "themes", "templates"];

/// App-managed data (settings, later the search index). `primary` is `<exe>/data`
/// so portable installs carry their data with the executable; when that folder
/// cannot be written (e.g. Program Files), `fallback` — the OS user-space app
/// directory, named `com.ezve.markdrawer` by Tauri's identifier — is used and
/// mirrored under the same `data/` layout.
pub const DATA_DIR_NAME: &str = "data";

fn can_write_dir(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".mk-write-test-{}", std::process::id()));
    let ok = fs::write(&probe, b"ok").is_ok();
    let _ = fs::remove_file(&probe);
    ok
}

/// Which of the two canonical data roots is actually usable. `Unavailable`
/// means neither could be probed, so the UI must not claim one is active.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataDirState {
    Primary,
    Fallback,
    Unavailable,
}

/// Process-wide resolved data directory, initialised once at startup so the
/// search index and the settings file always share the same root.
static DATA_DIR: OnceLock<(PathBuf, DataDirState)> = OnceLock::new();

/// Probes the two complete data directories and reports which one is usable.
///
/// Both arguments are already the final `.../data` paths: this function never
/// appends [`DATA_DIR_NAME`] again, so a caller passing a directory that
/// already ends in `data` cannot accidentally produce `data/data`.
pub fn probe_data_dir(primary: &Path, fallback: Option<&Path>) -> (PathBuf, DataDirState) {
    if can_write_dir(primary) {
        return (primary.to_path_buf(), DataDirState::Primary);
    }
    if let Some(fallback) = fallback {
        if can_write_dir(fallback) {
            return (fallback.to_path_buf(), DataDirState::Fallback);
        }
    }
    // Last resort: still return primary so callers surface the real write error.
    (primary.to_path_buf(), DataDirState::Unavailable)
}

pub fn init_data_dir(primary: &Path, fallback: Option<&Path>) {
    let _ = DATA_DIR.set(probe_data_dir(primary, fallback));
}

pub fn data_dir() -> Option<&'static PathBuf> {
    DATA_DIR.get().map(|(path, _)| path)
}

/// Resolved root plus the reason it was chosen; `None` before startup resolves it.
pub fn data_root() -> Option<(&'static Path, DataDirState)> {
    DATA_DIR.get().map(|(path, state)| (path.as_path(), *state))
}

/// Directory containing the running executable (falls back to the CWD when the
/// executable path is unavailable, which only happens in exotic embedders).
pub fn app_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Theme files embedded at build time and seeded next to the executable on
/// first run. Existing files are never overwritten, so edits and deletions
/// made by the user are respected.
const BUILTIN_THEMES: &[(&str, &str)] = &[
    ("Catppuccin.css", include_str!("../themes/Catppuccin.css")),
    ("GitHub.css", include_str!("../themes/GitHub.css")),
    ("Material.css", include_str!("../themes/Material.css")),
    ("Monokai-Pro.css", include_str!("../themes/Monokai-Pro.css")),
    ("Nord.css", include_str!("../themes/Nord.css")),
];

fn seed_builtin_themes(root: &Path) -> AppResult<()> {
    let dir = root.join("themes");
    for (name, css) in BUILTIN_THEMES {
        let path = dir.join(name);
        if path.exists() {
            continue;
        }
        fs::write(&path, css)?;
    }
    Ok(())
}

/// Ready-to-use note templates embedded at build time and seeded the same way
/// as the themes: first run only, never overwriting edits.
///
/// File names are ASCII on purpose: the template name becomes the note name in
/// a `新文档` dropdown, and a Chinese name turns into mojibake in the file
/// pickers and archives of some systems.
const BUILTIN_TEMPLATES: &[(&str, &str)] = &[
    ("note.md", include_str!("../templates/note.md")),
    ("daily.md", include_str!("../templates/daily.md")),
    ("todo.md", include_str!("../templates/todo.md")),
    ("meeting.md", include_str!("../templates/meeting.md")),
    ("project.md", include_str!("../templates/project.md")),
    ("book.md", include_str!("../templates/book.md")),
];

/// Earlier builds seeded Chinese file names. They are renamed in place rather
/// than re-seeded, so a user who edited a template keeps the edit and does not
/// end up with two copies of the same template.
const LEGACY_TEMPLATE_NAMES: &[(&str, &str)] = &[
    ("笔记.md", "note.md"),
    ("每日笔记.md", "daily.md"),
    ("任务清单.md", "todo.md"),
    ("会议记录.md", "meeting.md"),
    ("项目笔记.md", "project.md"),
    ("读书笔记.md", "book.md"),
];

/// Moves a pre-0.7 template to its ASCII name. Skipped when the new name
/// already exists, so a hand-made `note.md` is never clobbered.
fn migrate_legacy_templates(dir: &Path) -> AppResult<()> {
    for (old, new) in LEGACY_TEMPLATE_NAMES {
        let from = dir.join(old);
        let to = dir.join(new);
        if from.exists() && !to.exists() {
            fs::rename(&from, &to)?;
        }
    }
    Ok(())
}

fn seed_builtin_templates(root: &Path) -> AppResult<()> {
    let dir = root.join("templates");
    migrate_legacy_templates(&dir)?;
    for (name, markdown) in BUILTIN_TEMPLATES {
        let path = dir.join(name);
        if path.exists() {
            continue;
        }
        fs::write(&path, markdown)?;
    }
    Ok(())
}

pub fn ensure_app_dirs() -> AppResult<PathBuf> {
    let root = app_dir();
    for dir in APP_DIRS {
        fs::create_dir_all(root.join(dir))?;
    }
    seed_builtin_themes(&root)?;
    seed_builtin_templates(&root)?;
    Ok(root)
}

/// True when a relative export path contains no absolute prefix or `..`.
pub fn is_safe_relative(rel: &str) -> bool {
    let path = Path::new(rel);
    !path.is_absolute()
        && path
            .components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_verbatim_prefix_from_display_paths() {
        // Verbatim prefix is two backslashes, i.e. `\\?\D:\...` on the wire.
        let drive = format!("{}{}", r"\\", r"?\D:\notes\drawer");
        let unc = format!("{}{}", r"\\", r"?\UNC\server\share\drawer");
        assert_eq!(display_path(Path::new(&drive)), "D:/notes/drawer");
        assert_eq!(display_path(Path::new(&unc)), "//server/share/drawer");
        assert_eq!(display_path(Path::new(r"D:\notes")), "D:/notes");
    }

    #[test]
    fn safe_relative_rejects_traversal_and_absolute_paths() {
        assert!(is_safe_relative("notes/a.md"));
        assert!(!is_safe_relative("../a.md"));
        assert!(!is_safe_relative(r"D:\a.md"));
    }

    #[test]
    fn probe_data_dir_reports_primary_fallback_and_unavailable() {
        let root =
            std::env::temp_dir().join(format!("markdrawer-data-probe-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let primary = root.join("primary").join(DATA_DIR_NAME);
        let fallback = root.join("fallback").join(DATA_DIR_NAME);

        assert_eq!(
            probe_data_dir(&primary, Some(&fallback)),
            (primary.clone(), DataDirState::Primary)
        );

        // A file where a directory belongs makes `create_dir_all` fail, which is
        // how a read-only install location behaves for this probe.
        let blocked = root.join("blocked");
        fs::write(&blocked, b"x").unwrap();
        let unwritable = blocked.join(DATA_DIR_NAME);
        assert_eq!(
            probe_data_dir(&unwritable, Some(&fallback)),
            (fallback.clone(), DataDirState::Fallback)
        );
        assert_eq!(
            probe_data_dir(&unwritable, None),
            (unwritable.clone(), DataDirState::Unavailable)
        );

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn seeds_builtin_themes_without_overwriting_user_edits() {
        let root =
            std::env::temp_dir().join(format!("markdrawer-theme-seed-{}", std::process::id()));
        fs::create_dir_all(root.join("themes")).unwrap();

        seed_builtin_themes(&root).unwrap();
        let files: Vec<String> = fs::read_dir(root.join("themes"))
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files.len(), BUILTIN_THEMES.len());
        assert!(files.iter().any(|name| name == "Nord.css"));

        fs::write(root.join("themes/Nord.css"), "/* 用户修改 */").unwrap();
        seed_builtin_themes(&root).unwrap();
        let content = fs::read_to_string(root.join("themes/Nord.css")).unwrap();
        assert_eq!(content, "/* 用户修改 */");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn seeds_builtin_templates_without_overwriting_user_edits() {
        let root =
            std::env::temp_dir().join(format!("markdrawer-template-seed-{}", std::process::id()));
        fs::create_dir_all(root.join("templates")).unwrap();

        seed_builtin_templates(&root).unwrap();
        let files: Vec<String> = fs::read_dir(root.join("templates"))
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files.len(), BUILTIN_TEMPLATES.len());
        assert!(files.iter().any(|name| name == "meeting.md"));
        let meeting = fs::read_to_string(root.join("templates/meeting.md")).unwrap();
        assert!(meeting.contains("## 行动项"));
        // Every template carries a bilingual title and the usage block.
        for (name, _) in BUILTIN_TEMPLATES {
            let body = fs::read_to_string(root.join("templates").join(name)).unwrap();
            assert!(body.starts_with("# "), "{name} needs a title");
            assert!(body.contains(" / "), "{name} needs a bilingual title");
            assert!(
                body.contains("怎么用 / How to use"),
                "{name} needs the usage block"
            );
            assert!(
                body.contains("[~]"),
                "{name} should demo the three-state task"
            );
        }

        fs::write(root.join("templates/note.md"), "# 我的模板\n").unwrap();
        seed_builtin_templates(&root).unwrap();
        let content = fs::read_to_string(root.join("templates/note.md")).unwrap();
        assert_eq!(content, "# 我的模板\n");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn renames_legacy_chinese_templates_in_place() {
        let root =
            std::env::temp_dir().join(format!("markdrawer-template-rename-{}", std::process::id()));
        let dir = root.join("templates");
        fs::create_dir_all(&dir).unwrap();
        // A user-edited legacy template: the content must survive the rename.
        fs::write(dir.join("笔记.md"), "# 我改过的模板\n").unwrap();

        seed_builtin_templates(&root).unwrap();

        assert!(!dir.join("笔记.md").exists());
        let moved = fs::read_to_string(dir.join("note.md")).unwrap();
        assert_eq!(moved, "# 我改过的模板\n");
        let files: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files.len(), BUILTIN_TEMPLATES.len());

        fs::remove_dir_all(&root).ok();
    }
}
