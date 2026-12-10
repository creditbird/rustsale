//! Host-side text normalisation that the plugin expects (byte-for-byte the v3 behaviour).
//!
//! Rul v1.2 has no Unicode case mapping, so lower-casing and accent folding stay on the host:
//! `to_lowercase()` from std, then the v3 `remove_vietnamese_accents` char map below.

/// Port of v3 `rustsale_core::ai::intent::remove_vietnamese_accents` (char-wise fold to ASCII
/// base letters for precomposed Vietnamese vowels and `đ`).
#[must_use]
pub fn remove_vietnamese_accents(s: &str) -> String {
    s.chars().map(fold_char).collect()
}

fn fold_char(c: char) -> char {
    match c {
        'à' | 'á' | 'ả' | 'ã' | 'ạ' | 'ă' | 'ằ' | 'ắ' | 'ẳ' | 'ẵ' | 'ặ' | 'â' | 'ầ' | 'ấ' | 'ẩ'
        | 'ẫ' | 'ậ' => 'a',
        'è' | 'é' | 'ẻ' | 'ẽ' | 'ẹ' | 'ê' | 'ề' | 'ế' | 'ể' | 'ễ' | 'ệ' => 'e',
        'ì' | 'í' | 'ỉ' | 'ĩ' | 'ị' => 'i',
        'ò' | 'ó' | 'ỏ' | 'õ' | 'ọ' | 'ô' | 'ồ' | 'ố' | 'ổ' | 'ỗ' | 'ộ' | 'ơ' | 'ờ' | 'ớ' | 'ở'
        | 'ỡ' | 'ợ' => 'o',
        'ù' | 'ú' | 'ủ' | 'ũ' | 'ụ' | 'ư' | 'ừ' | 'ứ' | 'ử' | 'ữ' | 'ự' => 'u',
        'ỳ' | 'ý' | 'ỷ' | 'ỹ' | 'ỵ' => 'y',
        'đ' => 'd',
        other => other,
    }
}

/// Text fed to `rul_ai_classify_intent`: v3 `classify_heuristics` works on
/// `remove_vietnamese_accents(text.trim().to_lowercase())`.
#[must_use]
pub fn intent_input(message: &str) -> String {
    remove_vietnamese_accents(&message.trim().to_lowercase())
}

/// Buffers fed to `rul_ai_policy_decide`: v3 `evaluate_proposed_reply` lower-cases the
/// untrimmed reply and folds accents on the lower-cased text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyText {
    /// `reply.to_lowercase()`.
    pub lower: String,
    /// `remove_vietnamese_accents(&lower)`.
    pub unaccented: String,
    /// `reply.trim().len()` in bytes (v3 short-reply rule).
    pub trimmed_len: usize,
}

/// Normalises a proposed reply for the policy export.
#[must_use]
pub fn policy_input(reply: &str) -> PolicyText {
    let lower = reply.to_lowercase();
    let unaccented = remove_vietnamese_accents(&lower);
    PolicyText {
        lower,
        unaccented,
        trimmed_len: reply.trim().len(),
    }
}
