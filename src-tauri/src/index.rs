// MARK#EZVE.COM
//! Persistent Tantivy full-text index, one directory per drawer.
//!
//! The index lives under the app data directory (`<exe>/data/index/<drawer>`),
//! so search results survive restarts. Each drawer is indexed independently;
//! switching drawers closes the old writer and opens the new index. Chinese is
//! indexed with 2–3 grams (substring queries work without a dictionary) and
//! Latin text with whitespace tokens, so neither is distorted by the other's
//! tokenizer. If a persistent index cannot be opened, the search command falls
//! back to an in-memory index and finally to a linear scan.

use crate::commands::search::{is_text_file, SearchHit};
use crate::error::{AppError, AppResult};
use crate::paths::{display_path, drawer_walker};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tantivy::collector::TopDocs;
use tantivy::query::QueryParser;
use tantivy::schema::{
    Field, IndexRecordOption, Schema, TextFieldIndexing, TextOptions, Value, STORED, STRING,
};
use tantivy::tokenizer::{LowerCaser, NgramTokenizer, TextAnalyzer, WhitespaceTokenizer};
use tantivy::{doc, Index, IndexReader, IndexWriter, Term};

const WRITER_MEMORY: usize = 50_000_000;

/// How long a completed walk keeps answering queries without walking again.
///
/// The watcher marks a drawer dirty on every change, so this is not about
/// correctness: it only collapses a burst of queries produced by typing into a
/// single walk. A walk is O(files) stat calls (hundreds of milliseconds on a
/// large drawer) while a query on a warm index is a few milliseconds, so the
/// window is what keeps search-as-you-type responsive.
const SYNC_TTL: Duration = Duration::from_millis(1500);

/// Files bigger than this are never indexed. The linear fallback applies the
/// same limit (`search.rs`'s `SCAN_MAX_FILE_BYTES`) and the two must stay equal,
/// or a note becomes findable with the index and invisible without it. A drawer
/// full of generated logs must not be pulled into memory by a walk that is only
/// cancellable every 128 files.
const MAX_INDEX_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// The fallback scan must hide exactly what the index hides, or the same note
/// is findable with a normal query and invisible after an index failure.
const _: () = assert!(MAX_INDEX_FILE_BYTES == crate::commands::search::SCAN_MAX_FILE_BYTES);

/// mtime alone misses edits that land inside the same timestamp tick; size
/// makes the incremental check reliable without hashing every file.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
struct FileStamp {
    mtime: u64,
    size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    /// Directory holding this drawer's index.
    pub path: String,
    pub exists: bool,
    pub file_count: usize,
    pub size_bytes: u64,
}

struct CachedIndex {
    root: String,
    index: Index,
    reader: IndexReader,
    writer: IndexWriter,
    index_dir: Option<PathBuf>,
    manifest: Option<PathBuf>,
    path_field: Field,
    title_field: Field,
    body_field: Field,
    title_cjk: Field,
    body_cjk: Field,
    path_cjk: Field,
    title_latin: Field,
    body_latin: Field,
    path_latin: Field,
    mtimes: HashMap<String, FileStamp>,
    /// When the last completed walk finished. `None` means "never synced", so
    /// a freshly opened index always walks once before answering.
    last_sync: Option<Instant>,
}

static CACHE: OnceLock<Mutex<Option<CachedIndex>>> = OnceLock::new();

fn cache() -> &'static Mutex<Option<CachedIndex>> {
    CACHE.get_or_init(|| Mutex::new(None))
}

/// Per-drawer bookkeeping that must stay outside the index cache lock.
///
/// A full walk holds [`CACHE`] for hundreds of milliseconds. Two things must
/// not queue behind it:
///
/// * the file watcher, which only needs to say "this drawer changed" (a blocked
///   watcher thread delays every later event of the burst);
/// * a newer query, which must be able to tell a running walk to give up.
///
/// Lock order is `CACHE` before `CONTROL`; nothing takes them the other way.
#[derive(Default)]
struct Control {
    /// Newest search token per drawer (`drawer_key`). A token that is no longer
    /// the newest for its drawer belongs to a superseded request.
    epochs: HashMap<String, u64>,
    /// Drawers whose files changed on disk since the last walk.
    dirty: HashSet<String>,
}

static CONTROL: OnceLock<Mutex<Control>> = OnceLock::new();

fn control() -> &'static Mutex<Control> {
    CONTROL.get_or_init(|| Mutex::new(Control::default()))
}

/// Registers a new search for `root` and returns its token.
///
/// Call this *before* waiting for the cache lock: a request that is queued
/// behind a walk can then mark that walk as obsolete instead of waiting for it
/// to finish and then walking again itself.
pub fn begin_search(root: &str) -> u64 {
    let Ok(mut control) = control().lock() else {
        return 0;
    };
    let epoch = control.epochs.entry(drawer_key(root)).or_insert(0);
    *epoch += 1;
    *epoch
}

/// True when a newer search for the same drawer has started since `token`.
///
/// Token `None` means "never cancel" and is what tests and `rebuild` use.
pub(crate) fn search_cancelled(root: &str, token: Option<u64>) -> bool {
    let Some(token) = token else {
        return false;
    };
    let Ok(control) = control().lock() else {
        return false;
    };
    control
        .epochs
        .get(&drawer_key(root))
        .is_some_and(|newest| *newest != token)
}

/// Records that files of `root` changed on disk. Called from the drawer
/// watcher, so the next query walks the tree even if the TTL has not elapsed.
pub fn mark_dirty(root: &str) {
    let Ok(mut control) = control().lock() else {
        return;
    };
    control.dirty.insert(drawer_key(root));
}

/// Consumes the dirty flag for one drawer.
///
/// Taking it *before* the walk (rather than clearing it afterwards) means a
/// change that lands mid-walk stays flagged for the next query instead of being
/// swallowed by the walk that could not see it.
fn take_dirty(key: &str) -> bool {
    let Ok(mut control) = control().lock() else {
        return false;
    };
    control.dirty.remove(key)
}

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
enum SyncOutcome {
    Done,
    Superseded,
}

fn indexed_options(tokenizer: &str, option: IndexRecordOption) -> TextOptions {
    TextOptions::default().set_indexing_options(
        TextFieldIndexing::default()
            .set_tokenizer(tokenizer)
            .set_index_option(option),
    )
}

