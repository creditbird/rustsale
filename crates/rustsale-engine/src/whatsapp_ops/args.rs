//! Argument parsing and validation for the 5 WhatsApp engine ops.
//!
//! Malformed payloads, unknown fields, missing required fields, and out-of-range
//! values fail at the protocol boundary with `-100` ([`ERR_INVALID_REQUEST`]).

use crate::dispatch::OpError;
use crate::proto::ERR_INVALID_REQUEST;
use rustsale_core::conversation::whatsapp::login::WhatsAppLoginManager;
use serde::Deserialize;

/// Maximum bytes a QR code can hold (version 40, error correction level M, byte mode),
/// matching `native/src/qr.rs`.
pub(crate) const MAX_QR_BYTES: usize = 2_331;
/// Maximum byte length for a WhatsApp QR login `attempt_id`.
const MAX_ATTEMPT_ID_BYTES: usize = 128;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StartCampaignArgs {
    #[serde(alias = "campaignId")]
    campaign_id: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AttemptIdArgs {
    #[serde(alias = "attemptId")]
    attempt_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct QrImageArgs {
    #[serde(alias = "qrRaw", alias = "qr_code", alias = "qrCode")]
    qr_raw: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DisconnectAccountArgs {
    #[serde(alias = "channelAccountId")]
    channel_account_id: i64,
}

fn invalid_args(message: impl Into<String>) -> OpError {
    OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: message.into(),
    }
}

fn decode<'a, T: Deserialize<'a>>(raw: &'a str, op: &str) -> Result<T, OpError> {
    serde_json::from_str(raw).map_err(|_| invalid_args(format!("invalid arguments for {op}")))
}

/// Validates `{ campaign_id }` (alias `campaignId`) as a positive integer (`> 0`).
pub(crate) fn parse_start_campaign(raw: &str) -> Result<i64, OpError> {
    let args: StartCampaignArgs = decode(raw, "campaigns.startWhatsappCampaign")?;
    if args.campaign_id <= 0 {
        return Err(invalid_args(
            "campaigns.startWhatsappCampaign: campaign_id must be a positive integer",
        ));
    }
    Ok(args.campaign_id)
}

/// Validates `{ attempt_id }` (alias `attemptId`) as a safe, non-empty path component.
pub(crate) fn parse_attempt_id(raw: &str, op: &str) -> Result<String, OpError> {
    let args: AttemptIdArgs = decode(raw, op)?;
    let trimmed = args.attempt_id.trim();
    if trimmed.is_empty() {
        return Err(invalid_args(format!("{op}: attempt_id must not be empty")));
    }
    if trimmed.len() > MAX_ATTEMPT_ID_BYTES {
        return Err(invalid_args(format!(
            "{op}: attempt_id must not exceed {MAX_ATTEMPT_ID_BYTES} bytes"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(invalid_args(format!(
            "{op}: attempt_id must not contain control characters"
        )));
    }
    WhatsAppLoginManager::validate_path_component(trimmed)
        .map_err(|_| invalid_args(format!("{op}: invalid attempt_id path component")))?;
    Ok(trimmed.to_string())
}

/// Validates `{ qr_raw }` (aliases `qrRaw`, `qr_code`, `qrCode`) matching `native/src/qr.rs`.
pub(crate) fn parse_qr_raw(raw: &str) -> Result<String, OpError> {
    let args: QrImageArgs = decode(raw, "conversationNetwork.whatsappQrImage")?;
    if args.qr_raw.trim().is_empty() {
        return Err(invalid_args("the QR content is empty"));
    }
    if args.qr_raw.len() > MAX_QR_BYTES {
        return Err(invalid_args(format!(
            "the QR content is too long: {} bytes, at most {MAX_QR_BYTES}",
            args.qr_raw.len()
        )));
    }
    Ok(args.qr_raw)
}

/// Validates `{ channel_account_id }` (alias `channelAccountId`) as a positive integer (`> 0`).
pub(crate) fn parse_disconnect_account(raw: &str) -> Result<i64, OpError> {
    let args: DisconnectAccountArgs = decode(raw, "conversationNetwork.disconnectWhatsappAccount")?;
    if args.channel_account_id <= 0 {
        return Err(invalid_args(
            "conversationNetwork.disconnectWhatsappAccount: channel_account_id must be a positive integer",
        ));
    }
    Ok(args.channel_account_id)
}
