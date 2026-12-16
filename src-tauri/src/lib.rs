// MARK#EZVE.COM
mod commands;
mod encoding;
mod error;
mod index;
mod launch;
mod paths;

pub use commands::*;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

/// A document handed over before the frontend could open it: Windows launches
/// us as `MarkDrawer.exe ["--source"] "C:\notes\a.md"`. `mode` carries the
/// Explorer verb so a running window opens the file on the right surface.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenFileRequest {
    path: String,
    mode: Option<&'static str>,
}

/// First documents handed over by Windows (double-click / "open with" / CLI)
/// before the webview was ready to receive the `open-file` event.
///
/// A queue, not a single slot: Windows happily forwards several files while the
/// first window is still booting, and the previous single slot kept only the
/// LAST one — every earlier double-click silently vanished. `take_launch_files`
/// drains the whole queue so the frontend can open all of them.
#[derive(Default)]
struct LaunchState(Mutex<Vec<OpenFileRequest>>);

#[tauri::command]
fn take_launch_files(state: tauri::State<'_, LaunchState>) -> Vec<OpenFileRequest> {
    state
        .0
        .lock()
        .map(|mut queue| std::mem::take(&mut *queue))
        .unwrap_or_default()
}

/// Hands a path to the frontend: remembers it until the webview asks, and
/// notifies an already-running window. Both paths are needed — the event is
/// lost when it fires before the JS listener exists, the queue survives it.
fn queue_launch_file(app: &tauri::AppHandle, path: PathBuf, source: bool) {
    let request = OpenFileRequest {
        path: path.to_string_lossy().to_string(),
        mode: if source { Some("source") } else { None },
    };
    if let Some(state) = app.try_state::<LaunchState>() {
        if let Ok(mut queue) = state.0.lock() {
            // Same path twice in a row (double double-click) is one open.
            if queue.last().map(|last| last.path == request.path) != Some(true) {
                queue.push(request.clone());
            }
        }
    }
    let _ = app.emit("open-file", request);
}

/// Whether the user has already put the window away since launch.
///
/// The window is created hidden and the frontend reveals it after its first
/// paint; a six-second watchdog is the way back when that never happens. Without
/// this flag the watchdog also undid a deliberate "close to tray" performed
/// during those six seconds (E40-9).
#[derive(Default)]
struct StartupGate {
    hidden_by_user: AtomicBool,
}

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Tray icon id; `sync_tray` uses it to update visibility and labels.
const TRAY_ID: &str = "main-tray";

/// What the shell registration must look like after a `sync_tray` request.
#[derive(Debug, PartialEq, Eq)]
enum TrayAction {
    /// Create the icon (the feature is on and nothing is registered).
    Register,
    /// Keep the icon, refresh labels and make sure it is shown.
    Update,
    /// Delete the registration entirely.
    Unregister,
    /// Nothing to do.
    None,
}

/// The single decision behind the tray lifecycle.
///
/// `tray-icon` registers the icon **visible** when it is built (its Windows
/// backend hard-codes `visible: true`) and only sends `NIM_DELETE` when the last
/// handle is dropped, so hiding with `set_visible(false)` leaves an entry behind
/// in Explorer. That entry is what piled up as ghost icons across launches
/// (`docs/AUDIT.md` A-82): while the feature is off there must be **no
/// registration at all**, not a hidden one.
fn tray_plan(registered: bool, enabled: bool) -> TrayAction {
    match (registered, enabled) {
        (false, true) => TrayAction::Register,
        (true, true) => TrayAction::Update,
        (true, false) => TrayAction::Unregister,
        (false, false) => TrayAction::None,
    }
}

/// Tray bookkeeping. `registered` must mirror the shell, and the labels are kept
/// so `hide_main_window` can create the icon in the current UI language rather
/// than the compile-time Chinese ones.
#[derive(Default)]
struct TrayState {
    registered: bool,
    labels: Option<(String, String, String)>,
}

impl TrayState {
    /// Labels to build the menu with, falling back to the defaults the tray has
    /// always used. `MarkDrawer` is a brand literal kept in sync with
    /// `tray.tooltip` in both locale files (AGENTS: brand naming).
    fn labels(&self) -> (String, String, String) {
        self.labels
            .clone()
            .unwrap_or_else(|| ("显示主窗口".into(), "退出".into(), "MarkDrawer".into()))
    }
}