fn schema() -> Schema {
    let mut builder = Schema::builder();
    // Display/stored fields are deliberately NOT tokenized: snippets and
    // titles are read back verbatim, matching rules live in the *_cjk/*_latin
    // fields below.
    builder.add_text_field("path", STRING | STORED);
    builder.add_text_field("title", STRING | STORED);
    builder.add_text_field("body", STRING | STORED);
    let ngram = IndexRecordOption::WithFreqsAndPositions;
    let basic = IndexRecordOption::Basic;
    builder.add_text_field("title_cjk", indexed_options("ngram", ngram));
    builder.add_text_field("body_cjk", indexed_options("ngram", ngram));
    builder.add_text_field("path_cjk", indexed_options("ngram", ngram));
    builder.add_text_field("title_latin", indexed_options("latin", basic));
    builder.add_text_field("body_latin", indexed_options("latin", basic));
    builder.add_text_field("path_latin", indexed_options("latin", basic));
    builder.build()
}

/// Windows paths are case-insensitive, so `E:\Notes` and `e:\notes` must map
/// to the same index. Otherwise one drawer silently gets two indexes with
/// divergent manifests and results.
fn drawer_key(root: &str) -> String {
    let normalized = root.replace('\\', "/").trim_end_matches('/').to_string();
    #[cfg(windows)]
    {
        normalized.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        normalized
    }
}

fn index_dir_for(root: &str) -> Option<PathBuf> {
    let data = crate::paths::data_dir()?;
    Some(
        data.join("index")
            .join(format!("{:016x}", stable_hash(&drawer_key(root)))),
    )
}

/// FNV-1a (64 bit), hand-rolled on purpose: `DefaultHasher`'s algorithm is not
/// guaranteed to stay the same across Rust releases, and a toolchain upgrade
/// would otherwise rename every drawer index and orphan the old directories.
fn stable_hash(text: &str) -> u64 {
    const OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = OFFSET;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(PRIME);
    }
    hash
}

/// Cache identity must follow the same normalisation as the directory hash.
fn same_drawer(a: &str, b: &str) -> bool {
    drawer_key(a) == drawer_key(b)
}

/// Marks a directory as belonging to the current index layout. Directories
/// without it are leftovers from the old `DefaultHasher` naming.
const ROOT_MARKER: &str = "root.txt";

/// Deletes index directories written by builds that hashed with `DefaultHasher`
/// (and therefore never wrote [`ROOT_MARKER`]), plus `.build-*` staging and
/// `.retired-*` directories left behind by a rebuild that was interrupted or
/// whose final delete lost a race with a file scanner. An index is derived data,
/// so the cost is one automatic rebuild per drawer.
pub fn purge_legacy_dirs() {
    let Some(data) = crate::paths::data_dir() else {
        return;
    };
    purge_legacy_dirs_in(&data.join("index"));
}

/// Split out from [`purge_legacy_dirs`] so the rule can be tested without the
/// process-wide data directory.
fn purge_legacy_dirs_in(index_root: &Path) {
    let Ok(entries) = fs::read_dir(index_root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if !path.is_dir() {
            continue;
        }
        // A rebuild writes into a sibling `.build-*` directory and renames it
        // into place; anything still there after a restart is abandoned. This
        // runs before the first search, so it can never delete a live build.
        if name.starts_with(".build-") || name.starts_with(".retired-") {
            let _ = fs::remove_dir_all(&path);
            continue;
        }
        let looks_like_index = name.len() == 16 && name.chars().all(|c| c.is_ascii_hexdigit());
        if !looks_like_index || path.join(ROOT_MARKER).exists() {
            continue;
        }
        let _ = fs::remove_dir_all(&path);
    }
}

fn create_index(root: &str, index_dir: Option<&Path>) -> AppResult<CachedIndex> {
    let schema = schema();
    let (index, dir) = match index_dir {
        Some(dir) => {
            fs::create_dir_all(dir)?;
            // A corrupt index or one built with an older schema cannot be
            // reused: opening it would either panic or fail later on a missing
            // field. Clear the directory and rebuild instead.
            let mut reusable = None;
            if dir.join("meta.json").exists() {
                if let Ok(candidate) = Index::open_in_dir(dir) {
                    if candidate.schema() == schema {
                        reusable = Some(candidate);
                    }
                }
            }
            let index = match reusable {
                Some(index) => index,
                None => {
                    fs::remove_dir_all(dir)?;
                    fs::create_dir_all(dir)?;
                    Index::create_in_dir(dir, schema.clone())?
                }
            };
            (index, Some(dir.to_path_buf()))
        }
        None => (Index::create_in_ram(schema.clone()), None),
    };

    // Remember which drawer owns this directory so `purge_legacy_dirs` can tell
    // current indexes from pre-FNV leftovers.
    if let Some(dir) = &dir {
        let marker = dir.join(ROOT_MARKER);
        if !marker.exists() {
            let _ = fs::write(&marker, drawer_key(root));
        }
    }

    let ngram = NgramTokenizer::new(2, 3, false)
        .map_err(|error| AppError::coded("index_tokenizer", error))?;
    index.tokenizers().register(
        "ngram",
        TextAnalyzer::builder(ngram).filter(LowerCaser).build(),
    );
    index.tokenizers().register(
        "latin",
        TextAnalyzer::builder(WhitespaceTokenizer::default())
            .filter(LowerCaser)
            .build(),
    );

    let reader = index.reader()?;
    let writer = match index.writer(WRITER_MEMORY) {
        Ok(writer) => writer,
        Err(_) if dir.is_some() => {
            // Another process may hold the index lock; an in-RAM index keeps
            // search usable for this session without touching the on-disk one.
            let fallback = Index::create_in_ram(schema.clone());
            fallback.tokenizers().register(
                "ngram",
                TextAnalyzer::builder(
                    NgramTokenizer::new(2, 3, false)
                        .map_err(|error| AppError::coded("index_tokenizer", error))?,
                )
                .filter(LowerCaser)
                .build(),
            );
            fallback.tokenizers().register(
                "latin",
                TextAnalyzer::builder(WhitespaceTokenizer::default())
                    .filter(LowerCaser)
                    .build(),
            );
            let reader = fallback.reader()?;
            let writer = fallback.writer(WRITER_MEMORY)?;
            return Ok(CachedIndex {
                root: root.to_string(),
                index: fallback,
                reader,
                writer,
                index_dir: None,
                manifest: None,
                path_field: schema.get_field("path").unwrap(),
                title_field: schema.get_field("title").unwrap(),
                body_field: schema.get_field("body").unwrap(),
                title_cjk: schema.get_field("title_cjk").unwrap(),
                body_cjk: schema.get_field("body_cjk").unwrap(),
                path_cjk: schema.get_field("path_cjk").unwrap(),
                title_latin: schema.get_field("title_latin").unwrap(),
                body_latin: schema.get_field("body_latin").unwrap(),
                path_latin: schema.get_field("path_latin").unwrap(),
                mtimes: HashMap::new(),
                last_sync: None,
            });
        }
        Err(error) => return Err(error.into()),
    };

    let manifest = dir.as_ref().map(|path| path.join("manifest.json"));
    let mtimes = manifest
        .as_ref()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| {
            if let Ok(stamps) = serde_json::from_str::<HashMap<String, FileStamp>>(&text) {
                return Some(stamps);
            }
            // Older manifests stored a bare mtime; treating them as stale
            // rebuilds those files once, which is cheap and safe.
            serde_json::from_str::<HashMap<String, u64>>(&text)
                .ok()
                .map(|old| {
                    old.into_iter()
                        .map(|(path, mtime)| (path, FileStamp { mtime, size: 0 }))
                        .collect()
                })
        })
        .unwrap_or_default();

    Ok(CachedIndex {
        root: root.to_string(),
        index,
        reader,
        writer,
        index_dir: dir,
        manifest,
        path_field: schema.get_field("path").unwrap(),
        title_field: schema.get_field("title").unwrap(),
        body_field: schema.get_field("body").unwrap(),
        title_cjk: schema.get_field("title_cjk").unwrap(),
        body_cjk: schema.get_field("body_cjk").unwrap(),
        path_cjk: schema.get_field("path_cjk").unwrap(),
        title_latin: schema.get_field("title_latin").unwrap(),
        body_latin: schema.get_field("body_latin").unwrap(),
        path_latin: schema.get_field("path_latin").unwrap(),
        mtimes,
        last_sync: None,
    })
}

