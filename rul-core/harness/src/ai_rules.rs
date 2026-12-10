//! Typed host API over the `ai_rules.rls` plugin exports.
//!
//! [`AiRulesPlugin`] owns one loaded plugin image. Replacing the forbidden-word list
//! ([`AiRulesPlugin::with_forbidden_words`]) re-renders the data segments and hot-compiles a new
//! image (well under 1 ms AOT); the old image keeps serving until the caller swaps the value.

use crate::normalize::{intent_input, policy_input};
use crate::plugin::{
    compile_ai_rule_plugin, CompileTiming, ImageBacking, LoadedPlugin, PluginError,
};
pub use crate::plugin::{SYM_CLASSIFY, SYM_POLICY};
use crate::tables::{render_ai_rules, DEFAULT_FORBIDDEN_WORDS, INTENT_KEYWORDS};
use crate::AI_RULES_RLS;

/// Maximum bytes per text buffer (`region_decl` hi of slots 0..2).
pub const MAX_TEXT_BYTES: usize = 262_144;
/// Number of `i64` fields in the policy context record (slot 3).
pub const POLICY_CTX_LEN: usize = 8;

/// Intent codes shared by the plugin and the host (v3 `CustomerIntent` order).
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum IntentCode {
    /// `asking_price`
    AskingPrice = 0,
    /// `product_inquiry`
    ProductInquiry = 1,
    /// `schedule_meeting`
    ScheduleMeeting = 2,
    /// `complaint`
    Complaint = 3,
    /// `unsubscribe`
    Unsubscribe = 4,
    /// `general_inquiry`
    GeneralInquiry = 5,
}

impl IntentCode {
    /// Decodes a plugin intent byte.
    #[must_use]
    pub fn from_u8(v: u8) -> Option<Self> {
        Some(match v {
            0 => Self::AskingPrice,
            1 => Self::ProductInquiry,
            2 => Self::ScheduleMeeting,
            3 => Self::Complaint,
            4 => Self::Unsubscribe,
            5 => Self::GeneralInquiry,
            _ => return None,
        })
    }

    /// v3 `CustomerIntent::as_str` name.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AskingPrice => "asking_price",
            Self::ProductInquiry => "product_inquiry",
            Self::ScheduleMeeting => "schedule_meeting",
            Self::Complaint => "complaint",
            Self::Unsubscribe => "unsubscribe",
            Self::GeneralInquiry => "general_inquiry",
        }
    }
}

/// Result of `rul_ai_classify_intent`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IntentVerdict {
    /// Classified intent.
    pub intent: IntentCode,
    /// v3 confidence × 100 (50 empty, 60 unclassified, else the keyword's weight).
    pub confidence_pct: u8,
    /// 1-based index into [`INTENT_KEYWORDS`]; 0 when no keyword matched.
    pub matched_entry: u16,
}

impl IntentVerdict {
    /// Confidence as the v3 `f64` (e.g. 0.95).
    #[must_use]
    pub fn confidence(&self) -> f64 {
        f64::from(self.confidence_pct) / 100.0
    }

    /// The v3 `matched_keywords[0]` (accented spelling), if any.
    #[must_use]
    pub fn matched_keyword(&self) -> Option<&'static str> {
        let idx = usize::from(self.matched_entry).checked_sub(1)?;
        INTENT_KEYWORDS.get(idx).map(|k| k.accented)
    }

    fn decode(bits: u64) -> Result<Self, PluginError> {
        let intent =
            IntentCode::from_u8((bits & 0xff) as u8).ok_or(PluginError::BadResult(bits))?;
        let confidence_pct = ((bits >> 8) & 0xff) as u8;
        let matched_entry = ((bits >> 16) & 0xffff) as u16;
        if bits >> 32 != 0
            || confidence_pct > 100
            || usize::from(matched_entry) > INTENT_KEYWORDS.len()
        {
            return Err(PluginError::BadResult(bits));
        }
        Ok(Self {
            intent,
            confidence_pct,
            matched_entry,
        })
    }
}

/// Inputs of the reply policy gate besides the reply text (v3 `PolicyConfig` +
/// `LeadEvidenceContext` fields the gate reads). Money is integer VND.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PolicyContext {
    /// Intent of the customer message being answered.
    pub intent: IntentCode,
    /// AI confidence of the proposed reply.
    pub confidence: f64,
    /// `PolicyConfig::min_confidence_threshold`.
    pub min_confidence: f64,
    /// `PolicyConfig::require_review_for_complaints`.
    pub review_complaints: bool,
    /// `PolicyConfig::require_review_for_price_quotes`.
    pub review_price_quotes: bool,
    /// `PolicyConfig::require_review_for_deals_above`.
    pub deal_threshold_vnd: Option<i64>,
    /// `LeadEvidenceContext::deal_value`.
    pub deal_value_vnd: Option<i64>,
    /// `LeadEvidenceContext::lead_value`.
    pub lead_value_vnd: i64,
    /// `LeadEvidenceContext::known_products.len()`.
    pub known_products: usize,
}

