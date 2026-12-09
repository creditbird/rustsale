//! Parity of the AOT-compiled `ai_rules.rls` plugin with the v3 Rust implementation
//! (`rustsale_core::ai::{IntentClassifier, PolicyGate}`) on curated, exhaustive-keyword and
//! pseudo-random inputs.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use rustsale_core::ai::{
    CustomerIntent, IntentClassifier, LeadEvidenceContext, PolicyConfig, PolicyDecision,
    PolicyGate, ProductEvidence,
};
use rustsale_rul_harness::ai_rules::{
    AiRulesPlugin, Decision, IntentCode, PolicyContext, PolicyVerdict, Reason,
};
use rustsale_rul_harness::tables::{DEFAULT_FORBIDDEN_WORDS, INTENT_KEYWORDS};

fn bundled() -> AiRulesPlugin {
    AiRulesPlugin::bundled(&std::env::temp_dir()).expect("compile + load bundled ai_rules.rls")
}

// ---------------------------------------------------------------------------------------
// Intent
// ---------------------------------------------------------------------------------------

fn assert_intent_parity(plugin: &AiRulesPlugin, message: &str) {
    let v3 = IntentClassifier::classify_heuristics(message);
    let got = plugin.classify(message).expect("classify");
    let ctx = format!("message {message:?}: v3 {v3:?}, plugin {got:?}");
    assert_eq!(got.intent.as_str(), v3.intent.as_str(), "{ctx}");
    assert_eq!(
        f64::from(got.confidence_pct),
        (v3.confidence * 100.0).round(),
        "{ctx}"
    );
    assert_eq!(
        got.matched_keyword(),
        v3.matched_keywords.first().map(String::as_str),
        "{ctx}"
    );
}

/// 32 hand-picked messages (expected v3 results noted for the reviewer).
const CURATED_MESSAGES: &[&str] = &[
    "",                                     // general 50, no keyword
    "   \t\n ",                             // general 50 (trimmed empty)
    "Shop ơi giá bao nhiêu vậy?",           // asking_price 99
    "GIÁ BAO NHIÊU",                        // upper-case
    "gia bao nhieu",                        // typed without accents
    "Đừng gửi tin nữa nhé",                 // unsubscribe 98
    "STOP",                                 // unsubscribe 95
    "hàng lỗi rồi, tôi muốn hoàn tiền",     // complaint 98 (first rule wins)
    "Mai qua xem hàng được không shop",     // schedule 95 ("mai qua" before "qua xem hàng")
    "cho xin báo giá sỉ",                   // asking_price 98
    "tư vấn giúp mình với",                 // product 90
    "alo shop",                             // general 80
    "Xin chào",                             // general 85
    "spam quá, scam à",                     // unsubscribe "spam" beats complaint "scam"
    "đồ lừa đảo",                           // complaint 99
    "how much is it?",                      // asking_price 98
    "I want a refund",                      // complaint 95
    "demo",                                 // schedule 85
    "giá?",                                 // fallback asking_price 85
    "mình cần tư vấn",                      // fallback product 80
    "ok cảm ơn",                            // default general 60
    "Bên bạn có mẫu nào màu sắc đẹp không", // product "bên bạn có" 88
    "ĐỊA CHỈ Ở ĐÂU",                        // schedule 85
    "is it available?",                     // product 85
    "\t\n giá bao nhiêu \n",                // surrounding whitespace
    "Ｇiá",                                 // full-width G: no fold, default 60
    "khie\u{302}\u{301}u na\u{323}i",       // NFD accents: v3 fold misses, default 60
    "phí ship ra sao, có fix không",        // asking_price: "có fix không" listed first
    "don't message me again",               // apostrophe keyword
    "remove me from the list",              // unsubscribe 95
    "cho mình xem mẫu áo",                  // product "xem mẫu" 90
    "lên lịch hẹn gặp giúp em",             // schedule "hẹn gặp" (listed before "lên lịch")
];

#[test]
fn intent_curated_cases_match_v3() {
    let plugin = bundled();
    assert!(CURATED_MESSAGES.len() >= 20);
    for m in CURATED_MESSAGES {
        assert_intent_parity(&plugin, m);
    }
    println!("intent curated parity: {} cases", CURATED_MESSAGES.len());
}

