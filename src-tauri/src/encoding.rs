// MARK#EZVE.COM
//! Text decoding / encoding and line-ending handling.
//!
//! Contract:
//! - The editor always works on Unicode text with `\n` line endings.
//! - Reading detects UTF-8 (with/without BOM) and the common CJK legacy
//!   encodings (GBK, GB18030, Big5, Shift_JIS, EUC-JP, EUC-KR), with
//!   Windows-1252 ("ANSI") as the western fallback. Undecodable bytes are
//!   reported through `lossy` instead of being silently dropped.
//! - Writing re-applies the target EOL and encoding. If the text contains
//!   characters the target encoding cannot represent, the write is rejected
//!   instead of silently producing `?` / garbled bytes.

use crate::error::{AppError, AppResult};
use chardetng::{EncodingDetector, Iso2022JpDetection, Utf8Detection};
use encoding_rs::{Encoding, BIG5, EUC_JP, EUC_KR, GB18030, GBK, SHIFT_JIS, WINDOWS_1252};

pub const UTF8: &str = "utf8";
pub const GBK_LABEL: &str = "gbk";
pub const GB18030_LABEL: &str = "gb18030";
pub const BIG5_LABEL: &str = "big5";
pub const SHIFT_JIS_LABEL: &str = "shift_jis";
pub const EUC_JP_LABEL: &str = "euc-jp";
pub const EUC_KR_LABEL: &str = "euc-kr";
pub const ANSI: &str = "ansi";

/// Every label the UI may offer. `utf8` doubles as UTF-8 without BOM; the BOM
/// is a separate write flag.
pub const SUPPORTED: &[&str] = &[
    UTF8,
    GBK_LABEL,
    GB18030_LABEL,
    BIG5_LABEL,
    SHIFT_JIS_LABEL,
    EUC_JP_LABEL,
    EUC_KR_LABEL,
    ANSI,
];

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

#[derive(Debug)]
pub struct DecodedText {
    pub text: String,
    pub encoding: String,
    pub bom: bool,
    /// At least one byte could not be decoded and became U+FFFD.
    pub lossy: bool,
}

/// OS default for brand-new documents: CRLF on Windows, LF elsewhere.
pub fn default_eol() -> &'static str {
    if cfg!(windows) {
        "crlf"
    } else {
        "lf"
    }
}

pub fn detect_eol(text: &str) -> &'static str {
    if text.is_empty() {
        return default_eol();
    }
    let crlf = text.matches("\r\n").count();
    let total_lf = text.matches('\n').count();
    let bare_lf = total_lf.saturating_sub(crlf);
    if crlf > 0 && crlf >= bare_lf {
        "crlf"
    } else {
        "lf"
    }
}

pub fn normalize_eol(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Character offset of `byte_offset` measured in the LF-normalized text.
///
/// Search hits carry an offset into the document the frontend receives, and
/// `DocPayload` runs [`normalize_eol`] first. Counting characters in the raw
/// text adds one for every `\r\n` before the match, which pushes the find jump
/// to a later hit (TASKS E36). `byte_offset` must sit on a character boundary,
/// which `find_ci` guarantees.
pub fn normalized_char_offset(text: &str, byte_offset: usize) -> usize {
    let prefix = &text[..byte_offset];
    let mut count = 0;
    let mut chars = prefix.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            // A CR only disappears when an LF follows it, and that LF may be
            // the first character of the match itself.
            let next_is_lf = match chars.peek() {
                Some(next) => *next == '\n',
                None => text[byte_offset..].starts_with('\n'),
            };
            if next_is_lf {
                continue;
            }
        }
        count += 1;
    }
    count
}

pub fn apply_eol(text: &str, eol: &str) -> String {
    let normalized = normalize_eol(text);
    match eol {
        "crlf" => normalized.replace('\n', "\r\n"),
        _ => normalized,
    }
}