/// Shuts an index down without leaving file handles behind.
///
/// `IndexWriter`'s `Drop` only raises a kill flag: a merge already in flight
/// keeps its segment files open, and on Windows that makes renaming or deleting
/// the directory fail with "access denied (os error 5)" — which is exactly what
/// a rebuild hit. `wait_merging_threads` is the documented shutdown; the reader
/// goes too because it memory-maps the segments.
fn close_index(cached: CachedIndex) {
    let CachedIndex { writer, reader, .. } = cached;
    let _ = writer.wait_merging_threads();
    drop(reader);
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn title_of(content: &str, fallback: &str) -> String {
    for line in content.lines().take(40) {
        if let Some(rest) = line.trim_start().strip_prefix('#') {
            let title = rest.trim_start_matches('#').trim();
            if !title.is_empty() {
                return title.to_string();
            }
        }
    }
    fallback.to_string()
}

/// Re-reads every text file whose mtime/size changed and drops terms for files
/// that disappeared.
///
/// The walk checks `token` every [`CHECK_EVERY`] files: when a newer search for
/// the same drawer has started, the uncommitted batch is rolled back and the
/// lock is released so the newer request can run. Rolling back (instead of
/// committing a partial batch) keeps `mtimes` untouched, so the next walk simply
/// redoes the same files.
fn sync(cached: &mut CachedIndex, token: Option<u64>) -> AppResult<SyncOutcome> {
    const CHECK_EVERY: usize = 128;

    let root = Path::new(&cached.root);
    let path_field = cached.path_field;
    let title_field = cached.title_field;
    let body_field = cached.body_field;
    let title_cjk = cached.title_cjk;
    let body_cjk = cached.body_cjk;
    let path_cjk = cached.path_cjk;
    let title_latin = cached.title_latin;
    let body_latin = cached.body_latin;
    let path_latin = cached.path_latin;
    let writer = &mut cached.writer;

    let mut current: HashMap<String, FileStamp> = HashMap::new();
    let mut changed = false;
    let mut visited = 0usize;

    for result in drawer_walker(root) {
        let Ok(entry) = result else { continue };
        if entry.depth() == 0 {
            continue;
        }
        if !entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
            || !is_text_file(entry.path())
        {
            continue;
        }
        visited += 1;
        if visited % CHECK_EVERY == 0 && search_cancelled(&cached.root, token) {
            let _ = writer.rollback();
            return Ok(SyncOutcome::Superseded);
        }
        let Ok(rel_path) = entry.path().strip_prefix(root) else {
            continue;
        };
        let rel = rel_path.to_string_lossy().replace('\\', "/");
        let stamp = entry
            .metadata()
            .map(|meta| FileStamp {
                mtime: mtime_ms(&meta),
                size: meta.len(),
            })
            .unwrap_or(FileStamp { mtime: 0, size: 0 });
        // Record the stamp only once the file is actually searchable, and keep
        // "cannot read it right now" apart from "it is gone": a transient lock or
        // a network share that blinks must not delete the previous document, or
        // the note disappears from search until it happens to change again
        // (TASKS E40-3).
        if cached.mtimes.get(&rel) == Some(&stamp) {
            current.insert(rel, stamp);
            continue;
        }
        if stamp.size > MAX_INDEX_FILE_BYTES {
            // Never read it. The stamp is still recorded, so the manifest stops
            // re-reading this file on every walk; any older, smaller version is
            // purged, because a hit whose file changed beyond what we index is
            // worse than no hit (TASKS E40-2).
            purge_entry(
                writer,
                path_field,
                &rel,
                &cached.mtimes,
                &stamp,
                &mut changed,
            );
            current.insert(rel, stamp);
            continue;
        }
        let bytes = match fs::read(entry.path()) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                // Keep whatever we had, stamp included: the entry stays in the
                // index and the next walk retries, because the stamp on disk
                // still differs from the one we kept here.
                if let Some(previous) = cached.mtimes.get(&rel) {
                    current.insert(rel, *previous);
                }
                continue;
            }
        };
        let content = match crate::encoding::decode(&bytes) {
            Ok(decoded) => decoded.text,
            Err(_) => {
                // Decoding is a pure function of these bytes, so retrying can
                // only waste IO. Record the stamp, purge any older version, and
                // let a later save (which moves the stamp) bring the file back.
                purge_entry(
                    writer,
                    path_field,
                    &rel,
                    &cached.mtimes,
                    &stamp,
                    &mut changed,
                );
                current.insert(rel, stamp);
                continue;
            }
        };
        current.insert(rel.clone(), stamp);
        let title = title_of(&content, &rel);
        writer.delete_term(Term::from_field_text(path_field, &rel));
        writer.add_document(doc!(
            path_field => rel.clone(),
            title_field => title.clone(),
            body_field => content.clone(),
            title_cjk => title.clone(),
            body_cjk => content.clone(),
            path_cjk => rel.clone(),
            title_latin => title,
            body_latin => content,
            path_latin => rel
        ))?;
        changed = true;
    }

    let removed: Vec<String> = cached
        .mtimes
        .keys()
        .filter(|path| !current.contains_key(*path))
        .cloned()
        .collect();
    for rel in removed {
        writer.delete_term(Term::from_field_text(path_field, &rel));
        changed = true;
    }

    if search_cancelled(&cached.root, token) {
        let _ = writer.rollback();
        return Ok(SyncOutcome::Superseded);
    }

    if changed {
        writer.commit()?;
        cached.reader.reload()?;
        if let Some(manifest) = &cached.manifest {
            if let Some(dir) = &cached.index_dir {
                let _ = fs::create_dir_all(dir);
                if let Ok(json) = serde_json::to_string(&current) {
                    let temp = manifest.with_extension("json.tmp");
                    if fs::write(&temp, json).is_ok() {
                        let _ = fs::rename(&temp, manifest);
                    }
                }
            }
        }
    }
    cached.mtimes = current;
    Ok(SyncOutcome::Done)
}

