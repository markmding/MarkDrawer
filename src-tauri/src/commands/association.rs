// MARK#EZVE.COM
//!
//! Portable-build Explorer integration. The NSIS installer registers the ProgID
//! at install time; a portable copy has no installer, so the user can opt in
//! from Settings instead. Only `HKCU\Software\Classes` is touched — never the
//! `.md\UserChoice` default, which Windows protects and which we must not
//! silently replace.
//!
//! Two independent integrations, each with its own switch:
//!  - **preview** (`MarkDrawerPreview`, `"<exe>" "%1"`): the normal association —
//!    ProgID, "打开方式" entry and a right-click verb.
//!  - **source** (`MarkDrawerSource`, `"<exe>" --source "%1"`): a right-click
//!    verb plus a second "打开方式" ProgID that always opens 源码, regardless of
//!    who owns the `.md` default.
//!
//! Verbs are written to `SystemFileAssociations\<ext>\shell\<verb>`, the class
//! Explorer consults for every file of that extension. Writing the same verb to
//! `.<ext>\shell` (what 0.10.x did) produces no menu item at all: measured on
//! Windows 11, only that class and the resolved ProgID class are read, so the
//! registration looked correct in the registry and never appeared.

use crate::error::AppResult;
use serde::Serialize;

const PROG_ID: &str = "MarkDrawer.Markdown";
/// ProgID behind the 源码 entry of the "打开方式" list.
const SOURCE_PROG_ID: &str = "MarkDrawer.Markdown.Source";
/// Class that Explorer actually reads for extension-wide verbs; see the module
/// comment. Kept as a constant so the tests and the migrator agree.
const VERB_CLASS: &str = "SystemFileAssociations";
const PREVIEW_VERB: &str = "MarkDrawerPreview";
const SOURCE_VERB: &str = "MarkDrawerSource";

/// Interface language used for the Explorer menu labels. English is part of the
/// UI, so a fixed Chinese label looked like a bug after switching languages.
/// A resource DLL with `MUIVerb` would follow Explorer's own language, but it
/// would add a binary that must be built and shipped per language.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lang {
    Zh,
    En,
}

impl Lang {
    /// Accepts the tags the frontend writes into `settings.json` (`zh`/`en`).
    /// `system` deliberately maps to `None`: only the frontend can resolve it
    /// from the WebView's language list, so startup keeps the current labels
    /// and the frontend syncs them after `settings.init()`.
    fn from_tag(tag: &str) -> Option<Self> {
        match tag {
            "zh" => Some(Self::Zh),
            "en" => Some(Self::En),
            _ => None,
        }
    }

    fn preview_label(self) -> &'static str {
        match self {
            Self::Zh => "用 MarkDrawer 打开（预览）",
            Self::En => "Open with MarkDrawer (preview)",
        }
    }

    fn source_label(self) -> &'static str {
        match self {
            Self::Zh => "用 MarkDrawer 打开（源码）",
            Self::En => "Open with MarkDrawer (source)",
        }
    }

    /// Description of the 源码 ProgID in the "打开方式" list.
    fn source_description(self) -> &'static str {
        match self {
            Self::Zh => "MarkDrawer（源码）",
            Self::En => "MarkDrawer (source)",
        }
    }
}

/// One integration's registry state.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerbStatus {
    pub registered: bool,
    /// False when the registered command points at another copy (portable
    /// folder moved); the app refreshes it on startup in that case.
    pub points_to_current_exe: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssociationStatus {
    /// False outside Windows; the UI hides the switches.
    pub supported: bool,
    pub preview: VerbStatus,
    pub source: VerbStatus,
}

#[tauri::command]
pub fn file_association_status() -> AppResult<AssociationStatus> {
    imp::status()
}

/// `target` is `"preview"` or `"source"`; the two integrations are independent.
/// `language` is the concrete interface language (`zh`/`en`), so the menu label
/// matches what the user sees in the app.
#[tauri::command]
pub fn set_file_association(
    target: String,
    enabled: bool,
    language: Option<String>,
) -> AppResult<()> {
    imp::set(&target, enabled, language.as_deref())
}

/// Rewrites the labels of an existing registration after the UI language
/// changed (or became known at startup). Registrations that point at another
/// live copy are left alone, exactly like the startup refresh.
#[tauri::command]
pub fn sync_file_association_language(language: String) -> AppResult<()> {
    imp::sync_language(&language)
}

/// Startup maintenance: a registered portable copy that moved must keep working,
/// so rewrite the command only when the user already opted in. Each integration
/// is repaired on its own.
pub fn refresh_association() -> AppResult<()> {
    imp::refresh(None)
}