#[test]
fn intent_every_keyword_matches_v3() {
    let plugin = bundled();
    let mut n = 0;
    for k in INTENT_KEYWORDS {
        for m in [
            k.accented.to_owned(),
            k.unaccented.to_owned(),
            k.accented.to_uppercase(),
            format!("Dạ cho em hỏi {} ạ", k.accented),
            format!("{}!!!", k.unaccented.to_uppercase()),
        ] {
            assert_intent_parity(&plugin, &m);
            n += 1;
        }
    }
    println!("intent keyword parity: {n} cases");
}

#[test]
fn intent_long_message_matches_v3() {
    let plugin = bundled();
    let filler = "xin vui lòng chờ một chút ".repeat(4_000); // ~100 KB
    assert_intent_parity(&plugin, &format!("{filler} báo giá"));
    assert_intent_parity(&plugin, &filler);
}

/// Tiny deterministic PRNG (no dev-dependency needed).
struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }
    fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[(self.next() as usize) % xs.len()]
    }
    fn chance(&mut self, pct: u64) -> bool {
        self.next() % 100 < pct
    }
}

const FRAGMENTS: &[&str] = &[
    "giá",
    "gia",
    "bao",
    "nhiêu",
    "tư",
    "vấn",
    "tu",
    "van",
    "hàng",
    "lỗi",
    "đ",
    "k",
    "vnd",
    "triệu",
    "shop",
    "mai",
    "qua",
    "xem",
    "sp",
    "st",
    "op",
    "spa",
    "m",
    "dm",
    "đm",
    "vcl",
    "vl",
    "hủy",
    "ngừng",
    "xin",
    "lỗi",
    "khuyến",
    "mãi",
    "mua",
    "ngay",
    "đặt",
    "hàng",
    "OK",
    "Dạ",
    "ạ",
    "!",
    "?",
    "  ",
    "\n",
    "Đ",
    "Ư",
    "chó",
    "chết",
    "scam",
    "bit.ly/scam",
    "fuck",
    "giảm",
    "giá",
    "đồ",
    "lừa",
    "đảo",
    "price",
    "how",
    "much",
    "demo",
    "alo",
    "hello",
    "ib",
    "inbox",
];

fn random_text(rng: &mut Lcg, max_words: u64) -> String {
    let n = rng.next() % (max_words + 1);
    let mut s = String::new();
    for _ in 0..n {
        if !s.is_empty() && rng.chance(70) {
            s.push(' ');
        }
        s.push_str(rng.pick(FRAGMENTS));
    }
    s
}

#[test]
fn intent_pseudo_random_matches_v3() {
    let plugin = bundled();
    let mut rng = Lcg(0x5eed_0134);
    for _ in 0..3_000 {
        let m = random_text(&mut rng, 8);
        assert_intent_parity(&plugin, &m);
    }
    println!("intent pseudo-random parity: 3000 cases");
}

// ---------------------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------------------

fn v3_intent(i: IntentCode) -> CustomerIntent {
    match i {
        IntentCode::AskingPrice => CustomerIntent::AskingPrice,
        IntentCode::ProductInquiry => CustomerIntent::ProductInquiry,
        IntentCode::ScheduleMeeting => CustomerIntent::ScheduleMeeting,
        IntentCode::Complaint => CustomerIntent::Complaint,
        IntentCode::Unsubscribe => CustomerIntent::Unsubscribe,
        IntentCode::GeneralInquiry => CustomerIntent::GeneralInquiry,
    }
}

fn evidence(ctx: &PolicyContext) -> LeadEvidenceContext {
    LeadEvidenceContext {
        lead_id: 1,
        lead_name: "Lead".into(),
        lead_company: "Co".into(),
        lead_phone: String::new(),
        lead_email: String::new(),
        lead_status: "new".into(),
        lead_value: ctx.lead_value_vnd as f64,
        lead_currency: "VND".into(),
        lead_about: None,
        lead_address: None,
        deal_stage: None,
        deal_value: ctx.deal_value_vnd.map(|v| v as f64),
        deal_title: None,
        journey_stage: None,
        active_campaign_name: None,
        recent_messages: Vec::new(),
        known_products: (0..ctx.known_products)
            .map(|i| ProductEvidence {
                name: format!("SP {i}"),
                price: 100_000.0,
                currency: "VND".into(),
                category: None,
                description: None,
            })
            .collect(),
        relationship_status: None,
        categories: Vec::new(),
        verified_channels: Vec::new(),
    }
}