/// Removes a document that must stop being searchable — an oversized or
/// undecodable file — but only once per stamp. Repeating it on every walk would
/// commit a batch (and rewrite the manifest) for a file we never look at again.
fn purge_entry(
    writer: &mut IndexWriter,
    path_field: Field,
    rel: &str,
    mtimes: &HashMap<String, FileStamp>,
    stamp: &FileStamp,
    changed: &mut bool,
) {
    if mtimes.get(rel) == Some(stamp) {
        return;
    }
    writer.delete_term(Term::from_field_text(path_field, rel));
    *changed = true;
}

fn clamp_boundary(text: &str, mut index: usize) -> usize {
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

/// Case-insensitive match returning byte offsets **into `text`**.
///
/// `needle` must already be lowercased. The obvious implementation —
/// `text.to_lowercase().find(needle)` — yields an offset into the lowercased
/// copy, and `str::to_lowercase` does not preserve byte length (`İ` becomes
/// `i` + U+0307, `ẞ` becomes `ß`), so slicing the original with that offset
/// drifts and can land mid-character. Matching character by character keeps
/// the offsets anchored to the original, and returning the end offset too is
/// what makes `matchText` an exact substring.
///
/// Lowercasing is per character, like `str::to_lowercase`, except for the
/// Greek final sigma where a context-free comparison can miss a hit but never
/// misplace one.
pub(crate) fn find_ci(text: &str, needle: &str) -> Option<(usize, usize)> {
    if needle.is_empty() {
        return None;
    }
    // Fast path: ASCII lowercases byte for byte, so offsets carry over.
    if text.is_ascii() {
        let start = text.to_ascii_lowercase().find(needle)?;
        return Some((start, start + needle.len()));
    }
    let needle = needle.as_bytes();
    let mut folded = String::with_capacity(needle.len() + 8);
    for (start, _) in text.char_indices() {
        folded.clear();
        let mut end = start;
        for (offset, ch) in text[start..].char_indices() {
            end = start + offset + ch.len_utf8();
            folded.extend(ch.to_lowercase());
            if folded.len() >= needle.len() {
                break;
            }
        }
        // A prefix, not equality: one character can lowercase into more bytes
        // than the needle (`İ` → `i` + U+0307), so searching for `i` must still
        // land on `İ`. The window always stops at the first character that
        // reaches the needle's length, so the end offset covers the whole
        // original character.
        if folded.as_bytes().starts_with(needle) {
            return Some((start, end));
        }
    }
    None
}

/// Turns free text into a literal query.
///
/// Tantivy's parser only understands `\` escapes *inside* quotes (the grammar's
/// bare-word rule has no escape support), and an unquoted `:`, `(`, `-`, `*`,
/// `[` or a bare `AND` is syntax. Every whitespace-separated token is therefore
/// wrapped in double quotes with the quote and backslash escaped, so a search
/// for `note:1` or `function(` matches those characters instead of failing and
/// silently falling back to a full scan. Multiple tokens stay AND-ed.
fn literal_query(query: &str) -> String {
    let mut out = String::with_capacity(query.len() + 8);
    for token in query.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push('"');
        for ch in token.chars() {
            if ch == '"' || ch == '\\' {
                out.push('\\');
            }
            out.push(ch);
        }
        out.push('"');
    }
    out
}

fn snippet_of(body: &str, needle: &str) -> String {
    let Some((index, match_end)) = find_ci(body, needle) else {
        return body.chars().take(120).collect();
    };
    let start = clamp_boundary(body, index.saturating_sub(40));
    let end = clamp_boundary(body, (match_end + 90).min(body.len()));
    body[start..end].replace(['\n', '\r'], " ")
}

/// Runs one QueryParser over a set of fields and returns raw hits keyed by path.
fn query_fields(
    cached: &CachedIndex,
    fields: Vec<Field>,
    query: &str,
    limit: usize,
) -> AppResult<Vec<(String, f32, String, String)>> {
    let searcher = cached.reader.searcher();
    let mut parser = QueryParser::for_index(&cached.index, fields);
    parser.set_conjunction_by_default();
    let parsed = parser
        .parse_query(&literal_query(query))
        .map_err(|error| AppError::coded("index_query_invalid", error))?;
    let top = searcher.search(&parsed, &TopDocs::with_limit(limit * 2))?;
    let mut out = Vec::new();
    for (score, address) in top {
        let document = searcher.doc::<tantivy::TantivyDocument>(address)?;
        let path = document
            .get_first(cached.path_field)
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        if path.is_empty() {
            continue;
        }
        let title = document
            .get_first(cached.title_field)
            .and_then(|value| value.as_str())
            .unwrap_or(&path)
            .to_string();
        let body = document
            .get_first(cached.body_field)
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        out.push((path, score, title, body));
    }
    Ok(out)
}

