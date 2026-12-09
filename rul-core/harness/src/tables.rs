//! Keyword tables of the AI rule plugin — the single source of truth for the generated
//! `data seg` block in `rul-core/src/ai_rules.rls`.
//!
//! Ported verbatim from v3 `crates/rustsale-core/src/ai/intent.rs` (rule tables + fallbacks,
//! in priority order) and `crates/rustsale-core/src/ai/policy.rs` (default forbidden words,
//! unsubscribe apology / sales-push words, price-mention words).
//!
//! Regenerate the committed `.rls` after editing: `RSV4_REGEN_AI_RULES=1 cargo test -p
//! rustsale-rul-harness --test tables_sync`.

use crate::ai_rules::IntentCode;
use crate::normalize::remove_vietnamese_accents;

/// One intent rule: v3 matches `lower.contains(accented) || unaccented.contains(unaccented)`.
/// Because `unaccented == fold(accented)` for every entry (checked by tests), the plugin only
/// searches the folded text for `unaccented`, which is equivalent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IntentKeyword {
    /// Keyword as written in v3 (reported as the matched keyword).
    pub accented: &'static str,
    /// Accent-folded keyword searched by the plugin.
    pub unaccented: &'static str,
    /// v3 confidence × 100.
    pub confidence_pct: u8,
    /// Intent returned on match.
    pub intent: IntentCode,
}

const fn kw(
    accented: &'static str,
    unaccented: &'static str,
    confidence_pct: u8,
    intent: IntentCode,
) -> IntentKeyword {
    IntentKeyword {
        accented,
        unaccented,
        confidence_pct,
        intent,
    }
}

use IntentCode::{
    AskingPrice as P, Complaint as C, GeneralInquiry as G, ProductInquiry as I,
    ScheduleMeeting as S, Unsubscribe as U,
};