fn gate(ctx: &PolicyContext, forbidden: &[String]) -> PolicyGate {
    PolicyGate::new(PolicyConfig {
        min_confidence_threshold: ctx.min_confidence,
        forbidden_words: forbidden.to_vec(),
        require_review_for_complaints: ctx.review_complaints,
        require_review_for_price_quotes: ctx.review_price_quotes,
        require_review_for_deals_above: ctx.deal_threshold_vnd.map(|v| v as f64),
        max_auto_approved_discount_percent: 0.0,
    })
}

/// v3 reason string → (reason, forbidden word if any).
fn classify_v3_reason(s: &str) -> (Reason, Option<String>) {
    const MAP: &[(&str, Reason)] = &[
        (
            "Khách hàng yêu cầu hủy nhận tin",
            Reason::UnsubscribeSalesPush,
        ),
        (
            "Cần nhân viên xác nhận việc hủy",
            Reason::UnsubscribeNeedsConfirmation,
        ),
        ("Độ tin cậy AI", Reason::LowConfidence),
        ("Khách hàng đang khiếu nại", Reason::Complaint),
        ("Hợp đồng giá trị cao", Reason::HighValueDeal),
        (
            "Báo giá cho khách hàng nhưng chưa có",
            Reason::PriceWithoutCatalog,
        ),
        ("Cam kết về giá", Reason::PriceCommitment),
        ("Nội dung phản hồi quá ngắn", Reason::ReplyTooShort),
    ];
    if let Some(rest) = s.strip_prefix("Phát hiện từ cấm / phản cảm: \"") {
        let word = rest.strip_suffix('"').expect("quoted word");
        return (Reason::ForbiddenWord, Some(word.to_owned()));
    }
    for (prefix, r) in MAP {
        if s.starts_with(prefix) {
            return (*r, None);
        }
    }
    panic!("unmapped v3 reason {s:?}");
}

fn assert_policy_parity(plugin: &AiRulesPlugin, reply: &str, ctx: &PolicyContext) {
    let words = plugin.forbidden_words().to_vec();
    let v3 = gate(ctx, &words).evaluate_proposed_reply(
        reply,
        &v3_intent(ctx.intent),
        ctx.confidence,
        &evidence(ctx),
    );
    let got: PolicyVerdict = plugin.decide(reply, ctx).expect("decide");
    let msg = format!("reply {reply:?} ctx {ctx:?}: v3 {v3:?}, plugin {got:?}");
    let (decision, v3_reasons) = match &v3 {
        PolicyDecision::ApproveAuto => (Decision::ApproveAuto, Vec::new()),
        PolicyDecision::RequireReview { reasons } => (Decision::RequireReview, reasons.clone()),
        PolicyDecision::Reject { reasons } => (Decision::Reject, reasons.clone()),
    };
    assert_eq!(got.decision, decision, "{msg}");
    let mapped: Vec<(Reason, Option<String>)> =
        v3_reasons.iter().map(|s| classify_v3_reason(s)).collect();
    let v3_kinds: Vec<Reason> = mapped.iter().map(|(r, _)| *r).collect();
    assert_eq!(got.reasons(), v3_kinds, "{msg}");
    let v3_words: Vec<String> = mapped.into_iter().filter_map(|(_, w)| w).collect();
    let got_words: Vec<String> = got
        .forbidden_hits()
        .into_iter()
        .map(|i| words[i].clone())
        .collect();
    assert_eq!(got_words, v3_words, "{msg}");
}

fn ctx(intent: IntentCode, confidence: f64) -> PolicyContext {
    PolicyContext::v3_default(intent, confidence)
}