/// Whether a query has to walk the tree before answering.
///
/// A missing timestamp means the index was opened and never walked, so the first
/// query always walks. After that, only a change signal (watcher) or an expired
/// [`SYNC_TTL`] walks again.
fn needs_sync(dirty: bool, last_sync: Option<Instant>) -> bool {
    dirty || last_sync.map(|at| at.elapsed() >= SYNC_TTL).unwrap_or(true)
}

/// Answers one query for `root`.
///
/// `token` comes from [`begin_search`]. A superseded request returns no hits and
/// leaves the index as it was; the sidebar discards stale responses anyway, so
/// the empty result is never shown.
///
/// The walk is skipped when the index was synced recently and nothing changed on
/// disk; see [`SYNC_TTL`].
pub fn search(
    root: &str,
    query: &str,
    limit: usize,
    token: Option<u64>,
) -> AppResult<Vec<SearchHit>> {
    let key = drawer_key(root);
    // A request that was queued behind an older one can already be obsolete
    // before it ever gets the lock.
    if search_cancelled(root, token) {
        return Ok(Vec::new());
    }

    let mut guard = cache()
        .lock()
        .map_err(|_| AppError::coded("index_locked", ""))?;

    // Queueing behind the previous query is exactly when a request goes stale;
    // check once more now that the lock is ours.
    if search_cancelled(root, token) {
        return Ok(Vec::new());
    }

    if guard
        .as_ref()
        .map(|cached| !same_drawer(&cached.root, root))
        .unwrap_or(true)
    {
        // Do not just drop it: `IndexWriter::drop` only sets a kill flag, so a
        // merge still in flight keeps the segment files open and the next
        // `clear`/`rebuild` on the old drawer fails with "access denied" (A-57,
        // TASKS E40-4). `close_index` waits for the merging threads.
        if let Some(previous) = guard.take() {
            close_index(previous);
        }
    }
    let dirty = take_dirty(&key);
    if guard.is_none() {
        *guard = Some(create_index(root, index_dir_for(root).as_deref())?);
    }
    let cached = guard.as_mut().expect("index was just created");

    let stale = needs_sync(dirty, cached.last_sync);
    if stale {
        if sync(cached, token)? == SyncOutcome::Superseded {
            // The walk did not finish, so its change signal has to survive for
            // the next query; dropping it here would hide a file that changed
            // on disk until the TTL happens to expire.
            mark_dirty(root);
            return Ok(Vec::new());
        }
        cached.last_sync = Some(Instant::now());
    }

    // Both tokenizers run: CJK ngrams catch substring queries, whitespace
    // tokens handle Latin words. Merging by path avoids duplicate hits.
    let cjk = query_fields(
        cached,
        vec![cached.title_cjk, cached.body_cjk, cached.path_cjk],
        query,
        limit,
    )?;
    let latin = query_fields(
        cached,
        vec![cached.title_latin, cached.body_latin, cached.path_latin],
        query,
        limit,
    )?;

    let mut merged: HashMap<String, (f32, String, String)> = HashMap::new();
    for (path, score, title, body) in cjk.into_iter().chain(latin) {
        let entry = merged.entry(path).or_insert((0.0, title, body));
        entry.0 += score;
    }

    let needle = query.to_lowercase();
    let mut hits: Vec<SearchHit> = merged
        .into_iter()
        .map(|(path, (score, title, body))| {
            let found = find_ci(&body, &needle);
            // `find_ci` anchors the offsets to `body`, so the char offset and
            // the substring both stay correct even when lowercasing changes
            // the byte length.
            let (byte_offset, byte_end) = found.unwrap_or((0, 0));
            // The body still carries the file's CRLF, while the frontend counts
            // occurrences in the LF form it was given (TASKS E36).
            let offset = crate::encoding::normalized_char_offset(&body, byte_offset);
            let match_text = found
                .map(|_| body[byte_offset..byte_end].to_string())
                .unwrap_or_default();
            let path_match = path.to_lowercase().contains(&needle);
            SearchHit {
                path: path.clone(),
                title,
                snippet: snippet_of(&body, &needle),
                score: (score.max(0.0) * 100.0) as usize + 1,
                match_kind: if path_match && found.is_none() {
                    "path".into()
                } else {
                    "content".into()
                },
                offset,
                match_text,
            }
        })
        .collect();
    hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.path.cmp(&b.path)));
    hits.truncate(limit);
    Ok(hits)
}

/// Removes the cached writer first (Windows holds file locks), then deletes the
/// on-disk index for this drawer. `root` is normalized before hashing.
///
/// The lock is held across the delete on purpose: dropping the cached index,
/// releasing the lock and *then* deleting lets a concurrent `search` open a new
/// index in the same directory, which the delete then removes from under it.
pub fn clear(root: &str) -> AppResult<()> {
    let mut guard = cache()
        .lock()
        .map_err(|_| AppError::coded("index_locked", ""))?;
    if guard
        .as_ref()
        .map(|cached| same_drawer(&cached.root, root))
        .unwrap_or(false)
    {
        // Close the writer properly instead of only dropping it: a merge still
        // in flight holds the segment files and the delete would fail on Windows.
        if let Some(cached) = guard.take() {
            close_index(cached);
        }
    }
    if let Some(dir) = index_dir_for(root) {
        if dir.exists() {
            fs::remove_dir_all(&dir)?;
        }
    }
    Ok(())
}

/// Sibling directory of `final_dir` (same volume, so the swap is a rename).
fn build_dir_for(final_dir: &Path) -> PathBuf {
    static NEXT_BUILD: AtomicU64 = AtomicU64::new(0);
    let parent = final_dir.parent().unwrap_or(final_dir);
    let name = final_dir
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "index".into());
    parent.join(format!(
        ".build-{name}-{}-{}",
        std::process::id(),
        NEXT_BUILD.fetch_add(1, Ordering::Relaxed)
    ))
}