/// Intent keywords in v3 evaluation order: unsubscribe, complaint, schedule, price, product,
/// general, then the two single-word fallbacks ("giá" 0.85, "tư vấn" 0.80).
pub const INTENT_KEYWORDS: &[IntentKeyword] = &[
    // 1. Unsubscribe (safety gate)
    kw("đừng gửi", "dung gui", 98, U),
    kw("ngừng gửi", "ngung gui", 98, U),
    kw("đừng nhắn", "dung nhan", 98, U),
    kw("đừng làm phiền", "dung lam phien", 99, U),
    kw("không muốn nhận", "khong muon nhan", 95, U),
    kw("hủy nhận tin", "huy nhan tin", 99, U),
    kw("xóa số", "xoa so", 95, U),
    kw("chặn số", "chan so", 95, U),
    kw("bỏ theo dõi", "bo theo doi", 95, U),
    kw("phiền quá", "phien qua", 90, U),
    kw("stop", "stop", 95, U),
    kw("unsubscribe", "unsubscribe", 99, U),
    kw("remove me", "remove me", 95, U),
    kw("don't message", "don't message", 95, U),
    kw("spam", "spam", 85, U),
    // 2. Complaint (CRM risk gate)
    kw("khiếu nại", "khieu nai", 98, C),
    kw("hàng lỗi", "hang loi", 98, C),
    kw("lỗi rồi", "loi roi", 98, C),
    kw("bị lỗi", "bi loi", 95, C),
    kw("hỏng rồi", "hong roi", 98, C),
    kw("bị hỏng", "bi hong", 95, C),
    kw("thất vọng", "that vong", 95, C),
    kw("quá tệ", "qua te", 95, C),
    kw("chất lượng kém", "chat luong kem", 95, C),
    kw("hoàn tiền", "hoan tien", 98, C),
    kw("trả hàng", "tra hang", 95, C),
    kw("đổi trả", "doi tra", 90, C),
    kw("lừa đảo", "lua dao", 99, C),
    kw("bực mình", "buc minh", 90, C),
    kw("giao sai", "giao sai", 95, C),
    kw("chưa nhận được hàng", "chua nhan duoc hang", 92, C),
    kw("complaint", "complaint", 95, C),
    kw("broken", "broken", 95, C),
    kw("defective", "defective", 95, C),
    kw("refund", "refund", 95, C),
    kw("scam", "scam", 95, C),
    // 3. Schedule meeting
    kw("mai qua", "mai qua", 95, S),
    kw("chiều nay qua", "chieu nay qua", 95, S),
    kw("sáng mai qua", "sang mai qua", 95, S),
    kw("qua xem hàng", "qua xem hang", 98, S),
    kw("đến xem hàng", "den xem hang", 98, S),
    kw("tới xem", "toi xem", 95, S),
    kw("hẹn gặp", "hen gap", 98, S),
    kw("đặt lịch", "dat lich", 95, S),
    kw("lên lịch", "len lich", 95, S),
    kw("mấy giờ mở cửa", "may gio mo cua", 90, S),
    kw("địa chỉ ở đâu", "dia chi o dau", 85, S),
    kw("qua shop", "qua shop", 90, S),
    kw("xem demo", "xem demo", 92, S),
    kw("gọi tư vấn cho mình", "goi tu van cho minh", 88, S),
    kw("appointment", "appointment", 95, S),
    kw("schedule", "schedule", 95, S),
    kw("visit store", "visit store", 95, S),
    kw("demo", "demo", 85, S),
    // 4. Asking price
    kw("giá bao nhiêu", "gia bao nhieu", 99, P),
    kw("báo giá", "bao gia", 98, P),
    kw("xin giá", "xin gia", 95, P),
    kw("bnhieu", "bnhieu", 95, P),
    kw("bn tiền", "bn tien", 95, P),
    kw("bao tiền", "bao tien", 95, P),
    kw("inbox giá", "inbox gia", 98, P),
    kw("ib giá", "ib gia", 98, P),
    kw("chi phí thế nào", "chi phi the nao", 95, P),
    kw("bảng giá", "bang gia", 95, P),
    kw("bao nhiêu một", "bao nhieu mot", 95, P),
    kw("giá sao", "gia sao", 95, P),
    kw("giá thế nào", "gia the nao", 95, P),
    kw("có giảm giá không", "co giam gia khong", 90, P),
    kw("chiết khấu", "chiet khau", 90, P),
    kw("có fix không", "co fix khong", 90, P),
    kw("giá bn", "gia bn", 95, P),
    kw("phí ship", "phi ship", 85, P),
    kw("how much", "how much", 98, P),
    kw("price", "price", 90, P),
    kw("cost", "cost", 90, P),
    kw("quote", "quote", 90, P),
    // 5. Product inquiry
    kw("tư vấn sản phẩm", "tu van san pham", 95, I),
    kw("tư vấn giúp", "tu van giup", 90, I),
    kw("tư vấn cho mình", "tu van cho minh", 90, I),
    kw("thông tin sản phẩm", "thong tin san pham", 95, I),
    kw("tính năng", "tinh nang", 90, I),
    kw("bên bạn có", "ben ban co", 88, I),
    kw("shop có bán", "shop co ban", 88, I),
    kw("còn hàng không", "con hang khong", 92, I),
    kw("hàng có sẵn", "hang co san", 90, I),
    kw("mẫu mã", "mau ma", 88, I),
    kw("chất liệu", "chat lieu", 88, I),
    kw("kích thước", "kich thuoc", 88, I),
    kw("màu sắc", "mau sac", 88, I),
    kw("có những loại nào", "co nhung loai nao", 90, I),
    kw("xem mẫu", "xem mau", 90, I),
    kw("product info", "product info", 90, I),
    kw("specifications", "specifications", 90, I),
    kw("available", "available", 85, I),
    // 6. General inquiry
    kw("chào shop", "chao shop", 85, G),
    kw("alo", "alo", 80, G),
    kw("hello", "hello", 80, G),
    kw("hi shop", "hi shop", 80, G),
    kw("xin chào", "xin chao", 85, G),
    kw("có ai không", "co ai khong", 80, G),
    // Fallbacks: `lower ∋ "giá" || unaccented ∋ "gia" || lower ∋ "price"` (price is already a
    // rule above) and `lower ∋ "tư vấn" || unaccented ∋ "tu van"`.
    kw("giá", "gia", 85, P),
    kw("tư vấn", "tu van", 80, I),
];

/// v3 `PolicyConfig::default().forbidden_words`, in reason order.
pub const DEFAULT_FORBIDDEN_WORDS: &[&str] = &[
    "đm",
    "dm",
    "dmm",
    "vcl",
    "vl",
    "đĩ",
    "chó chết",
    "khốn nạn",
    "đồ lừa đảo",
    "fuck",
    "bitch",
    "scam",
    "bit.ly/scam",
    "chuyển tiền ngay vào tài khoản cá nhân",
];

/// v3 unsubscribe reply apology words (`is_apologetic`, matched on the lower-cased reply).
pub const APOLOGETIC_WORDS: &[&str] = &[
    "ngừng",
    "hủy",
    "xin lỗi",
    "không làm phiền",
    "thông cảm",
    "đã xóa",
];

/// v3 unsubscribe reply sales-push words (`is_pushy`).
pub const SALES_PUSH_WORDS: &[&str] = &["khuyến mãi", "mua ngay", "giảm giá", "đặt hàng"];

/// v3 `mentions_price` words for asking-price replies.
pub const PRICE_MENTION_WORDS: &[&str] = &["giá", "đ", "k", "vnd", "triệu"];

/// Maximum number of forbidden words: the hit mask occupies result bits 32..62.
pub const MAX_FORBIDDEN_WORDS: usize = 31;

/// Policy table group ids (seg 1 entry byte 1).
const GROUP_FORBIDDEN: u8 = 0;
const GROUP_APOLOGETIC: u8 = 1;
const GROUP_SALES_PUSH: u8 = 2;
const GROUP_PRICE_MENTION: u8 = 3;