pub fn is_supported(label: &str) -> bool {
    SUPPORTED.contains(&label)
}

/// Human-readable name used in save/convert errors.
fn display_label(label: &str) -> &'static str {
    match label {
        GBK_LABEL => "GBK",
        GB18030_LABEL => "GB18030",
        BIG5_LABEL => "Big5",
        SHIFT_JIS_LABEL => "Shift_JIS",
        EUC_JP_LABEL => "EUC-JP",
        EUC_KR_LABEL => "EUC-KR",
        ANSI => "ANSI（Windows-1252）",
        _ => "UTF-8",
    }
}

fn legacy_encoding(label: &str) -> Option<&'static Encoding> {
    match label {
        GBK_LABEL => Some(GBK),
        GB18030_LABEL => Some(GB18030),
        BIG5_LABEL => Some(BIG5),
        SHIFT_JIS_LABEL => Some(SHIFT_JIS),
        EUC_JP_LABEL => Some(EUC_JP),
        EUC_KR_LABEL => Some(EUC_KR),
        ANSI => Some(WINDOWS_1252),
        _ => None,
    }
}

/// Letters from scripts the CJK candidates are expected to produce. Used to
/// reject a clean-looking decode that is really mojibake.
fn script_hits(text: &str) -> usize {
    text.chars()
        .filter(|ch| {
            matches!(
                *ch as u32,
                0x1100..=0x11FF   // Hangul Jamo
                | 0x3040..=0x30FF // Hiragana + Katakana
                | 0x3400..=0x4DBF // CJK extension A
                | 0x4E00..=0x9FFF // CJK unified ideographs
                | 0xAC00..=0xD7AF // Hangul syllables
                | 0xF900..=0xFAFF // compatibility ideographs
                | 0xFF66..=0xFF9F // halfwidth katakana
                | 0x20000..=0x2FA1F // CJK extensions B–F
            )
        })
        .count()
}

pub fn decode(bytes: &[u8]) -> AppResult<DecodedText> {
    if bytes.is_empty() {
        return Ok(DecodedText {
            text: String::new(),
            encoding: UTF8.into(),
            bom: false,
            lossy: false,
        });
    }

    // BOMs first: UTF-16 files are reported instead of being mis-decoded.
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return Err(AppError::coded("encoding_utf16", ""));
    }

    if bytes.starts_with(UTF8_BOM) {
        let text = std::str::from_utf8(&bytes[UTF8_BOM.len()..])
            .map_err(|_| AppError::coded("encoding_bom_invalid", ""))?;
        return Ok(DecodedText {
            text: text.to_string(),
            encoding: UTF8.into(),
            bom: true,
            lossy: false,
        });
    }

    if bytes.contains(&0) {
        return Err(AppError::coded("encoding_binary", ""));
    }

    if let Ok(text) = std::str::from_utf8(bytes) {
        return Ok(DecodedText {
            text: text.to_string(),
            encoding: UTF8.into(),
            bom: false,
            lossy: false,
        });
    }

    Ok(detect_legacy(bytes))
}