/// Builds a complete index for `root` in a `.build-*` sibling of `final_dir`.
/// Returns the build directory; the caller swaps it in with [`swap_index_dir`].
fn build_fresh_index(root: &str, final_dir: &Path) -> AppResult<PathBuf> {
    let build_dir = build_dir_for(final_dir);
    let _ = fs::remove_dir_all(&build_dir);
    let mut built = match create_index(root, Some(&build_dir)) {
        Ok(index) => index,
        Err(error) => {
            let _ = fs::remove_dir_all(&build_dir);
            return Err(error);
        }
    };
    let outcome = sync(&mut built, None);
    if let Err(error) = outcome {
        close_index(built);
        let _ = fs::remove_dir_all(&build_dir);
        return Err(error);
    }
    // Release every handle before the caller renames the directory.
    close_index(built);
    Ok(build_dir)
}

/// How many times a directory rename is retried. Windows reports "access
/// denied" while a scanner (Defender, the search indexer) still has a handle on
/// a file that was just written; the handle is usually gone a moment later.
const RENAME_ATTEMPTS: u32 = 5;

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut delay = Duration::from_millis(30);
    let mut last = None;
    for attempt in 0..RENAME_ATTEMPTS {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last = Some(error);
                if attempt + 1 < RENAME_ATTEMPTS {
                    std::thread::sleep(delay);
                    delay *= 2;
                }
            }
        }
    }
    Err(last.expect("at least one attempt ran"))
}

/// Replaces `final_dir` with `build_dir`.
///
/// The old index is moved aside (not deleted) first, so a failed install can put
/// it back: a rebuild must never leave the drawer without an index just because
/// the rename lost a race with a file scanner.
fn swap_index_dir(build_dir: &Path, final_dir: &Path) -> AppResult<()> {
    let retire_dir = build_dir.with_file_name(format!(
        ".retired-{}-{}",
        final_dir
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_else(|| "index".into()),
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&retire_dir);
    let retired = if final_dir.exists() {
        rename_with_retry(final_dir, &retire_dir)
            .map_err(|error| AppError::coded("index_replace_failed", error))?;
        true
    } else {
        false
    };
    if let Err(error) = rename_with_retry(build_dir, final_dir) {
        if retired {
            let _ = rename_with_retry(&retire_dir, final_dir);
        }
        let _ = fs::remove_dir_all(build_dir);
        return Err(AppError::coded("index_replace_failed", error));
    }
    // Deleting the retired index can fail while a handle survives; startup
    // sweeps `.retired-*` directories, so this is not worth failing over.
    let _ = fs::remove_dir_all(&retire_dir);
    Ok(())
}

/// Builds a fresh index next to the current one and swaps it in when complete.
///
/// The old implementation cleared first, then walked under the cache lock, so
/// every search queued behind a multi-second rebuild. Now the new index is built
/// in a sibling `.build-*` directory without the lock: searches keep using the
/// old index until the swap, which holds the lock only for delete + rename.
pub fn rebuild(root: &str) -> AppResult<()> {
    let Some(final_dir) = index_dir_for(root) else {
        // No persistent location (the data directory is unavailable), so there
        // is nothing to swap; rebuild the in-RAM index in place.
        let mut guard = cache()
            .lock()
            .map_err(|_| AppError::coded("index_locked", ""))?;
        *guard = Some(create_index(root, None)?);
        let cached = guard.as_mut().expect("index was just created");
        sync(cached, None)?;
        cached.last_sync = Some(Instant::now());
        return Ok(());
    };

    let build_dir = build_fresh_index(root, &final_dir)?;

    let mut guard = cache()
        .lock()
        .map_err(|_| AppError::coded("index_locked", ""))?;
    // The old index must be fully closed before its directory is renamed aside,
    // otherwise a merge still in flight keeps the segment files open.
    if guard
        .as_ref()
        .map(|cached| same_drawer(&cached.root, root))
        .unwrap_or(false)
    {
        if let Some(cached) = guard.take() {
            close_index(cached);
        }
    }
    swap_index_dir(&build_dir, &final_dir)?;
    let mut cached = create_index(root, Some(&final_dir))?;
    cached.last_sync = Some(Instant::now());
    *guard = Some(cached);
    Ok(())
}

fn directory_size(dir: &Path) -> u64 {
    let mut total = 0;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    total += directory_size(&entry.path());
                } else {
                    total += meta.len();
                }
            }
        }
    }
    total
}