/// Marker lines delimiting the generated block in `ai_rules.rls`.
pub const BEGIN_MARKER: &str =
    "# BEGIN GENERATED DATA SEGMENTS (rul-core/harness/src/tables.rs) — do not edit by hand";
/// End marker of the generated block.
pub const END_MARKER: &str = "# END GENERATED DATA SEGMENTS";

/// Errors while rendering plugin tables.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum TableError {
    /// A keyword is empty or longer than 255 bytes (entry length is one byte).
    #[error("keyword {0:?} must be 1..=255 bytes")]
    KeywordLength(String),
    /// Too many forbidden words for the 31-bit hit mask.
    #[error("at most {MAX_FORBIDDEN_WORDS} forbidden words are supported, got {0}")]
    TooManyForbiddenWords(usize),
    /// The `.rls` template lacks the generated-block markers.
    #[error("ai_rules.rls template is missing the generated data segment markers")]
    MissingMarkers,
}

fn push_entry(seg: &mut Vec<u8>, header: &[u8], keyword: &str) -> Result<(), TableError> {
    let len = u8::try_from(keyword.len())
        .ok()
        .filter(|l| *l > 0)
        .ok_or_else(|| TableError::KeywordLength(keyword.to_owned()))?;
    seg.push(len);
    seg.extend_from_slice(header);
    seg.extend_from_slice(keyword.as_bytes());
    Ok(())
}

/// Seg 0: `[len][confidence %][intent][bytes]` per [`INTENT_KEYWORDS`] entry.
///
/// # Errors
/// [`TableError::KeywordLength`] if a keyword does not fit the one-byte length.
pub fn intent_segment() -> Result<Vec<u8>, TableError> {
    let mut seg = Vec::new();
    for k in INTENT_KEYWORDS {
        push_entry(&mut seg, &[k.confidence_pct, k.intent as u8], k.unaccented)?;
    }
    Ok(seg)
}

/// Seg 1: `[len][group][index][bytes]`. Forbidden words are folded exactly like v3
/// (`remove_vietnamese_accents(word.to_lowercase())`) and searched in the folded reply.
///
/// # Errors
/// [`TableError`] on an empty / oversized word or more than [`MAX_FORBIDDEN_WORDS`] words.
pub fn policy_segment<S: AsRef<str>>(forbidden_words: &[S]) -> Result<Vec<u8>, TableError> {
    if forbidden_words.len() > MAX_FORBIDDEN_WORDS {
        return Err(TableError::TooManyForbiddenWords(forbidden_words.len()));
    }
    let mut seg = Vec::new();
    for (idx, word) in forbidden_words.iter().enumerate() {
        let folded = remove_vietnamese_accents(&word.as_ref().to_lowercase());
        let idx = u8::try_from(idx).map_err(|_| TableError::TooManyForbiddenWords(idx))?;
        push_entry(&mut seg, &[GROUP_FORBIDDEN, idx], &folded)?;
    }
    for (group, words) in [
        (GROUP_APOLOGETIC, APOLOGETIC_WORDS),
        (GROUP_SALES_PUSH, SALES_PUSH_WORDS),
        (GROUP_PRICE_MENTION, PRICE_MENTION_WORDS),
    ] {
        for word in words {
            push_entry(&mut seg, &[group, 0], word)?;
        }
    }
    Ok(seg)
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
}

/// Renders the generated `data seg` lines for the given forbidden-word list.
///
/// # Errors
/// See [`intent_segment`] and [`policy_segment`].
pub fn render_data_segments<S: AsRef<str>>(forbidden_words: &[S]) -> Result<String, TableError> {
    let seg0 = intent_segment()?;
    let seg1 = policy_segment(forbidden_words)?;
    Ok(format!(
        "data seg 0 hex \"{}\"\ndata seg 1 hex \"{}\"\n",
        hex(&seg0),
        hex(&seg1)
    ))
}

/// Returns `template` with its generated block replaced by tables rendered for
/// `forbidden_words`. Used both to keep `ai_rules.rls` in sync and to hot-compile a
/// customer-specific forbidden-word list.
///
/// # Errors
/// [`TableError::MissingMarkers`] if the markers are absent, or a rendering error.
pub fn render_ai_rules<S: AsRef<str>>(
    template: &str,
    forbidden_words: &[S],
) -> Result<String, TableError> {
    let begin = template
        .find(BEGIN_MARKER)
        .ok_or(TableError::MissingMarkers)?;
    let body_start = begin + BEGIN_MARKER.len();
    let end_rel = template
        .get(body_start..)
        .and_then(|rest| rest.find(END_MARKER))
        .ok_or(TableError::MissingMarkers)?;
    let end = body_start + end_rel;
    let head = template
        .get(..body_start)
        .ok_or(TableError::MissingMarkers)?;
    let tail = template.get(end..).ok_or(TableError::MissingMarkers)?;
    Ok(format!(
        "{head}\n{}{tail}",
        render_data_segments(forbidden_words)?
    ))
}