/// Builds the tray icon **shown**. Callers only do this while close-to-tray is on.
fn build_tray(
    app: &tauri::AppHandle,
    show_label: &str,
    quit_label: &str,
    tooltip: &str,
) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "tray-show", show_label, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", quit_label, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip(tooltip)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray-show" => focus_main_window(app),
            "tray-quit" => {
                // Restore the window first: the frontend's save gate may surface
                // a conflict banner, which must not be hidden in the tray.
                focus_main_window(app);
                let _ = app.emit("request-quit", ());
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

/// Removes the registration so Explorer forgets the icon.
///
/// `remove_tray_by_id` hands back the handle, and the icon only disappears when
/// the **last** reference drops — so it must be released here and never stored.
fn destroy_tray(app: &tauri::AppHandle) {
    if let Some(tray) = app.remove_tray_by_id(TRAY_ID) {
        let _ = tray.set_visible(false);
        drop(tray);
    }
    if let Some(state) = app.try_state::<Mutex<TrayState>>() {
        state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .registered = false;
    }
}

/// Aligns the shell registration with `enabled`. Rebuilding the menu (instead of
/// storing item handles) keeps the labels in sync without extra shared state.
fn apply_tray(
    app: &tauri::AppHandle,
    enabled: bool,
    show_label: &str,
    quit_label: &str,
    tooltip: &str,
) -> tauri::Result<()> {
    let action = {
        let state = app.state::<Mutex<TrayState>>();
        let guard = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        tray_plan(guard.registered, enabled)
    };

    match action {
        TrayAction::None => {}
        TrayAction::Unregister => destroy_tray(app),
        TrayAction::Register => {
            build_tray(app, show_label, quit_label, tooltip)?;
            let state = app.state::<Mutex<TrayState>>();
            state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .registered = true;
        }
        TrayAction::Update => match app.tray_by_id(TRAY_ID) {
            Some(tray) => {
                let show = MenuItem::with_id(app, "tray-show", show_label, true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "tray-quit", quit_label, true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show, &quit])?;
                tray.set_menu(Some(menu))?;
                tray.set_tooltip(Some(tooltip))?;
                tray.set_visible(true)?;
            }
            // Lost between the plan and here (or registered by an older path):
            // rebuild so `registered` never claims something the shell lacks.
            None => {
                build_tray(app, show_label, quit_label, tooltip)?;
                let state = app.state::<Mutex<TrayState>>();
                state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .registered = true;
            }
        },
    }

    let state = app.state::<Mutex<TrayState>>();
    let mut guard = state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.labels = Some((
        show_label.to_string(),
        quit_label.to_string(),
        tooltip.to_string(),
    ));
    Ok(())
}

#[tauri::command]
fn sync_tray(
    app: tauri::AppHandle,
    enabled: bool,
    show_label: String,
    quit_label: String,
    tooltip: String,
) -> Result<(), String> {
    apply_tray(&app, enabled, &show_label, &quit_label, &tooltip).map_err(|error| error.to_string())
}

/// Reveals the window once the frontend has painted its first frame. The window
/// is created hidden (`visible: false`) so the ~1 s WebView2 bootstrap cannot
/// flash a white rectangle; if the frontend fails before calling this, the
/// startup watchdog in `setup` still shows it.
#[tauri::command]
fn show_main_window(app: tauri::AppHandle) {
    focus_main_window(&app);
}

