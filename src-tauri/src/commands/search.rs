// MARK#EZVE.COM
//! Full-text search over one drawer.
//!
//! Uses the persistent Tantivy index (`index.rs`) and falls back to a linear
//! scan when that index cannot be used, so search keeps working instead of
//! failing outright. The response says which path produced the results.

use crate::commands::run_blocking;
use crate::encoding;
use crate::error::{AppError, AppResult};
use crate::paths::drawer_walker;
use serde::Serialize;
use std::fs;
use std::path::Path;

/// Files above this size are skipped by the linear fallback scan. A one-letter
/// query cannot use the index and would otherwise read every text file in the
/// drawer, including generated logs and data dumps. `index.rs`'s
/// `MAX_INDEX_FILE_BYTES` carries the same number and must stay equal, or a note
/// is findable with the index and invisible without it.
pub(crate) const SCAN_MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// How often the fallback scan checks whether a newer query replaced it.
/// Checking per file would spend more time hashing the drawer path than reading
/// notes; 64 files is a few milliseconds of work.
const SCAN_CANCEL_CHECK: usize = 64;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub title: String,
    pub snippet: String,
    pub score: usize,
    /// `path` when the query matched the file name, `content` otherwise.
    pub match_kind: String,
    /// Character offset of the first match in the document, for jump-to-hit.
    pub offset: usize,
    /// Exact substring at that offset, so the frontend can find it verbatim.
    pub match_text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub hits: Vec<SearchHit>,
    /// True when the index could not be used and the hits came from the linear
    /// scan. The sidebar says so, because silently returning slower results
    /// looks like the app itself got slow.
    pub degraded: bool,
}

/// Text formats indexed by the drawer search. Mirrors `isTextFile` on the
/// frontend so the tree and the index agree on what is readable.
pub(crate) fn is_text_file(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase());
    matches!(
        ext.as_deref(),
        Some("md")
            | Some("markdown")
            | Some("mdx")
            | Some("txt")
            | Some("text")
            | Some("log")
            | Some("csv")
            | Some("tsv")
            | Some("css")
            | Some("scss")
            | Some("sass")
            | Some("less")
            | Some("styl")
            | Some("js")
            | Some("mjs")
            | Some("cjs")
            | Some("jsx")
            | Some("ts")
            | Some("mts")
            | Some("cts")
            | Some("tsx")
            | Some("vue")
            | Some("svelte")
            | Some("astro")
            | Some("html")
            | Some("htm")
            | Some("xhtml")
            | Some("xml")
            | Some("svg")
            | Some("json")
            | Some("jsonc")
            | Some("json5")
            | Some("yml")
            | Some("yaml")
            | Some("toml")
            | Some("ini")
            | Some("conf")
            | Some("cfg")
            | Some("properties")
            | Some("env")
            | Some("sh")
            | Some("bash")
            | Some("zsh")
            | Some("fish")
            | Some("bat")
            | Some("cmd")
            | Some("ps1")
            | Some("psm1")
            | Some("py")
            | Some("rb")
            | Some("php")
            | Some("lua")
            | Some("pl")
            | Some("r")
            | Some("rs")
            | Some("go")
            | Some("java")
            | Some("kt")
            | Some("kts")
            | Some("swift")
            | Some("c")
            | Some("h")
            | Some("cc")
            | Some("cpp")
            | Some("cxx")
            | Some("hpp")
            | Some("hxx")
            | Some("cs")
            | Some("fs")
            | Some("m")
            | Some("mm")
            | Some("sql")
            | Some("graphql")
            | Some("gql")
            | Some("proto")
            | Some("gradle")
            | Some("groovy")
    ) || matches!(
        path.file_name()
            .and_then(|value| value.to_str())
            .map(|value| value.to_ascii_lowercase())
            .as_deref(),
        Some("dockerfile")
            | Some("makefile")
            | Some("license")
            | Some("readme")
            | Some(".gitignore")
            | Some(".gitattributes")
            | Some(".editorconfig")
            | Some(".env")
            | Some(".npmrc")
            | Some(".nvmrc")
            | Some(".prettierrc")
            | Some(".eslintrc")
            | Some(".babelrc")
    )
}

/// Reads a note with the same encoding rules as the editor, so GBK/ANSI notes
/// are searchable instead of being silently skipped.
fn read_note(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    encoding::decode(&bytes).ok().map(|decoded| decoded.text)
}

