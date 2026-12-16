// MARK#EZVE.COM
//! Management commands for a drawer's persisted search index.

use crate::commands::run_blocking;
use crate::error::{AppError, AppResult};
use crate::index::{self, IndexStatus};
use std::path::Path;

fn check_root(root: &str) -> AppResult<()> {
    if !Path::new(root).is_dir() {
        return Err(AppError::coded("not_a_folder", root));
    }
    Ok(())
}

#[tauri::command]
pub async fn drawer_index_status(root: String) -> AppResult<IndexStatus> {
    run_blocking(move || drawer_index_status_blocking(root)).await
}

fn drawer_index_status_blocking(root: String) -> AppResult<IndexStatus> {
    check_root(&root)?;
    index::status(&root)
}

/// Clearing waits for in-flight merges and deletes the index directory, which is
/// slow on a large drawer; it belongs on the blocking pool like `rebuild`.
#[tauri::command]
pub async fn clear_drawer_index(root: String) -> AppResult<IndexStatus> {
    run_blocking(move || clear_drawer_index_blocking(root)).await
}

fn clear_drawer_index_blocking(root: String) -> AppResult<IndexStatus> {
    check_root(&root)?;
    index::clear(&root)?;
    index::status(&root)
}

/// Full rebuild runs on the blocking pool; the webview stays responsive.
#[tauri::command]
pub async fn rebuild_drawer_index(root: String) -> AppResult<IndexStatus> {
    check_root(&root)?;
    run_blocking(move || {
        index::rebuild(&root)?;
        index::status(&root)
    })
    .await
}