/// Hides the window to the tray. Returns false when no tray icon can exist, so
/// the frontend can fall back to quitting instead of stranding the process.
#[tauri::command]
fn hide_main_window(app: tauri::AppHandle) -> Result<bool, String> {
    let registered = app
        .state::<Mutex<TrayState>>()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .registered;
    if !registered {
        // Defensive: if the frontend's sync never ran (or failed), create the icon
        // now rather than hiding the only window with no way to bring it back.
        let (show, quit, tooltip) = app
            .state::<Mutex<TrayState>>()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .labels();
        if build_tray(&app, &show, &quit, &tooltip).is_err() {
            return Ok(false);
        }
        app.state::<Mutex<TrayState>>()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .registered = true;
    } else if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_visible(true).map_err(|error| error.to_string())?;
    }
    if let Some(window) = app.get_webview_window("main") {
        // Remember the deliberate hide before the window disappears: the
        // startup watchdog would otherwise pop it back up within six seconds.
        app.state::<StartupGate>()
            .hidden_by_user
            .store(true, Ordering::SeqCst);
        window.hide().map_err(|error| error.to_string())?;
    }
    Ok(true)
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    // Delete the registration before leaving: a process that exits without
    // `NIM_DELETE` leaves a ghost icon in Explorer until the user hovers it.
    destroy_tray(&app);
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Must be registered first: a second launch forwards its argv here and
        // exits, so double-clicking files reuses the open window.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let source = launch::source_requested(argv.clone());
            if let Some(path) = launch::file_from_args(argv, Some(Path::new(&cwd))) {
                queue_launch_file(app, path, source);
            }
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(WatcherState::default())
        .manage(LaunchState::default())
        .manage(StartupGate::default())
        .manage(Mutex::new(TrayState::default()))
        .invoke_handler(tauri::generate_handler![
            open_drawer,
            list_dir_level,
            open_file,
            read_doc,
            read_doc_as,
            write_doc,
            create_entry,
            rename_entry,
            delete_entry,
            list_trash,
            restore_trash,
            purge_trash,
            empty_trash,
            file_association_status,
            set_file_association,
            sync_file_association_language,
            settings_data_dir,
            load_settings,
            save_settings,
            quarantine_settings,
            load_session,
            save_session,
            drawer_index_status,
            clear_drawer_index,
            rebuild_drawer_index,
            save_attachment,
            read_attachment,
            list_app_assets,
            search_drawer,
            watch_drawer,
            unwatch_drawer,
            watch_files,
            unwatch_files,
            write_export_files,
            write_export_file,
            list_printers,
            print_document,
            print_to_pdf,
            take_launch_files,
            sync_tray,
            show_main_window,
            hide_main_window,
            exit_app
        ])
        .setup(|app| {
            // Resolve the app data root once: settings and the search index
            // must use the same directory (exe/data, or the user-space fallback).
            // Both arguments are complete data directories; the fallback is
            // optional because `app_config_dir()` can fail on locked-down hosts.
            let fallback = app
                .path()
                .app_config_dir()
                .ok()
                .map(|dir| dir.join(paths::DATA_DIR_NAME));
            paths::init_data_dir(
                &paths::app_dir().join(paths::DATA_DIR_NAME),
                fallback.as_deref(),
            );
            // Drop index directories from the old hashing scheme; the search
            // path rebuilds them on demand.
            index::purge_legacy_dirs();
            // Shared app folders live next to the executable, never in drawers.
            if let Err(error) = paths::ensure_app_dirs() {
                eprintln!("无法创建程序目录资源文件夹：{error}");
            }
            // No tray icon is created here on purpose: registering one that is
            // merely *hidden* still leaves an Explorer entry that survives an
            // unclean exit. `sync_tray` builds it when (and only when) the user
            // turns close-to-tray on (`docs/AUDIT.md` A-82).
            // Keep a portable install's opt-in file association pointing at the
            // current executable after the folder is moved.
            if let Err(error) = refresh_association() {
                eprintln!("无法刷新文件关联：{error}");
            }
            if let Some(path) = launch::file_from_args(std::env::args_os(), None) {
                // Re-read the flag: `args_os` is consumed above.
                queue_launch_file(
                    app.handle(),
                    path,
                    launch::source_requested(std::env::args_os()),
                );
            }
            // The window starts hidden so the WebView2 bootstrap cannot flash
            // white. The frontend calls `show_main_window` after its first
            // paint; this watchdog is the way back if that never happens.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(6));
                // A hide that beat the watchdog is deliberate (close to tray),
                // so it must not be undone here.
                if handle
                    .state::<StartupGate>()
                    .hidden_by_user
                    .load(Ordering::SeqCst)
                {
                    return;
                }
                if let Some(window) = handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(true) {
                        let _ = window.show();
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building MarkDrawer")
        .run(|app, event| match event {
            // Belt and braces next to `exit_app`: every exit path that reaches
            // the event loop must delete the tray registration, because a shell
            // entry left behind by a killed process shows up as a ghost icon.
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                destroy_tray(app);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tray_tests {
    use super::{tray_plan, TrayAction, TrayState};

    #[test]
    fn off_and_absent_does_nothing() {
        // The regression this guards: a fresh install used to build a tray icon
        // and hide it, which registers an Explorer entry that survives a kill.
        assert_eq!(tray_plan(false, false), TrayAction::None);
    }

    #[test]
    fn on_and_absent_registers() {
        assert_eq!(tray_plan(false, true), TrayAction::Register);
    }

    #[test]
    fn on_and_present_only_updates() {
        // Repeated `sync_tray` calls (language switch, setting toggle) must not
        // rebuild the registration, only refresh labels.
        assert_eq!(tray_plan(true, true), TrayAction::Update);
    }

    #[test]
    fn off_and_present_unregisters() {
        assert_eq!(tray_plan(true, false), TrayAction::Unregister);
    }

    #[test]
    fn plan_is_stable_after_each_transition() {
        // Register -> Update -> Unregister -> None: the state machine cannot
        // oscillate back into a second registration while already registered.
        assert_eq!(tray_plan(false, true), TrayAction::Register);
        assert_eq!(tray_plan(true, true), TrayAction::Update);
        assert_eq!(tray_plan(true, true), TrayAction::Update);
        assert_eq!(tray_plan(true, false), TrayAction::Unregister);
        assert_eq!(tray_plan(false, false), TrayAction::None);
    }

    #[test]
    fn labels_fall_back_to_the_documented_defaults() {
        let state = TrayState::default();
        assert_eq!(
            state.labels(),
            ("显示主窗口".into(), "退出".into(), "MarkDrawer".into())
        );
        let state = TrayState {
            registered: true,
            labels: Some(("Show".into(), "Quit".into(), "MarkDrawer".into())),
        };
        assert_eq!(
            state.labels(),
            ("Show".into(), "Quit".into(), "MarkDrawer".into())
        );
    }
}
