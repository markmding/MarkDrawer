// MARK#EZVE.COM
use serde::{Serialize, Serializer};

/// Prefix the frontend parses to localize a backend error (E41, ADR-082).
pub const CODE_PREFIX: &str = "[mk:";

/// One backend failure.
///
/// Every variant that can reach the UI carries a stable, language-neutral code.
/// The sentence itself lives in `src/lib/i18n/{zh-CN,en}.ts` under
/// `errors.<code>`, and the frontend substitutes `{detail}` into it; a code the
/// table does not know falls back to the detail, never to a bare marker. The
/// `Display` text is for logs only, so it stays language-neutral too (global
/// rule 48) instead of shipping Chinese through the error channel.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("outside_drawer: {0}")]
    OutsideDrawer(String),
    #[error("index: {0}")]
    Tantivy(#[from] tantivy::TantivyError),
    /// The save-conflict stamp. The frontend matches this token verbatim before
    /// localizing anything, so it must never carry a code (ADR-082).
    #[error("CONFLICT:{0}")]
    Conflict(u64),
    #[error("{code}: {detail}")]
    Coded { code: &'static str, detail: String },
}

impl AppError {
    /// Creates a user-visible failure with a stable code (E41). `detail` carries
    /// only data (a path, an encoding label, an OS message), never a sentence,
    /// so no Chinese leaks into the English interface (global rule 47).
    pub fn coded(code: &'static str, detail: impl std::fmt::Display) -> Self {
        AppError::Coded {
            code,
            detail: detail.to_string(),
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let text = match self {
            AppError::Io(error) => format!("{CODE_PREFIX}io] {error}"),
            AppError::OutsideDrawer(path) => format!("{CODE_PREFIX}outside_drawer] {path}"),
            AppError::Tantivy(error) => format!("{CODE_PREFIX}index] {error}"),
            AppError::Coded { code, detail } => format!("{CODE_PREFIX}{code}] {detail}"),
            // `Conflict` and any future uncoded variant keep their Display text.
            other => other.to_string(),
        };
        serializer.serialize_str(&text)
    }
}

pub type AppResult<T> = Result<T, AppError>;

#[cfg(test)]
mod tests {
    use super::*;

    fn serialized(error: AppError) -> String {
        serde_json::to_string(&error).expect("serialize")
    }

    #[test]
    fn coded_errors_carry_their_code_and_detail() {
        assert_eq!(
            serialized(AppError::coded("not_a_folder", "C:/notes")),
            "\"[mk:not_a_folder] C:/notes\""
        );
        assert_eq!(
            serialized(AppError::coded("path_empty", "")),
            "\"[mk:path_empty] \""
        );
    }

    #[test]
    fn structured_errors_get_a_code_too() {
        let io = AppError::from(std::io::Error::new(std::io::ErrorKind::Other, "denied"));
        assert_eq!(serialized(io), "\"[mk:io] denied\"");
        assert_eq!(
            serialized(AppError::OutsideDrawer("../x".into())),
            "\"[mk:outside_drawer] ../x\""
        );
    }

    #[test]
    fn the_conflict_token_stays_raw_for_the_frontend() {
        assert_eq!(serialized(AppError::Conflict(42)), "\"CONFLICT:42\"");
        assert!(!serialized(AppError::Conflict(42)).contains(CODE_PREFIX));
    }

    #[test]
    fn display_is_log_text_not_user_copy() {
        assert_eq!(
            AppError::coded("not_a_folder", "x").to_string(),
            "not_a_folder: x"
        );
    }
}