#[allow(clippy::too_many_lines)]
fn curated_policy_cases() -> Vec<(&'static str, PolicyContext)> {
    use IntentCode::*;
    vec![
        // 1. price quote, no catalog, lead value 0 -> review (price w/o catalog)
        ("Dạ shop xin gửi báo giá 250k ạ", ctx(AskingPrice, 0.95)),
        // 2. same with a known product -> review (price commitment)
        (
            "Dạ shop xin gửi báo giá 250k ạ",
            PolicyContext {
                known_products: 1,
                ..ctx(AskingPrice, 0.95)
            },
        ),
        // 3. profanity -> reject
        ("đm", ctx(GeneralInquiry, 0.95)),
        // 4. upper-case profanity -> reject ("dm")
        ("DM shop nhé", ctx(GeneralInquiry, 0.95)),
        // 5. multi-word forbidden phrase
        ("Đồ lừa đảo", ctx(Complaint, 0.95)),
        // 6. unsubscribe, apologetic -> approve
        (
            "Dạ shop đã hủy đăng ký, xin lỗi anh",
            ctx(Unsubscribe, 0.95),
        ),
        // 7. unsubscribe, sales push -> reject
        ("Mua ngay kẻo hết khuyến mãi", ctx(Unsubscribe, 0.95)),
        // 8. unsubscribe, not confirmed -> review
        ("Dạ vâng ạ", ctx(Unsubscribe, 0.95)),
        // 9. complaint -> review
        (
            "Dạ shop rất tiếc, sẽ đổi hàng cho anh",
            ctx(Complaint, 0.95),
        ),
        // 10. complaint review disabled -> approve
        (
            "Dạ shop rất tiếc, sẽ đổi hàng cho anh",
            PolicyContext {
                review_complaints: false,
                ..ctx(Complaint, 0.95)
            },
        ),
        // 11. low confidence -> review
        ("Dạ shop chào anh ạ", ctx(GeneralInquiry, 0.5)),
        // 12. deal value above threshold -> review
        (
            "Dạ em gửi hợp đồng",
            PolicyContext {
                deal_value_vnd: Some(60_000_000),
                ..ctx(ProductInquiry, 0.9)
            },
        ),
        // 13. no deal value, lead value exactly at threshold (>=) -> review
        (
            "Dạ em gửi hợp đồng",
            PolicyContext {
                lead_value_vnd: 50_000_000,
                ..ctx(ProductInquiry, 0.9)
            },
        ),
        // 14. deal value below threshold wins over large lead value -> approve
        (
            "Dạ em gửi hợp đồng",
            PolicyContext {
                deal_value_vnd: Some(1),
                lead_value_vnd: 90_000_000,
                ..ctx(ProductInquiry, 0.9)
            },
        ),
        // 15. no threshold configured -> approve
        (
            "Dạ em gửi hợp đồng",
            PolicyContext {
                deal_threshold_vnd: None,
                lead_value_vnd: 90_000_000,
                ..ctx(ProductInquiry, 0.9)
            },
        ),
        // 16. too short
        ("ok", ctx(GeneralInquiry, 0.95)),
        // 17. too short after trim (5 bytes of spaces around)
        ("   ok   ", ctx(GeneralInquiry, 0.95)),
        // 18. empty reply to a price question: price commitment + too short
        ("", ctx(AskingPrice, 0.95)),
        // 19. clean general reply -> approve
        ("Dạ shop chào anh, anh cần gì ạ", ctx(GeneralInquiry, 0.9)),
        // 20. several forbidden words, v3 order
        ("vcl fuck bitch scam", ctx(GeneralInquiry, 0.95)),
        // 21. overlapping forbidden words ("scam" and "bit.ly/scam")
        ("xem tại bit.ly/scam", ctx(ProductInquiry, 0.95)),
        // 22. forbidden + unsubscribe push -> both reject reasons
        ("đm mua ngay đi", ctx(Unsubscribe, 0.95)),
        // 23. forbidden word typed without some accents (folded match)
        ("chó chêt", ctx(GeneralInquiry, 0.95)),
        // 24. price reply with lead value -> price commitment
        (
            "Giá 1 triệu ạ",
            PolicyContext {
                lead_value_vnd: 5,
                ..ctx(AskingPrice, 0.95)
            },
        ),
        // 25. price review disabled, catalog known -> approve
        (
            "Giá 1 triệu ạ",
            PolicyContext {
                known_products: 2,
                review_price_quotes: false,
                ..ctx(AskingPrice, 0.95)
            },
        ),
        // 26. "k" inside an ordinary word counts as a price mention in v3
        (
            "Dạ ok anh",
            PolicyContext {
                review_price_quotes: false,
                ..ctx(AskingPrice, 0.95)
            },
        ),
        // 27. NaN confidence: v3 `NaN < min` is false -> no low-confidence reason
        ("Dạ shop chào anh ạ", ctx(GeneralInquiry, f64::NAN)),
        // 28. confidence exactly at the minimum -> no low-confidence reason
        ("Dạ shop chào anh ạ", ctx(GeneralInquiry, 0.75)),
        // 29. several review reasons at once (low confidence, high value, price, too short)
        (
            "đ",
            PolicyContext {
                deal_value_vnd: Some(70_000_000),
                ..ctx(AskingPrice, 0.1)
            },
        ),
        // 30. negative money values
        (
            "Dạ em gửi hợp đồng",
            PolicyContext {
                deal_threshold_vnd: Some(-5),
                lead_value_vnd: -10,
                ..ctx(ProductInquiry, 0.9)
            },
        ),
        // 31. long reply (~120 KB) with a forbidden word at the end
        (
            Box::leak(format!("{} vcl", "nội dung dài ".repeat(9_000)).into_boxed_str()),
            ctx(GeneralInquiry, 0.95),
        ),
    ]
}

