// MARK#EZVE.COM
use crate::error::{AppError, AppResult};

pub mod association;
pub mod data;
pub mod drawer;
pub mod export;
pub mod index_ops;
pub mod print;
pub mod search;
pub mod trash;
pub mod watcher;

pub use association::*;
pub use data::*;
pub use drawer::*;
pub use export::*;
pub use index_ops::*;
pub use print::*;
pub use search::*;
pub use trash::*;
pub use watcher::*;

/// Runs a blocking filesystem command on the async runtime's blocking pool so
/// large drawers and searches never stall the webview/main thread.
pub async fn run_blocking<T, F>(task: F) -> AppResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> AppResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| AppError::coded("background_task_failed", error))?
}

/// Serializes every filesystem mutation that moved to the blocking pool.
///
/// Tauri runs a non-`async` command on the main thread, so `write_doc`'s
/// conflict probe, `encoding::encode` and the rename used to be one uninterrupted
/// sequence — the accepted window documented in AUDIT A-65. `spawn_blocking`
/// would let two saves of the same file interleave there, which is a window
/// nobody measured. One process-wide lock restores the old ordering exactly
/// (mutations were serialized by the single main thread before), costs nothing
/// for note-sized writes, and avoids inventing per-path keys that would have to
/// stay in sync with `pathKey` on the frontend.
///
/// Lock order: this is the only lock the mutation commands take, and it is
/// always the outermost one, so nothing below it may take it again.
static MUTATION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn with_mutation_lock<T>(task: impl FnOnce() -> AppResult<T>) -> AppResult<T> {
    // A panicking command must not make every later save fail with a poison
    // error: the mutex only guards ordering, never shared data.
    let _guard = MUTATION_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    task()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn mutation_lock_serializes_callers() {
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let active = active.clone();
            let peak = peak.clone();
            handles.push(std::thread::spawn(move || {
                with_mutation_lock(|| {
                    let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        assert_eq!(
            peak.load(Ordering::SeqCst),
            1,
            "two saves must never run at the same time"
        );
    }

    #[test]
    fn mutation_lock_survives_a_panicking_caller() {
        let _ =
            std::panic::catch_unwind(|| with_mutation_lock(|| -> AppResult<()> { panic!("boom") }));
        assert!(
            with_mutation_lock(|| Ok(())).is_ok(),
            "a panic inside one command must not wedge every later save"
        );
    }
}