impl PolicyContext {
    /// v3 `PolicyConfig::default()` values for a given intent / confidence.
    #[must_use]
    pub fn v3_default(intent: IntentCode, confidence: f64) -> Self {
        Self {
            intent,
            confidence,
            min_confidence: 0.75,
            review_complaints: true,
            review_price_quotes: true,
            deal_threshold_vnd: Some(50_000_000),
            deal_value_vnd: None,
            lead_value_vnd: 0,
            known_products: 0,
        }
    }

    fn record(&self, trimmed_len: usize) -> [i64; POLICY_CTX_LEN] {
        let mut flags = 0_i64;
        if self.review_complaints {
            flags |= 1;
        }
        if self.review_price_quotes {
            flags |= 2;
        }
        if self.deal_threshold_vnd.is_some() {
            flags |= 4;
        }
        if self.deal_value_vnd.is_some() {
            flags |= 8;
        }
        [
            i64::from(self.intent as u8),
            flags,
            self.deal_threshold_vnd.unwrap_or(0),
            self.deal_value_vnd.unwrap_or(0),
            self.lead_value_vnd,
            i64::try_from(self.known_products).unwrap_or(i64::MAX),
            i64::try_from(trimmed_len).unwrap_or(i64::MAX),
            0,
        ]
    }
}

/// Policy decision (v3 `PolicyDecision` without the reason strings).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// `approve_auto`
    ApproveAuto,
    /// `require_review`
    RequireReview,
    /// `reject`
    Reject,
}

/// One policy reason, in v3 push order (bit `1 << index`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    /// A forbidden word matched (one per hit, see [`PolicyVerdict::forbidden_hits`]).
    ForbiddenWord,
    /// Unsubscribe intent and the reply pushes sales.
    UnsubscribeSalesPush,
    /// Unsubscribe intent and the reply does not confirm the opt-out.
    UnsubscribeNeedsConfirmation,
    /// Confidence below the configured minimum.
    LowConfidence,
    /// Complaint intent with complaint review enabled.
    Complaint,
    /// Deal / lead value at or above the threshold.
    HighValueDeal,
    /// Price reply without catalog prices or lead value in the CRM.
    PriceWithoutCatalog,
    /// Price reply with price-quote review enabled.
    PriceCommitment,
    /// Trimmed reply shorter than 5 bytes.
    ReplyTooShort,
}

const REASONS: [Reason; 9] = [
    Reason::ForbiddenWord,
    Reason::UnsubscribeSalesPush,
    Reason::UnsubscribeNeedsConfirmation,
    Reason::LowConfidence,
    Reason::Complaint,
    Reason::HighValueDeal,
    Reason::PriceWithoutCatalog,
    Reason::PriceCommitment,
    Reason::ReplyTooShort,
];

/// Result of `rul_ai_policy_decide`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PolicyVerdict {
    /// Decision.
    pub decision: Decision,
    /// Reason bit set (see [`Reason`]).
    pub reason_bits: u32,
    /// Bit `i` set when forbidden word `i` of the active list matched.
    pub forbidden_mask: u32,
}

impl PolicyVerdict {
    fn decode(bits: u64) -> Result<Self, PluginError> {
        let decision = match bits & 0xff {
            0 => Decision::ApproveAuto,
            1 => Decision::RequireReview,
            2 => Decision::Reject,
            _ => return Err(PluginError::BadResult(bits)),
        };
        let reason_bits = ((bits >> 8) & 0x00ff_ffff) as u32;
        let forbidden_mask = (bits >> 32) as u32;
        let consistent = match decision {
            Decision::ApproveAuto => reason_bits == 0,
            Decision::RequireReview => reason_bits != 0 && reason_bits & 0b11 == 0,
            Decision::Reject => reason_bits & 0b11 != 0 && reason_bits & !0b11 == 0,
        };
        if !consistent || reason_bits >> REASONS.len() != 0 || forbidden_mask >> 31 != 0 {
            return Err(PluginError::BadResult(bits));
        }
        if (forbidden_mask != 0) != (reason_bits & 1 != 0) {
            return Err(PluginError::BadResult(bits));
        }
        Ok(Self {
            decision,
            reason_bits,
            forbidden_mask,
        })
    }

    /// Reasons in v3 order (a forbidden word reason appears once per hit word).
    #[must_use]
    pub fn reasons(&self) -> Vec<Reason> {
        let mut out = Vec::new();
        for (i, reason) in REASONS.iter().enumerate() {
            if self.reason_bits & (1 << i) == 0 {
                continue;
            }
            if *reason == Reason::ForbiddenWord {
                out.extend(std::iter::repeat_n(
                    Reason::ForbiddenWord,
                    self.forbidden_mask.count_ones() as usize,
                ));
            } else {
                out.push(*reason);
            }
        }
        out
    }