/// Information shown by the Drawer ▸ Search Index menu.
pub fn status(root: &str) -> AppResult<IndexStatus> {
    let dir = index_dir_for(root);
    let path = dir
        .as_ref()
        .map(|dir| display_path(dir))
        .unwrap_or_default();
    let exists = dir.as_ref().map(|dir| dir.exists()).unwrap_or(false);
    let file_count = dir
        .as_ref()
        .and_then(|dir| fs::read_to_string(dir.join("manifest.json")).ok())
        .and_then(|text| serde_json::from_str::<HashMap<String, FileStamp>>(&text).ok())
        .map(|manifest| manifest.len())
        .unwrap_or(0);
    let size_bytes = dir.as_ref().map(|dir| directory_size(dir)).unwrap_or(0);
    Ok(IndexStatus {
        path,
        exists,
        file_count,
        size_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drawer_key_normalizes_windows_paths() {
        assert_eq!(drawer_key("E:\\Notes"), drawer_key("e:/notes"));
        assert_eq!(drawer_key("E:\\Notes"), drawer_key("E:\\Notes\\"));
    }

    #[test]
    fn stable_hash_matches_fnv1a() {
        // Pinned values: a mismatch means the index directory naming changed,
        // which would orphan every existing drawer index.
        assert_eq!(stable_hash("abc"), 0xe71f_a219_0541_574b);
        assert_eq!(stable_hash(""), 0xcbf2_9ce4_8422_2325);
    }

    #[test]
    fn literal_query_quotes_and_escapes_tokens() {
        assert_eq!(literal_query("note:1"), "\"note:1\"");
        assert_eq!(literal_query("a  b"), "\"a\" \"b\"");
        assert_eq!(literal_query("say \"hi\""), "\"say\" \"\\\"hi\\\"\"");
        assert_eq!(literal_query("back\\slash"), "\"back\\\\slash\"");
    }

    #[test]
    fn literal_query_parses_input_that_breaks_the_raw_parser() {
        let cached = create_index("markdrawer-literal-query", None).unwrap();
        let fields = vec![cached.title_cjk, cached.body_cjk, cached.path_cjk];
        let mut parser = QueryParser::for_index(&cached.index, fields);
        parser.set_conjunction_by_default();

        for raw in ["note:1", "function(", "a \"b\""] {
            assert!(
                parser.parse_query(&literal_query(raw)).is_ok(),
                "literal form should parse: {raw}"
            );
        }
        // The unescaped forms are the ones that used to fall back to a scan.
        assert!(parser.parse_query("note:1").is_err());
        assert!(parser.parse_query("function(").is_err());
    }

    #[test]
    fn find_ci_keeps_offsets_in_the_original_string() {
        assert_eq!(find_ci("hello", "llo"), Some((2, 5)));
        // CJK is multi-byte but lowercases to itself.
        assert_eq!(find_ci("中文笔记", "笔记"), Some((6, 12)));
        // ẞ (3 bytes) lowercases to ß (2 bytes): offsets from the lowercased
        // copy would drift by one byte and slice mid-character.
        let text = "aẞb";
        let (start, end) = find_ci(text, "aßb").expect("must match");
        assert_eq!(&text[start..end], "aẞb");
        // İ (2 bytes) lowercases to i + U+0307 (3 bytes): the copy is longer.
        let text = "xİy";
        let (start, end) = find_ci(text, "xi\u{307}y").expect("must match");
        assert_eq!(&text[start..end], "xİy");
        // A needle shorter than one folded character still lands on it: typing
        // plain `i` in a document containing `İ` must find the `İ`.
        let (start, end) = find_ci(text, "i").expect("must match");
        assert_eq!(&text[start..end], "İ");
        assert_eq!(find_ci("hello", ""), None);
    }

    #[test]
    fn snippet_does_not_drift_on_length_changing_case_mappings() {
        let body = "引言 ẞETA 末尾";
        let snippet = snippet_of(body, "ßeta");
        assert!(snippet.contains("ẞETA"), "snippet drifted: {snippet}");
    }

    fn temp_path(label: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "markdrawer-index-{label}-{}-{stamp}",
            std::process::id()
        ))
    }

    #[test]
    fn purge_legacy_dirs_only_removes_unmarked_index_directories() {
        let base = temp_path("purge");
        fs::create_dir_all(&base).unwrap();

        // Old `DefaultHasher` layout: 16 hex chars, no marker.
        let legacy = base.join("0123456789abcdef");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("meta.json"), "{}").unwrap();

        // Current layout: same shape, but marked.
        let current = base.join("fedcba9876543210");
        fs::create_dir_all(&current).unwrap();
        fs::write(current.join(ROOT_MARKER), "e:/notes").unwrap();

        // Anything else (wrong name, or a file) must be left alone.
        let foreign = base.join("not-an-index");
        fs::create_dir_all(&foreign).unwrap();
        let file = base.join("aaaaaaaaaaaaaaaa");
        fs::write(&file, b"x").unwrap();

        // A rebuild that was interrupted leaves its `.build-*` staging dir, and
        // a swap whose final delete failed leaves a `.retired-*` directory.
        let abandoned = base.join(".build-fedcba9876543210-1-0");
        fs::create_dir_all(&abandoned).unwrap();
        fs::write(abandoned.join("meta.json"), "{}").unwrap();
        let retired = base.join(".retired-fedcba9876543210-1");
        fs::create_dir_all(&retired).unwrap();
        fs::write(retired.join("meta.json"), "{}").unwrap();

        purge_legacy_dirs_in(&base);

        assert!(!legacy.exists(), "legacy index directory must be removed");
        assert!(current.exists(), "marked index directory must survive");
        assert!(foreign.exists(), "unrelated directory must survive");
        assert!(file.exists(), "a plain file is not an index directory");
        assert!(
            !abandoned.exists(),
            "abandoned build directory must be swept"
        );
        assert!(!retired.exists(), "retired index directory must be swept");

        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn needs_sync_only_after_a_signal_or_an_expired_ttl() {
        assert!(
            needs_sync(false, None),
            "a freshly opened index must walk once"
        );
        assert!(
            !needs_sync(false, Some(Instant::now())),
            "a recent walk answers without walking again"
        );
        assert!(
            needs_sync(
                false,
                Some(Instant::now() - SYNC_TTL - Duration::from_millis(1))
            ),
            "the safety net must walk again once the TTL expired"
        );
        assert!(
            needs_sync(true, Some(Instant::now())),
            "a change signal must win over the TTL"
        );
    }

    #[test]
    fn superseded_search_returns_empty_and_the_newest_still_works() {
        let root = temp_path("supersede");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.md"), "needle").unwrap();
        let drawer = root.to_string_lossy().to_string();

        // Two requests for the same drawer: the first one is already stale when
        // it reaches `search`, exactly like a query queued behind another.
        let stale = begin_search(&drawer);
        let newest = begin_search(&drawer);

        let hits = search(&drawer, "needle", 10, Some(stale)).unwrap();
        assert!(hits.is_empty(), "a superseded request must not return hits");

        let hits = search(&drawer, "needle", 10, Some(newest)).unwrap();
        assert_eq!(hits.len(), 1, "the newest request must still be answered");
        assert_eq!(hits[0].path, "a.md");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn crlf_notes_report_offsets_in_the_lf_text() {
        let root = temp_path("crlf-offset");
        fs::create_dir_all(&root).unwrap();
        // The match starts after two CRLF breaks: byte 6 on disk, character 4
        // in the LF form the frontend receives (TASKS E36).
        fs::write(root.join("a.md"), "x\r\ny\r\nneedle\r\n").unwrap();
        let drawer = root.to_string_lossy().to_string();

        let hits = search(&drawer, "needle", 10, None).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].match_kind, "content");
        assert_eq!(hits[0].match_text, "needle");
        assert_eq!(hits[0].offset, 4);

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn dirty_flags_are_per_drawer_and_consumed_once() {
        let drawer = "E:/markdrawer-dirty-flag-test";
        let other = "E:/markdrawer-dirty-flag-other";
        take_dirty(&drawer_key(drawer));
        take_dirty(&drawer_key(other));

        mark_dirty(drawer);
        assert!(
            take_dirty(&drawer_key(drawer)),
            "a marked drawer must walk on the next query"
        );
        assert!(
            !take_dirty(&drawer_key(drawer)),
            "the flag is consumed exactly once"
        );
        assert!(
            !take_dirty(&drawer_key(other)),
            "marking one drawer must not dirty another"
        );
    }

    #[test]
    fn build_fresh_index_can_be_swapped_in_place() {
        let root = temp_path("rebuild-drawer");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.md"), "# 标题\nneedle").unwrap();
        let final_dir = temp_path("rebuild-final");
        fs::create_dir_all(&final_dir).unwrap();
        fs::write(final_dir.join("stale.txt"), "old").unwrap();

        let drawer = root.to_string_lossy().to_string();
        let build_dir = build_fresh_index(&drawer, &final_dir).unwrap();
        assert!(build_dir.exists(), "the build must not be installed yet");
        assert!(build_dir.join("meta.json").exists());
        assert!(
            final_dir.join("stale.txt").exists(),
            "searches keep using the old index until the swap"
        );

        swap_index_dir(&build_dir, &final_dir).unwrap();
        assert!(!build_dir.exists(), "the staging directory must be gone");
        assert!(
            !final_dir.join("stale.txt").exists(),
            "the swap must replace the old index"
        );
        assert!(final_dir.join(ROOT_MARKER).exists());

        // The installed index is complete: it answers without a walk.
        let cached = create_index(&drawer, Some(&final_dir)).unwrap();
        let hits = query_fields(&cached, vec![cached.body_latin], "needle", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0, "a.md");
        // Close before deleting: the reader memory-maps the segment files.
        close_index(cached);

        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&final_dir).ok();
    }

    #[test]
    fn sync_stamps_undecodable_files_without_indexing_them() {
        let root = temp_path("drawer");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("ok.md"), "# ok\nneedle").unwrap();
        // UTF-16 LE with BOM: `encoding::decode` refuses it, so the file can
        // never be indexed until the user converts it.
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in "# 标题\nneedle".encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(root.join("utf16.md"), &utf16).unwrap();

        let dir = temp_path("index");
        let mut cached = create_index(root.to_string_lossy().as_ref(), Some(&dir)).unwrap();
        sync(&mut cached, None).unwrap();

        assert!(cached.mtimes.contains_key("ok.md"));
        // Decoding is a pure function of the bytes, so retrying can only waste
        // IO. The stamp is recorded to stop the walk re-reading it forever
        // (TASKS E40-2), even though no document was written.
        assert!(
            cached.mtimes.contains_key("utf16.md"),
            "an undecodable file must be stamped, not retried on every walk"
        );
        let hits = query_fields(&cached, vec![cached.body_latin], "needle", 10).unwrap();
        assert_eq!(hits.len(), 1, "only the decodable note is searchable");
        assert_eq!(hits[0].0, "ok.md");

        let manifest = fs::read_to_string(dir.join("manifest.json")).unwrap();
        assert!(manifest.contains("ok.md"));
        assert!(manifest.contains("utf16.md"));

        // Saving it as UTF-8 moves the stamp, which is what brings it back.
        fs::write(root.join("utf16.md"), "# 标题\nneedle").unwrap();
        sync(&mut cached, None).unwrap();
        let hits = query_fields(&cached, vec![cached.body_latin], "needle", 10).unwrap();
        assert_eq!(hits.len(), 2, "a real save must re-index the file");

        close_index(cached);
        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn sync_skips_oversized_files_and_purges_the_old_version() {
        let root = temp_path("drawer-oversize");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("big.md"), "# big\nneedle").unwrap();

        let dir = temp_path("index-oversize");
        let mut cached = create_index(root.to_string_lossy().as_ref(), Some(&dir)).unwrap();
        sync(&mut cached, None).unwrap();
        assert_eq!(
            query_fields(&cached, vec![cached.body_latin], "needle", 10)
                .unwrap()
                .len(),
            1
        );

        // Sparse, so the test does not write 8 MiB of content.
        let file = fs::File::create(root.join("big.md")).unwrap();
        file.set_len(MAX_INDEX_FILE_BYTES + 1).unwrap();
        drop(file);
        sync(&mut cached, None).unwrap();

        let stamp = cached.mtimes.get("big.md").expect("the stamp is recorded");
        assert!(stamp.size > MAX_INDEX_FILE_BYTES);
        assert!(
            query_fields(&cached, vec![cached.body_latin], "needle", 10)
                .unwrap()
                .is_empty(),
            "the older, searchable version must be purged, not left behind"
        );

        // A second walk must not commit anything: the stamp is already stored.
        let before = fs::read(dir.join("manifest.json")).unwrap();
        sync(&mut cached, None).unwrap();
        assert_eq!(before, fs::read(dir.join("manifest.json")).unwrap());

        close_index(cached);
        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&dir).ok();
    }

    /// A transient read failure (an antivirus scan, a network share blinking, a
    /// file locked by another program) must not delete the note from the index.
    /// Only a missing file does that (TASKS E40-3).
    #[cfg(windows)]
    #[test]
    fn sync_keeps_a_note_when_a_transient_read_fails() {
        use std::os::windows::fs::OpenOptionsExt;

        let root = temp_path("drawer-locked");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("note.md"), "# note\nneedle").unwrap();

        let dir = temp_path("index-locked");
        let mut cached = create_index(root.to_string_lossy().as_ref(), Some(&dir)).unwrap();
        sync(&mut cached, None).unwrap();
        assert_eq!(
            query_fields(&cached, vec![cached.body_latin], "needle", 10)
                .unwrap()
                .len(),
            1
        );

        // No sharing at all: every later open of this path fails with a sharing
        // violation, which surfaces as `PermissionDenied`.
        let _locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(root.join("note.md"))
            .unwrap();
        // Pretend the file changed so the walk has to read it again; the stamp
        // the walk then fails to refresh is the old one it must keep.
        let stale = FileStamp { mtime: 1, size: 1 };
        cached.mtimes.insert("note.md".into(), stale);
        sync(&mut cached, None).unwrap();

        assert_eq!(
            cached.mtimes.get("note.md"),
            Some(&stale),
            "a failed read must keep the previous stamp, not forget the file"
        );
        assert_eq!(
            query_fields(&cached, vec![cached.body_latin], "needle", 10)
                .unwrap()
                .len(),
            1,
            "the note must stay searchable while it is unreadable"
        );

        close_index(cached);
        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&dir).ok();
    }
}