/// Guesses one of the supported legacy encodings for bytes that are not valid
/// UTF-8. `chardetng` scores GBK, Big5, Shift_JIS, EUC-JP, EUC-KR and the
/// single-byte western candidates; a guess outside that set falls back to
/// UTF-8 (lossy), as requested for unknown content.
fn detect_legacy(bytes: &[u8]) -> DecodedText {
    let mut detector = EncodingDetector::new(Iso2022JpDetection::Deny);
    detector.feed(bytes, true);
    let guessed = detector.guess(None, Utf8Detection::Deny);

    match guessed.name() {
        "GBK" => {
            // GB18030 is a superset; four-byte sequences are invalid GBK but
            // perfectly decodable. encoding_rs decodes GBK with the GB18030
            // decoder, so a clean decode does not prove the bytes are GBK —
            // its GBK *encoder* would then refuse the text on save. Only keep
            // the GBK label when the text can be written back as GBK.
            if let Some(decoded) = decode_legacy_candidate(bytes, GBK, GBK_LABEL)
                .filter(|decoded| encode(&decoded.text, GBK_LABEL, false).is_ok())
            {
                return decoded;
            }
            if let Some(decoded) = decode_legacy_candidate(bytes, GB18030, GB18030_LABEL) {
                return decoded;
            }
        }
        "gb18030" => {
            if let Some(decoded) = decode_legacy_candidate(bytes, GB18030, GB18030_LABEL) {
                return decoded;
            }
        }
        "Big5" => {
            if let Some(decoded) = decode_legacy_candidate(bytes, BIG5, BIG5_LABEL) {
                return decoded;
            }
        }
        "Shift_JIS" => {
            if let Some(decoded) = decode_legacy_candidate(bytes, SHIFT_JIS, SHIFT_JIS_LABEL) {
                return decoded;
            }
        }
        "EUC-JP" => {
            if let Some(decoded) = decode_legacy_candidate(bytes, EUC_JP, EUC_JP_LABEL) {
                return decoded;
            }
        }
        "EUC-KR" => {
            if let Some(decoded) = decode_legacy_candidate(bytes, EUC_KR, EUC_KR_LABEL) {
                return decoded;
            }
        }
        "windows-1252" => {
            // Every byte is mappable, so this cannot fail.
            let (text, _) = WINDOWS_1252.decode_without_bom_handling(bytes);
            return DecodedText {
                text: text.into_owned(),
                encoding: ANSI.into(),
                bom: false,
                lossy: false,
            };
        }
        _ => {}
    }

    fallback_utf8(bytes)
}

fn decode_legacy_candidate(
    bytes: &[u8],
    encoding: &'static Encoding,
    label: &str,
) -> Option<DecodedText> {
    let (text, had_errors) = encoding.decode_without_bom_handling(bytes);
    if had_errors || script_hits(&text) == 0 {
        return None;
    }
    Some(DecodedText {
        text: text.into_owned(),
        encoding: label.into(),
        bom: false,
        lossy: false,
    })
}

/// "Unknown" content is opened as UTF-8 without BOM. Invalid sequences become
/// U+FFFD and are reported through `lossy` so the UI can suggest re-opening
/// with an explicit encoding; nothing is written until the user saves.
fn fallback_utf8(bytes: &[u8]) -> DecodedText {
    let text = String::from_utf8_lossy(bytes);
    let lossy = std::str::from_utf8(bytes).is_err();
    DecodedText {
        text: text.into_owned(),
        encoding: UTF8.into(),
        bom: false,
        lossy,
    }
}

/// Decodes the raw bytes as exactly `label`, for 文件 ▸ 以编码重新打开.
/// Invalid sequences are replaced (not rejected) so the user can inspect the
/// result; the caller reports `lossy`.
pub fn decode_as(bytes: &[u8], label: &str) -> AppResult<DecodedText> {
    if label == UTF8 {
        let body = bytes.strip_prefix(UTF8_BOM).unwrap_or(bytes);
        let text = String::from_utf8_lossy(body);
        return Ok(DecodedText {
            text: text.into_owned(),
            encoding: UTF8.into(),
            bom: bytes.starts_with(UTF8_BOM),
            lossy: std::str::from_utf8(body).is_err(),
        });
    }
    let encoding =
        legacy_encoding(label).ok_or_else(|| AppError::coded("encoding_unsupported", label))?;
    let (text, had_errors) = encoding.decode_without_bom_handling(bytes);
    Ok(DecodedText {
        text: text.into_owned(),
        encoding: label.into(),
        bom: false,
        lossy: had_errors,
    })
}