    /// Indices (into the active forbidden-word list) of the words that matched, ascending.
    #[must_use]
    pub fn forbidden_hits(&self) -> Vec<usize> {
        (0..31)
            .filter(|i| self.forbidden_mask & (1 << i) != 0)
            .collect()
    }
}

/// A loaded AI rule plugin with its active forbidden-word list.
#[derive(Debug)]
pub struct AiRulesPlugin {
    plugin: LoadedPlugin,
    forbidden_words: Vec<String>,
    timing: CompileTiming,
}

impl AiRulesPlugin {
    /// Compiles and loads AI rule `.rls` source. It must be `cap NONE` and declare the two AI
    /// rule exports with their exact C signatures ([`compile_ai_rule_plugin`]).
    ///
    /// # Errors
    /// Any [`PluginError`] from compilation or loading.
    pub fn compile_and_load(
        source: &str,
        forbidden_words: Vec<String>,
    ) -> Result<Self, PluginError> {
        let compiled = compile_ai_rule_plugin(source)?;
        let plugin = compiled.load()?;
        Ok(Self {
            plugin,
            forbidden_words,
            timing: compiled.timing(),
        })
    }

    /// The bundled `ai_rules.rls` with the v3 default forbidden words.
    ///
    /// # Errors
    /// Any [`PluginError`] from compilation or loading.
    pub fn bundled() -> Result<Self, PluginError> {
        Self::compile_and_load(
            AI_RULES_RLS,
            DEFAULT_FORBIDDEN_WORDS
                .iter()
                .map(|w| (*w).to_owned())
                .collect(),
        )
    }

    /// Hot-compiles the bundled rules with a tenant-specific forbidden-word list (≤ 31 words,
    /// each 1..=255 bytes).
    ///
    /// # Errors
    /// [`PluginError::Table`] for an invalid list (a list that is valid in v3 but over a v4
    /// limit reports [`PluginError::exceeded_limit`]: answer with the v3 core), or compile /
    /// load errors.
    pub fn with_forbidden_words<S: AsRef<str>>(words: &[S]) -> Result<Self, PluginError> {
        let source = render_ai_rules(AI_RULES_RLS, words)?;
        Self::compile_and_load(
            &source,
            words.iter().map(|w| w.as_ref().to_owned()).collect(),
        )
    }

    /// Compile timing of the active image.
    #[must_use]
    pub fn timing(&self) -> CompileTiming {
        self.timing
    }

    /// How the active image is staged (memfd, or the private-directory fallback).
    #[must_use]
    pub fn backing(&self) -> ImageBacking {
        self.plugin.backing()
    }

    /// Active forbidden-word list (indices match [`PolicyVerdict::forbidden_hits`]).
    #[must_use]
    pub fn forbidden_words(&self) -> &[String] {
        &self.forbidden_words
    }

    /// v3 `IntentClassifier::classify_heuristics` (intent, confidence, matched keyword).
    ///
    /// # Errors
    /// [`PluginError::InputTooLarge`] (a v4 limit, see [`PluginError::exceeded_limit`]), a
    /// trap / ABI error, or an undecodable result.
    pub fn classify(&self, message: &str) -> Result<IntentVerdict, PluginError> {
        let text = intent_input(message);
        check_len(text.len())?;
        let bits = self.plugin.classify_intent(text.as_bytes())?.ok_bits()?;
        IntentVerdict::decode(bits)
    }

    /// v3 `PolicyGate::evaluate_proposed_reply` decision and reasons.
    ///
    /// # Errors
    /// [`PluginError::InputTooLarge`] (a v4 limit, see [`PluginError::exceeded_limit`]), a
    /// trap / ABI error, or an undecodable result.
    pub fn decide(&self, reply: &str, ctx: &PolicyContext) -> Result<PolicyVerdict, PluginError> {
        let text = policy_input(reply);
        check_len(text.lower.len())?;
        check_len(text.unaccented.len())?;
        let record = ctx.record(text.trimmed_len);
        let bits = self
            .plugin
            .policy_decide(
                text.lower.as_bytes(),
                text.unaccented.as_bytes(),
                &record,
                ctx.confidence,
                ctx.min_confidence,
            )?
            .ok_bits()?;
        PolicyVerdict::decode(bits)
    }

    /// Raw access for crate-internal tests (ABI argument validation).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn raw(&self) -> &LoadedPlugin {
        &self.plugin
    }
}

fn check_len(len: usize) -> Result<(), PluginError> {
    if len > MAX_TEXT_BYTES {
        return Err(PluginError::InputTooLarge {
            len,
            max: MAX_TEXT_BYTES,
        });
    }
    Ok(())
}