fn clamp_boundary(text: &str, mut index: usize) -> usize {
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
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

#[tauri::command]
pub async fn search_drawer(
    drawer: String,
    query: String,
    limit: Option<usize>,
) -> AppResult<SearchResponse> {
    run_blocking(move || search_drawer_blocking(drawer, query, limit)).await
}

/// Builds the index / falls back to a scan on a blocking worker thread.
pub(crate) fn search_drawer_blocking(
    drawer: String,
    query: String,
    limit: Option<usize>,
) -> AppResult<SearchResponse> {
    let root = Path::new(&drawer);
    if !root.is_dir() {
        return Err(AppError::coded("not_a_folder", drawer));
    }
    let needle = query.trim().to_string();
    if needle.is_empty() {
        return Ok(SearchResponse {
            hits: Vec::new(),
            degraded: false,
        });
    }
    let max = limit.unwrap_or(50).clamp(1, 200);
    // Registered before waiting for the index lock: a query that arrives while
    // an older one is walking the tree makes the older one give up instead of
    // running to completion and then starting all over again.
    let token = Some(crate::index::begin_search(&drawer));

    // One-character queries produce no 2–3 grams; the scan is the intended path
    // there, so it is not reported as a degraded result.
    if needle.chars().count() >= 2 {
        match crate::index::search(&drawer, &needle, max, token) {
            Ok(hits) => {
                return Ok(SearchResponse {
                    hits,
                    degraded: false,
                })
            }
            Err(error) => {
                eprintln!("抽屉索引不可用，改用逐文件扫描：{error}");
                let hits = scan_search(drawer, needle, Some(max), token)?;
                return Ok(SearchResponse {
                    hits,
                    degraded: true,
                });
            }
        }
    }
    Ok(SearchResponse {
        hits: scan_search(drawer, needle, Some(max), token)?,
        degraded: false,
    })
}

/// Linear fallback used when tantivy cannot build an index.
///
/// Returns an empty result when a newer query for the same drawer started, so
/// rapid typing does not queue up full scans that will be thrown away.
fn scan_search(
    drawer: String,
    query: String,
    limit: Option<usize>,
    token: Option<u64>,
) -> AppResult<Vec<SearchHit>> {
    let root = Path::new(&drawer);
    if !root.is_dir() {
        return Err(AppError::coded("not_a_folder", drawer));
    }
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.unwrap_or(50).clamp(1, 200);

    let mut hits = Vec::new();
    let mut visited = 0usize;
    for entry in drawer_walker(root).flatten() {
        if entry.depth() == 0 {
            continue;
        }
        let Some(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() || !is_text_file(entry.path()) {
            continue;
        }
        // Cheap size check before reading: a one-letter query in a drawer full
        // of logs should not pull every megabyte into memory.
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > SCAN_MAX_FILE_BYTES {
            continue;
        }
        visited += 1;
        if visited % SCAN_CANCEL_CHECK == 0 && crate::index::search_cancelled(&drawer, token) {
            return Ok(Vec::new());
        }
        let rel = entry
            .path()
            .strip_prefix(root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        let path_match = rel.to_lowercase().contains(&needle);
        let content = match read_note(entry.path()) {
            Some(value) => value,
            None => continue,
        };
        // The count only feeds the score, so the lowercased copy is fine here;
        // offsets must come from `find_ci`, which stays anchored to `content`.
        let hits_in_content = content.to_lowercase().matches(&needle).count();
        if hits_in_content == 0 && !path_match {
            continue;
        }
        let found = crate::index::find_ci(&content, &needle);
        let (index, match_end) = match found {
            Some(range) => range,
            // Lowercasing is context-free here, so a Greek final sigma can
            // score a hit that `find_ci` cannot place. Keep the old
            // lowercased offset as a last resort instead of jumping to 0.
            None => {
                let byte = content.to_lowercase().find(&needle).unwrap_or(0);
                let start = clamp_boundary(&content, byte);
                (
                    start,
                    clamp_boundary(&content, (start + needle.len()).min(content.len())),
                )
            }
        };
        let start = clamp_boundary(&content, index.saturating_sub(40));
        let end = clamp_boundary(&content, (match_end + 90).min(content.len()));
        let fallback = entry
            .path()
            .file_stem()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();

        hits.push(SearchHit {
            path: rel,
            title: title_of(&content, &fallback),
            snippet: content[start..end].replace(['\n', '\r'], " "),
            score: hits_in_content + usize::from(path_match),
            match_kind: if path_match && hits_in_content == 0 {
                "path".into()
            } else {
                "content".into()
            },
            // `content` keeps the file's CRLF; the frontend counts occurrences
            // in the LF form it received, so fold the prefix first (E36).
            offset: encoding::normalized_char_offset(&content, index),
            match_text: if found.is_some() {
                content[index..match_end].to_string()
            } else {
                String::new()
            },
        });
    }

    hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.path.cmp(&b.path)));
    hits.truncate(limit);
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "markdrawer-search-{label}-{}-{stamp}",
            std::process::id()
        ))
    }

    #[test]
    fn scan_search_reports_path_matches_and_offsets() {
        let dir = temp_dir("path-match");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("关键词笔记.txt"), "正文没有命中，只有文件名有。\n").unwrap();
        fs::write(dir.join("other.md"), "前言\n命中词在这里\n").unwrap();

        let hits = scan_search(
            dir.to_string_lossy().to_string(),
            "关键词".into(),
            Some(10),
            None,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "关键词笔记.txt");
        assert_eq!(hits[0].match_kind, "path");

        let hits = scan_search(
            dir.to_string_lossy().to_string(),
            "命中词".into(),
            Some(10),
            None,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].match_kind, "content");
        assert_eq!(hits[0].offset, 3); // character offset, not byte offset
        assert_eq!(hits[0].match_text, "命中词");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_search_reports_lf_offsets_for_crlf_notes() {
        let dir = temp_dir("crlf-offset");
        fs::create_dir_all(&dir).unwrap();
        // Two CRLF breaks before the match: byte 6 on disk, character 4 after
        // the LF normalization the editor applies (TASKS E36).
        fs::write(dir.join("crlf.md"), "x\r\ny\r\nneedle\r\n").unwrap();

        let hits = scan_search(
            dir.to_string_lossy().to_string(),
            "needle".into(),
            Some(10),
            None,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].match_kind, "content");
        assert_eq!(hits[0].match_text, "needle");
        assert_eq!(hits[0].offset, 4);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_search_offsets_survive_length_changing_lowercase() {
        let dir = temp_dir("lowercase-offset");
        fs::create_dir_all(&dir).unwrap();
        // ẞ (3 bytes) lowercases to ß (2 bytes), so an offset taken from the
        // lowercased copy would slice the original mid-character.
        fs::write(dir.join("sharp.md"), "前言 aẞb 后续\n").unwrap();

        let hits = scan_search(
            dir.to_string_lossy().to_string(),
            "aßb".into(),
            Some(10),
            None,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].match_kind, "content");
        assert_eq!(hits[0].match_text, "aẞb");
        assert_eq!(hits[0].offset, 3); // 前 言 空 → 3 characters, not 4+ bytes
        assert!(
            hits[0].snippet.contains("aẞb"),
            "snippet drifted: {}",
            hits[0].snippet
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_search_skips_files_over_the_size_cap() {
        use std::io::Write;

        let dir = temp_dir("too-big");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("small.md"), "needle\n").unwrap();
        // Sparse file: `set_len` sets the size without writing the zeros, so
        // this costs no disk I/O and no time.
        let big = dir.join("big.md");
        let mut file = fs::File::create(&big).unwrap();
        file.write_all(b"needle\n").unwrap();
        file.set_len(SCAN_MAX_FILE_BYTES + 1).unwrap();
        drop(file);

        let hits = scan_search(
            dir.to_string_lossy().to_string(),
            "needle".into(),
            Some(10),
            None,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "small.md");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_search_reads_gbk_notes() {
        let dir = temp_dir("gbk");
        fs::create_dir_all(&dir).unwrap();
        let bytes =
            encoding::encode("中文测试\n关键词：文屉\n", encoding::GBK_LABEL, false).unwrap();
        fs::write(dir.join("gbk.md"), bytes).unwrap();

        let hits = scan_search(
            dir.to_string_lossy().to_string(),
            "关键词".into(),
            Some(10),
            None,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].snippet.contains("关键词"));

        let _ = fs::remove_dir_all(&dir);
    }
}