pub fn encode(text: &str, encoding: &str, bom: bool) -> AppResult<Vec<u8>> {
    if encoding == UTF8 {
        let mut bytes = Vec::with_capacity(text.len() + 3);
        if bom {
            bytes.extend_from_slice(UTF8_BOM);
        }
        bytes.extend_from_slice(text.as_bytes());
        return Ok(bytes);
    }
    let target = legacy_encoding(encoding)
        .ok_or_else(|| AppError::coded("encoding_unsupported", encoding))?;
    encode_checked(text, target, display_label(encoding))
}

fn encode_checked(text: &str, encoding: &'static Encoding, label: &str) -> AppResult<Vec<u8>> {
    let (bytes, _, had_errors) = encoding.encode(text);
    if had_errors {
        return Err(AppError::coded("encoding_unrepresentable", label));
    }
    // Round-trip check: never write bytes that decode back differently.
    let (roundtrip, decode_errors) = encoding.decode_without_bom_handling(&bytes);
    if decode_errors || roundtrip != text {
        return Err(AppError::coded("encoding_verify_failed", label));
    }
    Ok(bytes.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_and_strips_utf8_bom() {
        let mut bytes = UTF8_BOM.to_vec();
        bytes.extend_from_slice("你好".as_bytes());
        let decoded = decode(&bytes).unwrap();
        assert_eq!(decoded.text, "你好");
        assert_eq!(decoded.encoding, UTF8);
        assert!(decoded.bom);
        assert!(!decoded.lossy);
    }

    #[test]
    fn decodes_gbk_chinese() {
        let bytes = [0xD6, 0xD0, 0xCE, 0xC4]; // 中文
        let decoded = decode(&bytes).unwrap();
        assert_eq!(decoded.text, "中文");
        assert_eq!(decoded.encoding, GBK_LABEL);
    }

    #[test]
    fn decodes_big5_shift_jis_and_euc_kr() {
        let cases: &[(&'static Encoding, &str, &str)] = &[
            (BIG5, "繁體中文測試", BIG5_LABEL),
            (SHIFT_JIS, "日本語のテストです", SHIFT_JIS_LABEL),
            (EUC_JP, "日本語のテストです", EUC_JP_LABEL),
            (EUC_KR, "한국어 테스트입니다", EUC_KR_LABEL),
            (GB18030, "中文测试简体字", GB18030_LABEL),
        ];
        for (encoding, text, label) in cases {
            let (bytes, _, had_errors) = encoding.encode(text);
            assert!(!had_errors, "{label} encode");
            let decoded = decode(&bytes).unwrap();
            assert_eq!(decoded.text, *text, "{label} text");
            assert!(!decoded.lossy, "{label} lossy");
            // Detection may legitimately pick GBK for GB18030 content that only
            // uses the shared repertoire; the text must still be right.
            if *label != GB18030_LABEL {
                assert_eq!(decoded.encoding, *label);
            }
        }
    }

    #[test]
    fn four_byte_gb18030_is_never_mislabelled_as_gbk() {
        // U+20000 needs a four-byte GB18030 sequence. encoding_rs decodes GBK
        // with the GB18030 decoder, so this file looks like GBK, yet its GBK
        // *encoder* rejects the text — labelling it GBK would make saving the
        // untouched file fail.
        let text = "𠀀中文测试简体字示例文本";
        let (bytes, _, had_errors) = GB18030.encode(text);
        assert!(!had_errors, "GB18030 encode");
        let decoded = decode(&bytes).unwrap();
        assert_eq!(decoded.text, text);
        assert!(!decoded.lossy);
        assert_eq!(decoded.encoding, GB18030_LABEL);
        assert!(
            encode(&decoded.text, &decoded.encoding, decoded.bom).is_ok(),
            "a detected encoding must be able to write the text back"
        );
    }

    #[test]
    fn decodes_explicit_encoding_even_when_detection_would_differ() {
        let bytes = [0xD6, 0xD0, 0xCE, 0xC4]; // 中文 in GBK
        let decoded = decode_as(&bytes, GBK_LABEL).unwrap();
        assert_eq!(decoded.text, "中文");
        assert_eq!(decoded.encoding, GBK_LABEL);
        assert!(!decoded.lossy);

        let lossy = decode_as(&[0xFF, 0xFE, 0x41], UTF8).unwrap();
        assert!(lossy.lossy);
    }

    #[test]
    fn falls_back_to_ansi_for_western_bytes() {
        let bytes = [0xE9]; // é in Windows-1252
        let decoded = decode(&bytes).unwrap();
        assert_eq!(decoded.text, "é");
        assert_eq!(decoded.encoding, ANSI);
    }

    #[test]
    fn unknown_bytes_fall_back_to_lossy_utf8() {
        // A lone continuation byte is neither valid UTF-8 nor a CJK sequence.
        let decoded = decode(&[0x80, 0x80, 0x80]).unwrap();
        assert_eq!(decoded.encoding, UTF8);
        assert!(!decoded.bom);
        assert!(decoded.lossy);
        assert!(decoded.text.contains('\u{FFFD}'));
    }

    #[test]
    fn all_supported_encodings_roundtrip() {
        for label in SUPPORTED {
            let text = match *label {
                BIG5_LABEL => "繁體中文",
                SHIFT_JIS_LABEL | EUC_JP_LABEL => "日本語",
                EUC_KR_LABEL => "한국어",
                ANSI => "café",
                _ => "中文",
            };
            let bytes = encode(text, label, false).unwrap();
            let decoded = decode_as(&bytes, label).unwrap();
            assert_eq!(decoded.text, text, "{label}");
            assert!(!decoded.lossy, "{label}");
        }
    }

    #[test]
    fn gbk_encoding_roundtrips() {
        let bytes = encode("中文\n第二行", GBK_LABEL, false).unwrap();
        let decoded = decode(&bytes).unwrap();
        assert_eq!(decoded.text, "中文\n第二行");
    }

    #[test]
    fn rejects_characters_gbk_cannot_represent() {
        let result = encode("emoji 🙂", GBK_LABEL, false);
        assert!(result.is_err());
    }

    #[test]
    fn rejects_unknown_encoding_labels() {
        assert!(encode("x", "koi8-r", false).is_err());
        assert!(decode_as(b"x", "koi8-r").is_err());
    }

    #[test]
    fn eol_detection_and_conversion() {
        assert_eq!(detect_eol("a\r\nb\r\n"), "crlf");
        assert_eq!(detect_eol("a\nb\n"), "lf");
        assert_eq!(apply_eol("a\nb\n", "crlf"), "a\r\nb\r\n");
        assert_eq!(normalize_eol("a\r\nb\r"), "a\nb\n");
        // Mixed endings collapse to the target on save.
        assert_eq!(apply_eol("a\r\nb\nc\r", "lf"), "a\nb\nc\n");
        assert_eq!(apply_eol("a\r\nb\nc\r", "crlf"), "a\r\nb\r\nc\r\n");
    }

    #[test]
    fn normalized_char_offset_counts_lf_positions() {
        let body = "a\r\nb\r\na\r\n";
        // The second `a` sits at byte 6 in the file but at character 4 once
        // CRLF is folded to LF ("a\nb\na\n"); the raw count would report 6.
        assert_eq!(normalized_char_offset(body, 0), 0);
        assert_eq!(normalized_char_offset(body, 6), 4);
        assert_eq!(body[..6].chars().count(), 6);
        // A lone CR normalizes to one character, not two.
        assert_eq!(normalized_char_offset("a\rb", 2), 2);
        // A match starting on the LF of a CRLF must not count the CR.
        assert_eq!(normalized_char_offset("a\r\nb", 3), 2);
        assert_eq!(normalized_char_offset("a\r\nb", 2), 1);
        // Text without breaks is unchanged.
        assert_eq!(normalized_char_offset("中文笔记", 6), 2);
    }
}