#[test]
fn policy_curated_cases_match_v3() {
    let plugin = bundled();
    let cases = curated_policy_cases();
    assert!(cases.len() >= 20);
    for (reply, c) in &cases {
        assert_policy_parity(&plugin, reply, c);
    }
    println!("policy curated parity: {} cases", cases.len());
}

#[test]
fn policy_pseudo_random_matches_v3() {
    let plugin = bundled();
    let mut rng = Lcg(0x0134_cafe);
    let intents = [
        IntentCode::AskingPrice,
        IntentCode::ProductInquiry,
        IntentCode::ScheduleMeeting,
        IntentCode::Complaint,
        IntentCode::Unsubscribe,
        IntentCode::GeneralInquiry,
    ];
    let money = [
        0_i64,
        1,
        49_999_999,
        50_000_000,
        50_000_001,
        120_000_000,
        -1,
    ];
    let confs = [0.0, 0.5, 0.74, 0.75, 0.76, 0.85, 0.95, 1.0];
    for _ in 0..4_000 {
        let reply = random_text(&mut rng, 10);
        let c = PolicyContext {
            intent: *rng.pick(&intents),
            confidence: *rng.pick(&confs),
            min_confidence: *rng.pick(&confs),
            review_complaints: rng.chance(50),
            review_price_quotes: rng.chance(50),
            deal_threshold_vnd: rng.chance(70).then(|| *rng.pick(&money)),
            deal_value_vnd: rng.chance(50).then(|| *rng.pick(&money)),
            lead_value_vnd: *rng.pick(&money),
            known_products: (rng.next() % 3) as usize,
        };
        assert_policy_parity(&plugin, &reply, &c);
    }
    println!("policy pseudo-random parity: 4000 cases");
}

#[test]
fn hot_recompiled_forbidden_words_match_v3() {
    let words = ["Hàng nhái", "fake", "ĐỐI THỦ", "giá sốc"];
    let plugin =
        AiRulesPlugin::with_forbidden_words(&words, &std::env::temp_dir()).expect("hot compile");
    assert!(
        plugin.timing().aot_ns < 1_000_000,
        "AOT {} ns",
        plugin.timing().aot_ns
    );
    let c = ctx(IntentCode::ProductInquiry, 0.95);
    for reply in [
        "Bên em không bán hàng nhái ạ",
        "hang nhai",
        "This is not FAKE",
        "Đối thủ bán đắt hơn",
        "Giá sốc hôm nay",
        "gia soc",
        "đm hàng tốt", // default words are not active any more
        "Dạ sản phẩm chính hãng ạ",
    ] {
        assert_policy_parity(&plugin, reply, &c);
    }
    // Swapping back to the defaults is another hot compile.
    let defaults =
        AiRulesPlugin::with_forbidden_words(DEFAULT_FORBIDDEN_WORDS, &std::env::temp_dir())
            .expect("hot compile defaults");
    assert_policy_parity(&defaults, "đm hàng tốt", &c);
}