#[cfg(windows)]
mod imp {
    use super::{
        AssociationStatus, Lang, VerbStatus, PREVIEW_VERB, PROG_ID, SOURCE_PROG_ID, SOURCE_VERB,
        VERB_CLASS,
    };
    use crate::error::{AppError, AppResult};
    use std::path::{Path, PathBuf};
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
    use winreg::RegKey;

    const CLASSES: &str = r"Software\Classes";
    const EXTENSIONS: [&str; 2] = [".md", ".markdown"];

    /// `current_exe` is already absolute; `canonicalize` resolves links but
    /// returns a verbatim path on Windows. `\\?\C:\...` is not valid inside a
    /// shell command or an icon path — Explorer shows it as `\\E:\...` and
    /// ShellExecute fails — so strip the prefix, mapping `\\?\UNC\server\share`
    /// back to `\\server\share`.
    fn strip_verbatim(path: PathBuf) -> PathBuf {
        let text = path.to_string_lossy().into_owned();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        match text.strip_prefix(r"\\?\") {
            Some(rest) => PathBuf::from(rest),
            None => path,
        }
    }

    fn exe_path() -> PathBuf {
        let raw = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("MarkDrawer.exe"));
        strip_verbatim(raw.canonicalize().unwrap_or(raw))
    }

    fn command_line(exe: &Path) -> String {
        format!("\"{}\" \"%1\"", exe.display())
    }

    /// The 「用 MarkDrawer 打开（源码）」 verb hands the file over with
    /// `--source`, which `launch::source_requested` turns into 源码.
    fn source_command_line(exe: &Path) -> String {
        format!("\"{}\" --source \"%1\"", exe.display())
    }

    /// Extracts the program from `"C:\...\MarkDrawer.exe" "%1"`. Unquoted
    /// legacy commands fall back to the first whitespace-delimited token.
    fn command_program(command: &str) -> Option<&str> {
        let trimmed = command.trim();
        if let Some(rest) = trimmed.strip_prefix('"') {
            let end = rest.find('"')?;
            return Some(&rest[..end]);
        }
        trimmed.split_whitespace().next()
    }

    /// Strict comparison. A command written with a verbatim `\\?\` path is
    /// deliberately reported as stale so startup rewrites it into a form
    /// Explorer and ShellExecute accept.
    fn same_exe(command: &str, exe: &Path) -> bool {
        let Some(program) = command_program(command) else {
            return false;
        };
        let expected = exe.to_string_lossy().replace('/', "\\");
        program.replace('/', "\\").eq_ignore_ascii_case(&expected)
    }

    /// Decides what a startup refresh should point the registration at:
    /// - `None` when it already points at this exe, or at another live copy
    ///   (a dev build or second extract must not steal it);
    /// - the same program without its verbatim `\\?\` prefix;
    /// - this exe when the registered program disappeared (folder moved) or the
    ///   command cannot be parsed.
    fn rewrite_target(command: &str, current: &Path) -> Option<PathBuf> {
        if same_exe(command, current) {
            return None;
        }
        let Some(program) = command_program(command) else {
            return Some(current.to_path_buf());
        };
        if program.starts_with(r"\\?\") {
            let target = strip_verbatim(PathBuf::from(program));
            return Some(if target.exists() {
                target
            } else {
                current.to_path_buf()
            });
        }
        if Path::new(program).exists() {
            None
        } else {
            Some(current.to_path_buf())
        }
    }

    /// Reads one string value of `<CLASSES>\<subkey>`; `name` is `""` for the
    /// default value. Explicit `name` is also used for menu labels.
    fn read_reg_string(subkey: &str, name: &str) -> Option<String> {
        let key = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(format!(r"{CLASSES}\{subkey}"))
            .ok()?;
        key.get_value::<String, _>(name).ok()
    }

    fn read_reg_command(subkey: &str) -> Option<String> {
        read_reg_string(subkey, "")
    }

    /// `SystemFileAssociations\<ext>\shell\<verb>` — where Explorer looks.
    fn verb_key(ext: &str, verb: &str) -> String {
        format!(r"{VERB_CLASS}\{ext}\shell\{verb}")
    }

    fn verb_command_key(ext: &str, verb: &str) -> String {
        format!(r"{}\command", verb_key(ext, verb))
    }

    /// `.<ext>\shell\<verb>` — the 0.10.x location, which Explorer ignores. Read
    /// only to migrate an existing opt-in and deleted on the next write.
    fn legacy_verb_key(ext: &str, verb: &str) -> String {
        format!(r"{ext}\shell\{verb}")
    }

    fn legacy_command_key(ext: &str, verb: &str) -> String {
        format!(r"{}\command", legacy_verb_key(ext, verb))
    }

    /// A verb counts as up to date only when the command points at `exe` *and*
    /// the menu label matches: the labels changed in 0.10.9, so a startup
    /// refresh must rewrite the label of an otherwise correct registration.
    fn verb_current(ext: &str, verb: &str, label: &str, exe: &Path) -> bool {
        let key = verb_key(ext, verb);
        read_reg_command(&format!(r"{key}\command")).is_some_and(|line| same_exe(&line, exe))
            && read_reg_string(&key, "").as_deref() == Some(label)
    }

    fn exe_file_name(exe: &Path) -> String {
        exe.file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_else(|| "MarkDrawer.exe".into())
    }

    fn classes_for_write() -> AppResult<RegKey> {
        let root = RegKey::predef(HKEY_CURRENT_USER);
        match root.open_subkey_with_flags(CLASSES, KEY_READ | KEY_WRITE) {
            Ok(key) => Ok(key),
            Err(_) => Ok(root.create_subkey(CLASSES).map_err(AppError::Io)?.0),
        }
    }

    fn icon_value(exe: &Path) -> String {
        format!("\"{}\",0", exe.display())
    }

    /// Writes one extension-wide verb: menu label, icon and command. The legacy
    /// `.<ext>\shell` copy from 0.10.x is removed in the same pass, so the switch
    /// has exactly one source of truth no matter which version enabled it.
    fn write_verb(
        classes: &RegKey,
        ext: &str,
        verb: &str,
        label: &str,
        command: &str,
        exe: &Path,
    ) -> AppResult<()> {
        let (key, _) = classes.create_subkey(verb_key(ext, verb))?;
        key.set_value("", &label)?;
        key.set_value("Icon", &icon_value(exe))?;
        let (command_key, _) = key.create_subkey("command")?;
        command_key.set_value("", &command)?;
        let _ = classes.delete_subkey_all(legacy_verb_key(ext, verb));
        Ok(())
    }

    /// Preview integration: ProgID + "打开方式" entry + explicit right-click verb.
    fn write_preview(classes: &RegKey, exe: &Path, label: &str) -> AppResult<()> {
        let command = command_line(exe);
        let exe_name = exe_file_name(exe);

        let (prog, _) = classes.create_subkey(PROG_ID)?;
        prog.set_value("", &"Markdown document")?;
        prog.set_value("DefaultIcon", &icon_value(exe))?;
        let (prog_command, _) = prog.create_subkey(r"shell\open\command")?;
        prog_command.set_value("", &command)?;

        for ext in EXTENSIONS {
            let (open_with, _) = classes.create_subkey(format!(r"{ext}\OpenWithProgids"))?;
            open_with.set_value(PROG_ID, &"")?;
            write_verb(classes, ext, PREVIEW_VERB, label, &command, exe)?;
        }

        // Applications\... makes "Open with" list this exact executable even
        // when another editor owns the .md default.
        let (app, _) = classes.create_subkey(format!(r"Applications\{exe_name}"))?;
        app.set_value("FriendlyAppName", &"MarkDrawer")?;
        let (app_command, _) = app.create_subkey(r"shell\open\command")?;
        app_command.set_value("", &command)?;
        let (supported, _) = app.create_subkey("SupportedTypes")?;
        for ext in EXTENSIONS {
            supported.set_value(ext, &"")?;
        }
        Ok(())
    }

    /// Source integration: the right-click verb plus a second ProgID, so the
    /// "打开方式" list also offers a 源码 entry. Both work next to any default
    /// handler and leave the preview registration alone.
    fn write_source(classes: &RegKey, exe: &Path, label: &str, description: &str) -> AppResult<()> {
        let source_command = source_command_line(exe);

        let (prog, _) = classes.create_subkey(SOURCE_PROG_ID)?;
        prog.set_value("", &description)?;
        prog.set_value("DefaultIcon", &icon_value(exe))?;
        let (prog_command, _) = prog.create_subkey(r"shell\open\command")?;
        prog_command.set_value("", &source_command)?;

        for ext in EXTENSIONS {
            let (open_with, _) = classes.create_subkey(format!(r"{ext}\OpenWithProgids"))?;
            open_with.set_value(SOURCE_PROG_ID, &"")?;
            write_verb(classes, ext, SOURCE_VERB, label, &source_command, exe)?;
        }
        Ok(())
    }

    /// Deletes `subkey` only when it contains neither values nor subkeys. After
    /// our own verb is removed, the shared parents (`SystemFileAssociations\<ext>`,
    /// `.<ext>\shell`, …) can be left behind empty; pruning them keeps the
    /// registry clean without ever touching a key another tool still writes to.
    /// `delete_subkey` (non-recursive) is used on purpose: it refuses to delete
    /// a key that gained content between the check and the call.
    fn delete_if_empty(classes: &RegKey, subkey: &str) {
        let Ok(key) = classes.open_subkey_with_flags(subkey, KEY_READ | KEY_WRITE) else {
            return;
        };
        let empty = key.enum_keys().next().is_none() && key.enum_values().next().is_none();
        drop(key);
        if empty {
            let _ = classes.delete_subkey(subkey);
        }
    }

    fn remove_preview(classes: &RegKey) -> AppResult<()> {
        let exe_name = exe_file_name(&exe_path());
        // These keys are this app's own registration (possibly written by an
        // earlier portable copy under the same executable name). Turning the
        // switch off means removing them; the .md UserChoice default is never
        // touched.
        let _ = classes.delete_subkey_all(PROG_ID);
        let _ = classes.delete_subkey_all(format!(r"Applications\{exe_name}"));
        for ext in EXTENSIONS {
            if let Ok(key) =
                classes.open_subkey_with_flags(format!(r"{ext}\OpenWithProgids"), KEY_WRITE)
            {
                let _ = key.delete_value(PROG_ID);
            }
            // The legacy `.<ext>\shell` copy from 0.10.x is removed here too, so
            // disabling the integration cleans up no matter which version wrote it.
            let _ = classes.delete_subkey_all(verb_key(ext, PREVIEW_VERB));
            let _ = classes.delete_subkey_all(legacy_verb_key(ext, PREVIEW_VERB));
            prune_empty_parents(classes, ext);
        }
        Ok(())
    }

    fn remove_source(classes: &RegKey) -> AppResult<()> {
        let _ = classes.delete_subkey_all(SOURCE_PROG_ID);
        for ext in EXTENSIONS {
            if let Ok(key) =
                classes.open_subkey_with_flags(format!(r"{ext}\OpenWithProgids"), KEY_WRITE)
            {
                let _ = key.delete_value(SOURCE_PROG_ID);
            }
            let _ = classes.delete_subkey_all(verb_key(ext, SOURCE_VERB));
            let _ = classes.delete_subkey_all(legacy_verb_key(ext, SOURCE_VERB));
            prune_empty_parents(classes, ext);
        }
        Ok(())
    }

    /// Bottom-up pruning for one extension. Each level is only removed when it
    /// is empty, so another tool's verbs keep the whole chain alive.
    fn prune_empty_parents(classes: &RegKey, ext: &str) {
        for path in [
            format!(r"{VERB_CLASS}\{ext}\shell"),
            format!(r"{VERB_CLASS}\{ext}"),
            format!(r"{ext}\shell"),
            format!(r"{ext}\OpenWithProgids"),
            ext.to_string(),
        ] {
            delete_if_empty(classes, &path);
        }
        // The shared root survives whenever anything else lives below it.
        delete_if_empty(classes, VERB_CLASS);
    }

    /// True when every extension-level verb is present, points at `exe` and
    /// carries the current label.
    fn verbs_current(verb: &str, label: &str, exe: &Path) -> bool {
        EXTENSIONS
            .iter()
            .all(|ext| verb_current(ext, verb, label, exe))
    }

    /// Command-only variant for `status`: a registration with the other UI
    /// language's label still points at this exe and must not look stale.
    fn verbs_point_at(verb: &str, exe: &Path) -> bool {
        EXTENSIONS.iter().all(|ext| {
            read_reg_command(&verb_command_key(ext, verb)).is_some_and(|line| same_exe(&line, exe))
        })
    }

    /// UI language recorded in `settings.json`; `None` when the file is absent,
    /// unreadable, or still on `system` (only the frontend can resolve the
    /// WebView's language list). Callers then keep the labels already written.
    fn saved_language() -> Option<Lang> {
        let path = crate::paths::data_dir()?.join("settings.json");
        let text = std::fs::read_to_string(path).ok()?;
        let value: serde_json::Value = serde_json::from_str(&text).ok()?;
        Lang::from_tag(value.get("language")?.as_str()?)
    }

    pub fn status() -> AppResult<AssociationStatus> {
        let exe = exe_path();
        let prog = read_reg_command(&format!(r"{PROG_ID}\shell\open\command"));
        let app = read_reg_command(&format!(
            r"Applications\{}\shell\open\command",
            exe_file_name(&exe)
        ));
        let preview_verb = read_reg_command(&verb_command_key(".md", PREVIEW_VERB))
            .or_else(|| read_reg_command(&verb_command_key(".markdown", PREVIEW_VERB)));
        let legacy_preview = read_reg_command(&legacy_command_key(".md", PREVIEW_VERB))
            .or_else(|| read_reg_command(&legacy_command_key(".markdown", PREVIEW_VERB)));
        let source_verb = read_reg_command(&verb_command_key(".md", SOURCE_VERB))
            .or_else(|| read_reg_command(&verb_command_key(".markdown", SOURCE_VERB)));
        let legacy_source = read_reg_command(&legacy_command_key(".md", SOURCE_VERB))
            .or_else(|| read_reg_command(&legacy_command_key(".markdown", SOURCE_VERB)));
        let source_prog = read_reg_command(&format!(r"{SOURCE_PROG_ID}\shell\open\command"));

        // Full registration means the ProgID command or the explicit preview
        // verb exists. An `Applications` entry alone may be left by an older
        // portable copy; treating it as opt-in would silently promote it.
        let preview_registered =
            prog.is_some() || preview_verb.is_some() || legacy_preview.is_some();
        let preview_current = preview_registered
            && prog.as_deref().map_or(true, |line| same_exe(line, &exe))
            && app.as_deref().map_or(true, |line| same_exe(line, &exe))
            && preview_verb
                .as_deref()
                .map_or(true, |line| same_exe(line, &exe));

        // A legacy-only registration still counts as enabled, so the switch does
        // not flip off under a 0.10.x user before migration rewrites it.
        let source_registered =
            source_verb.is_some() || legacy_source.is_some() || source_prog.is_some();
        let source_current = source_registered
            && verbs_point_at(SOURCE_VERB, &exe)
            && source_prog
                .as_deref()
                .map_or(true, |line| same_exe(line, &exe));

        Ok(AssociationStatus {
            supported: true,
            preview: VerbStatus {
                registered: preview_registered,
                points_to_current_exe: preview_current,
            },
            source: VerbStatus {
                registered: source_registered,
                points_to_current_exe: source_current,
            },
        })
    }

    pub fn set(target: &str, enabled: bool, language: Option<&str>) -> AppResult<()> {
        let classes = classes_for_write()?;
        let exe = exe_path();
        let lang = language
            .and_then(Lang::from_tag)
            .or_else(saved_language)
            .unwrap_or(Lang::Zh);
        match target {
            "preview" => {
                if enabled {
                    write_preview(&classes, &exe, lang.preview_label())
                } else {
                    remove_preview(&classes)
                }
            }
            "source" => {
                if enabled {
                    write_source(
                        &classes,
                        &exe,
                        lang.source_label(),
                        lang.source_description(),
                    )
                } else {
                    remove_source(&classes)
                }
            }
            other => Err(AppError::coded("association_unknown_target", other)),
        }
    }

    /// Applies the labels of `tag` to an existing registration. Uses the same
    /// guard as startup refresh: a registration owned by another live copy is
    /// left alone, so a dev build cannot steal the association just by starting.
    pub fn sync_language(tag: &str) -> AppResult<()> {
        match Lang::from_tag(tag) {
            Some(lang) => refresh(Some(lang)),
            None => Ok(()),
        }
    }

    pub fn refresh(language: Option<Lang>) -> AppResult<()> {
        let exe = exe_path();
        let prog = read_reg_command(&format!(r"{PROG_ID}\shell\open\command"));
        let preview_verb = read_reg_command(&verb_command_key(".md", PREVIEW_VERB))
            .or_else(|| read_reg_command(&verb_command_key(".markdown", PREVIEW_VERB)));
        let legacy_preview = read_reg_command(&legacy_command_key(".md", PREVIEW_VERB))
            .or_else(|| read_reg_command(&legacy_command_key(".markdown", PREVIEW_VERB)));
        let source_verb = read_reg_command(&verb_command_key(".md", SOURCE_VERB))
            .or_else(|| read_reg_command(&verb_command_key(".markdown", SOURCE_VERB)));
        let legacy_source = read_reg_command(&legacy_command_key(".md", SOURCE_VERB))
            .or_else(|| read_reg_command(&legacy_command_key(".markdown", SOURCE_VERB)));
        if prog.is_none()
            && preview_verb.is_none()
            && legacy_preview.is_none()
            && source_verb.is_none()
            && legacy_source.is_none()
        {
            return Ok(());
        }
        let classes = classes_for_write()?;

        // Which labels should the registration carry? An explicitly known
        // language wins; otherwise reuse what is already registered (so a
        // `system` locale never flips the menu back and forth) and only fall
        // back to Chinese when nothing was written yet.
        let lang = language.or_else(saved_language);
        let preview_label = match lang {
            Some(lang) => lang.preview_label().to_string(),
            None => read_reg_string(&verb_key(".md", PREVIEW_VERB), "")
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| Lang::Zh.preview_label().to_string()),
        };
        let source_label = match lang {
            Some(lang) => lang.source_label().to_string(),
            None => read_reg_string(&verb_key(".md", SOURCE_VERB), "")
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| Lang::Zh.source_label().to_string()),
        };
        let source_description = lang.unwrap_or(Lang::Zh).source_description().to_string();

        // Preview: repair a moved/verbatim registration as one unit, migrate the
        // invisible 0.10.x `.<ext>\shell` verb to `SystemFileAssociations`, and
        // rewrite a correct command whose label is from an older version.
        let anchor = prog
            .as_deref()
            .or(preview_verb.as_deref())
            .or(legacy_preview.as_deref());
        if let Some(command) = anchor {
            if let Some(target) = rewrite_target(command, &exe) {
                write_preview(&classes, &target, &preview_label)?;
            } else if same_exe(command, &exe)
                && (legacy_preview.is_some() || !verbs_current(PREVIEW_VERB, &preview_label, &exe))
            {
                write_preview(&classes, &exe, &preview_label)?;
            }
        }

        // Source: independent of the preview state. A registration that points at
        // another live copy (dev build, second extract) is left alone, so the copy
        // that owns it migrates it when it next starts.
        let source_anchor = source_verb.as_deref().or(legacy_source.as_deref());
        if let Some(command) = source_anchor {
            if let Some(target) = rewrite_target(command, &exe) {
                write_source(&classes, &target, &source_label, &source_description)?;
            } else if same_exe(command, &exe)
                && (legacy_source.is_some() || !verbs_current(SOURCE_VERB, &source_label, &exe))
            {
                write_source(&classes, &exe, &source_label, &source_description)?;
            }
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::super::Lang;
        use super::*;
        use std::time::{SystemTime, UNIX_EPOCH};

        #[test]
        fn strips_the_verbatim_prefix() {
            assert_eq!(
                strip_verbatim(PathBuf::from(r"\\?\C:\Tools\MarkDrawer\MarkDrawer.exe")),
                PathBuf::from(r"C:\Tools\MarkDrawer\MarkDrawer.exe")
            );
            assert_eq!(
                strip_verbatim(PathBuf::from(r"\\?\UNC\server\share\MarkDrawer.exe")),
                PathBuf::from(r"\\server\share\MarkDrawer.exe")
            );
            assert_eq!(
                strip_verbatim(PathBuf::from(r"C:\Tools\MarkDrawer\MarkDrawer.exe")),
                PathBuf::from(r"C:\Tools\MarkDrawer\MarkDrawer.exe")
            );
        }

        #[test]
        fn compares_the_command_program() {
            let exe = Path::new(r"C:\Tools\MarkDrawer\MarkDrawer.exe");
            assert!(same_exe(
                r#""C:\Tools\MarkDrawer\MarkDrawer.exe" "%1""#,
                exe
            ));
            assert!(same_exe(
                r#""c:/tools/markdrawer/MarkDrawer.exe" "%1""#,
                exe
            ));
            assert!(!same_exe(
                r#""\\?\C:\Tools\MarkDrawer\MarkDrawer.exe" "%1""#,
                exe
            ));
            assert!(!same_exe(r#""D:\Elsewhere\MarkDrawer.exe" "%1""#, exe));
            assert!(!same_exe("", exe));
        }

        #[test]
        fn rewrites_only_broken_or_missing_registrations() {
            let exe = Path::new(r"C:\Tools\MarkDrawer\MarkDrawer.exe");
            assert_eq!(
                rewrite_target(r#""C:\Tools\MarkDrawer\MarkDrawer.exe" "%1""#, exe),
                None
            );

            // A live other copy (dev build, second extract) keeps its registration.
            let live = strip_verbatim(std::env::current_exe().unwrap());
            let live_command = format!("\"{}\" \"%1\"", live.display());
            assert_eq!(rewrite_target(&live_command, exe), None);
            assert_eq!(
                rewrite_target(&format!("\"\\\\?\\{}\" \"%1\"", live.display()), exe),
                Some(live.clone())
            );

            // A moved folder or an unparseable command falls back to this exe.
            assert_eq!(
                rewrite_target(r#""C:\NoSuchFolder-0\MarkDrawer.exe" "%1""#, exe),
                Some(exe.to_path_buf())
            );
            assert_eq!(rewrite_target("", exe), Some(exe.to_path_buf()));
        }

        fn temp_classes() -> (RegKey, String) {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let name = format!(
                r"Software\MarkDrawerAssocTest-{}-{stamp}",
                std::process::id()
            );
            let root = RegKey::predef(HKEY_CURRENT_USER);
            let (classes, _) = root.create_subkey(&name).unwrap();
            (classes, name)
        }

        /// Exercises the registry round trip under an isolated `HKCU\Software`
        /// key, so the test never touches the real `.md` classes or UserChoice.
        #[test]
        fn writes_and_removes_the_registration() {
            let (classes, name) = temp_classes();

            let result = (|| -> AppResult<()> {
                write_preview(&classes, &exe_path(), Lang::Zh.preview_label())?;
                let command = classes
                    .open_subkey(format!(r"{PROG_ID}\shell\open\command"))?
                    .get_value::<String, _>("")?;
                assert!(command.contains("%1"));
                assert!(command.contains(&exe_file_name(&exe_path())));
                // Verbatim paths break Explorer's "Open with" and ShellExecute.
                assert!(!command.contains(r"\\?\"));
                assert!(same_exe(&command, &exe_path()));
                let icon = classes
                    .open_subkey(PROG_ID)?
                    .get_value::<String, _>("DefaultIcon")?;
                assert!(!icon.contains(r"\\?\"));
                assert!(classes
                    .open_subkey(r".md\OpenWithProgids")?
                    .get_value::<String, _>(PROG_ID)
                    .is_ok());
                assert!(classes
                    .open_subkey(format!(
                        r"Applications\{}\SupportedTypes",
                        exe_file_name(&exe_path())
                    ))?
                    .get_value::<String, _>(".markdown")
                    .is_ok());

                // The preview verb lives where Explorer reads it and is labelled.
                // A 0.10.x copy at the ignored `.<ext>\shell` location is seeded
                // first to prove the write removes it.
                for ext in EXTENSIONS {
                    let (legacy, _) = classes.create_subkey(legacy_verb_key(ext, PREVIEW_VERB))?;
                    legacy.set_value("", &"old label")?;
                }
                write_preview(&classes, &exe_path(), Lang::Zh.preview_label())?;
                for ext in EXTENSIONS {
                    let verb = classes.open_subkey(verb_key(ext, PREVIEW_VERB))?;
                    assert_eq!(verb.get_value::<String, _>("")?, Lang::Zh.preview_label());
                    let preview = classes
                        .open_subkey(format!(r"{}\command", verb_key(ext, PREVIEW_VERB)))?
                        .get_value::<String, _>("")?;
                    assert!(!preview.contains("--source"));
                    assert!(!preview.contains(r"\\?\"));
                    assert!(classes
                        .open_subkey(legacy_verb_key(ext, PREVIEW_VERB))
                        .is_err());
                }
                // Preview alone must not create the source integration.
                assert!(classes.open_subkey(verb_key(".md", SOURCE_VERB)).is_err());
                assert!(classes.open_subkey(SOURCE_PROG_ID).is_err());

                // Source is a separate verb and leaves the preview keys alone.
                write_source(
                    &classes,
                    &exe_path(),
                    Lang::Zh.source_label(),
                    Lang::Zh.source_description(),
                )?;
                let source_prog = classes
                    .open_subkey(format!(r"{SOURCE_PROG_ID}\shell\open\command"))?
                    .get_value::<String, _>("")?;
                assert!(source_prog.contains("--source"));
                for ext in EXTENSIONS {
                    let verb = classes.open_subkey(verb_key(ext, SOURCE_VERB))?;
                    assert_eq!(verb.get_value::<String, _>("")?, Lang::Zh.source_label());
                    let source = classes
                        .open_subkey(format!(r"{}\command", verb_key(ext, SOURCE_VERB)))?
                        .get_value::<String, _>("")?;
                    assert!(source.contains("--source"));
                    assert!(source.contains("%1"));
                    assert!(!source.contains(r"\\?\"));
                    // The second ProgID is what makes the "打开方式" list offer 源码.
                    assert!(classes
                        .open_subkey(format!(r"{ext}\OpenWithProgids"))?
                        .get_value::<String, _>(SOURCE_PROG_ID)
                        .is_ok());
                }
                assert!(classes
                    .open_subkey(format!(r"{PROG_ID}\shell\open\command"))?
                    .get_value::<String, _>("")
                    .is_ok());

                // Turning source off keeps preview; turning preview off removes
                // only its own keys.
                //
                // A foreign verb under the shared parent is seeded first: pruning
                // must only remove keys that became empty, never another tool's.
                classes.create_subkey(format!(r"{VERB_CLASS}\.md\shell\OtherApp"))?;
                remove_source(&classes)?;
                for ext in EXTENSIONS {
                    assert!(classes.open_subkey(verb_key(ext, SOURCE_VERB)).is_err());
                    assert!(classes
                        .open_subkey(format!(r"{ext}\OpenWithProgids"))?
                        .get_value::<String, _>(SOURCE_PROG_ID)
                        .is_err());
                }
                assert!(classes.open_subkey(SOURCE_PROG_ID).is_err());
                assert!(classes.open_subkey(PROG_ID).is_ok());

                remove_preview(&classes)?;
                assert!(classes.open_subkey(PROG_ID).is_err());
                for ext in EXTENSIONS {
                    assert!(classes.open_subkey(verb_key(ext, PREVIEW_VERB)).is_err());
                }
                // The foreign verb keeps `.md` and its parents alive.
                assert!(classes
                    .open_subkey(format!(r"{VERB_CLASS}\.md\shell\OtherApp"))
                    .is_ok());
                // `.markdown` had nothing else, so its chain is gone entirely.
                assert!(classes
                    .open_subkey(format!(r"{VERB_CLASS}\.markdown"))
                    .is_err());
                assert!(classes.open_subkey(".markdown").is_err());

                // Once the foreign verb is gone, the next pass prunes the rest.
                classes.delete_subkey_all(format!(r"{VERB_CLASS}\.md\shell\OtherApp"))?;
                remove_preview(&classes)?;
                for ext in EXTENSIONS {
                    assert!(classes.open_subkey(ext).is_err());
                    assert!(classes.open_subkey(format!(r"{VERB_CLASS}\{ext}")).is_err());
                }
                assert!(classes.open_subkey(VERB_CLASS).is_err());
                Ok(())
            })();

            let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(&name);
            result.unwrap();
        }

        /// The menu labels follow the UI language; a registration with the other
        /// language's label is stale but still points at this exe.
        #[test]
        fn writes_labels_in_the_requested_language() {
            let (classes, name) = temp_classes();

            let result = (|| -> AppResult<()> {
                let exe = exe_path();
                write_preview(&classes, &exe, Lang::En.preview_label())?;
                write_source(
                    &classes,
                    &exe,
                    Lang::En.source_label(),
                    Lang::En.source_description(),
                )?;
                for ext in EXTENSIONS {
                    assert_eq!(
                        classes
                            .open_subkey(verb_key(ext, PREVIEW_VERB))?
                            .get_value::<String, _>("")?,
                        Lang::En.preview_label()
                    );
                    assert_eq!(
                        classes
                            .open_subkey(verb_key(ext, SOURCE_VERB))?
                            .get_value::<String, _>("")?,
                        Lang::En.source_label()
                    );
                }
                assert_eq!(
                    classes
                        .open_subkey(SOURCE_PROG_ID)?
                        .get_value::<String, _>("")?,
                    Lang::En.source_description()
                );
                // `verbs_current` / `verbs_point_at` read the real
                // `HKCU\Software\Classes` hive, so they are not asserted here;
                // the labels above already prove what a rewrite would write.
                Ok(())
            })();

            let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(&name);
            result.unwrap();
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{AssociationStatus, VerbStatus};
    use crate::error::{AppError, AppResult};

    fn unavailable() -> VerbStatus {
        VerbStatus {
            registered: false,
            points_to_current_exe: false,
        }
    }

    pub fn status() -> AppResult<AssociationStatus> {
        Ok(AssociationStatus {
            supported: false,
            preview: unavailable(),
            source: unavailable(),
        })
    }

    pub fn set(_target: &str, _enabled: bool, _language: Option<&str>) -> AppResult<()> {
        Err(AppError::coded("association_windows_only", ""))
    }

    pub fn sync_language(_tag: &str) -> AppResult<()> {
        Ok(())
    }

    pub fn refresh(_language: Option<super::Lang>) -> AppResult<()> {
        Ok(())
    }
}
