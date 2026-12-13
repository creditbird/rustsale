//! `templates.testSmtpConnection` and `campaigns.sendEmailOutreach` (RS-V4 #182 ENG-MAIL).
//!
//! Security invariants:
//! - SMTP passwords (raw, base64, and AUTH PLAIN base64 blobs) are redacted from every error
//!   message, database history row, activity row, and `email-outreach-log` event.
//! - `SmtpCredentials` redacts passwords in `Debug`.
//! - Ports are strictly validated in `1..=65535`; all network operations enforce explicit timeouts.

use super::{open_engine_db, parse_args, to_single_line_json};
use crate::dispatch::{EventSink, Group, Lane, OpCtx, OpError, OpResult, RegisterError, Registry};
use crate::proto::ERR_INVALID_REQUEST;
use base64::Engine as _;
use lettre::message::header::ContentType;
use lettre::transport::smtp::authentication::Credentials;
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
use rustsale_core::models::{
    EmailOutreachCompletePayload, EmailOutreachHistory, EmailOutreachLogPayload,
    EmailOutreachProgressPayload, SmtpServer,
};
use serde::Deserialize;
use std::fmt;
use std::sync::OnceLock;
use std::time::Duration;

pub(crate) const OP_TEST_SMTP_CONNECTION: &str = "templates.testSmtpConnection";
pub(crate) const OP_SEND_EMAIL_OUTREACH: &str = "campaigns.sendEmailOutreach";

/// Kebab-case outreach events matching v3 `EmailOutreachScreen.tsx` & `EventApp.tsx`.
pub(crate) const EVENT_EMAIL_OUTREACH_PROGRESS: &str = "email-outreach-progress";
pub(crate) const EVENT_EMAIL_OUTREACH_LOG: &str = "email-outreach-log";
pub(crate) const EVENT_EMAIL_OUTREACH_COMPLETE: &str = "email-outreach-complete";

/// Per-message SMTP network timeout so a hung peer cannot wedge a Slow-lane worker forever.
const SMTP_SEND_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Deserialize)]
struct TestSmtpConnectionArgs {
    host: String,
    port: i64,
}

#[derive(Debug, Deserialize)]
struct SendEmailOutreachArgs {
    #[serde(alias = "smtpId")]
    smtp_id: i64,
    #[serde(alias = "templateId")]
    template_id: i64,
    #[serde(alias = "leadIds")]
    lead_ids: Vec<i64>,
}

/// Redacted wrapper around SMTP credentials so `Debug` never emits a password.
pub(crate) struct RedactedSmtpAuth {
    pub(crate) username: String,
    pub(crate) password: String,
}

impl fmt::Debug for RedactedSmtpAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RedactedSmtpAuth")
            .field("username", &self.username)
            .field("password", &"<redacted>")
            .finish()
    }
}

/// Strips raw and base64-encoded SMTP password variants from any diagnostic or peer reply text.
pub(crate) struct PasswordRedactor {
    needles: Vec<String>,
}

impl PasswordRedactor {
    pub(crate) fn new(username: &str, password: &str) -> Self {
        let mut needles = Vec::new();
        if !password.is_empty() {
            needles.push(password.to_string());
            let engine = base64::engine::general_purpose::STANDARD;
            let pw_b64 = engine.encode(password.as_bytes());
            if pw_b64.len() >= 4 {
                needles.push(pw_b64);
            }
            let auth_plain = format!("\0{username}\0{password}");
            needles.push(engine.encode(auth_plain.as_bytes()));
            if !username.is_empty() {
                let auth_plain_cid = format!("{username}\0{username}\0{password}");
                needles.push(engine.encode(auth_plain_cid.as_bytes()));
            }
        }
        // Replace longest needles first so encoded blobs are not partially matched before full match.
        needles.sort_by_key(|a| std::cmp::Reverse(a.len()));
        needles.dedup();
        Self { needles }
    }

    pub(crate) fn redact(&self, text: &str) -> String {
        let mut out = text.to_string();
        for needle in &self.needles {
            if !needle.is_empty() && out.contains(needle.as_str()) {
                out = out.replace(needle.as_str(), "<redacted>");
            }
        }
        out
    }
}

fn smtp_runtime() -> Result<&'static tokio::runtime::Runtime, OpError> {
    static RT: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();
    let res = RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("engine-smtp")
            .enable_all()
            .build()
            .map_err(|e| format!("failed to initialize SMTP runtime: {e}"))
    });
    res.as_ref().map_err(|e| OpError::Domain(e.clone()))
}

pub(crate) fn register(registry: &mut Registry) -> Result<(), RegisterError> {
    registry.register(
        OP_TEST_SMTP_CONNECTION,
        Group::Read,
        Lane::Slow,
        handle_test_smtp_connection,
    )?;
    registry.register(
        OP_SEND_EMAIL_OUTREACH,
        Group::Effect,
        Lane::Slow,
        handle_send_email_outreach,
    )?;
    Ok(())
}

fn parse_port(port: i64) -> Result<u16, OpError> {
    if !(1..=65_535).contains(&port) {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: String::from("port must be an integer between 1 and 65535"),
        });
    }
    u16::try_from(port).map_err(|_| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: String::from("port must be an integer between 1 and 65535"),
    })
}

fn parse_pos_i32(value: i64, field: &str) -> Result<i32, OpError> {
    if value <= 0 {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: format!("{field} must be a positive integer"),
        });
    }
    i32::try_from(value).map_err(|_| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: format!("{field} out of i32 range"),
    })
}

fn emit_json<T: serde::Serialize>(events: &EventSink, name: &str, payload: &T) {
    if let Ok(json) = serde_json::to_string(payload) {
        let _ = events.emit(name, &json);
    }
}

fn handle_test_smtp_connection(_ctx: &OpCtx, args_raw: &str) -> OpResult {
    let args: TestSmtpConnectionArgs = parse_args(args_raw)?;
    let host = args.host.trim();
    if host.is_empty() || host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: String::from("host must be a non-empty hostname without whitespace"),
        });
    }
    let port = parse_port(args.port)?;
    let rt = smtp_runtime()?;
    let msg = rt
        .block_on(rustsale_core::commands::test_smtp_connection(
            host.to_string(),
            i32::from(port),
        ))
        .map_err(OpError::Domain)?;
    to_single_line_json(&msg)
}

fn build_smtp_transport(
    smtp_server: &SmtpServer,
    auth: &RedactedSmtpAuth,
    port: u16,
    redactor: &PasswordRedactor,
) -> Result<AsyncSmtpTransport<Tokio1Executor>, String> {
    let security_upper = smtp_server.security.to_ascii_uppercase();
    let has_creds = !auth.username.is_empty() || !auth.password.is_empty();
    let creds = Credentials::new(auth.username.clone(), auth.password.clone());

    if security_upper == "NONE" {
        let mut builder =
            AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&smtp_server.host)
                .port(port)
                .timeout(Some(SMTP_SEND_TIMEOUT));
        if has_creds {
            builder = builder.credentials(creds);
        }
        Ok(builder.build())
    } else if matches!(
        security_upper.as_str(),
        "SSL_TLS" | "SSL/TLS" | "TLS" | "SSL"
    ) {
        AsyncSmtpTransport::<Tokio1Executor>::relay(&smtp_server.host)
            .map_err(|e| redactor.redact(&format!("SMTP TLS relay error: {e}")))
            .map(|b| {
                let mut b = b.port(port).timeout(Some(SMTP_SEND_TIMEOUT));
                if has_creds {
                    b = b.credentials(creds);
                }
                b.build()
            })
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&smtp_server.host)
            .map_err(|e| redactor.redact(&format!("SMTP STARTTLS relay error: {e}")))
            .map(|b| {
                let mut b = b.port(port).timeout(Some(SMTP_SEND_TIMEOUT));
                if has_creds {
                    b = b.credentials(creds);
                }
                b.build()
            })
    }
}

fn handle_send_email_outreach(ctx: &OpCtx, args_raw: &str) -> OpResult {
    let args: SendEmailOutreachArgs = parse_args(args_raw)?;
    let smtp_id = parse_pos_i32(args.smtp_id, "smtp_id")?;
    let template_id = parse_pos_i32(args.template_id, "template_id")?;
    let mut lead_ids = Vec::with_capacity(args.lead_ids.len());
    for raw_id in args.lead_ids {
        lead_ids.push(parse_pos_i32(raw_id, "lead_ids[]")?);
    }

    let conn = open_engine_db(&ctx.data_dir)?;
    let smtp_server = rustsale_core::db::get_smtp_server_by_id(&conn, smtp_id)
        .map_err(|e| OpError::Domain(format!("Database error: {e}")))?
        .ok_or_else(|| OpError::Domain(format!("SMTP server with ID {smtp_id} not found")))?;
    let template = rustsale_core::db::get_email_template_by_id(&conn, template_id)
        .map_err(|e| OpError::Domain(format!("Database error: {e}")))?
        .ok_or_else(|| {
            OpError::Domain(format!("Email template with ID {template_id} not found"))
        })?;

    let port = parse_port(i64::from(smtp_server.port)).map_err(|_| {
        OpError::Domain(format!(
            "Invalid SMTP port {} for server ID {smtp_id}",
            smtp_server.port
        ))
    })?;
    let auth = RedactedSmtpAuth {
        username: smtp_server.username.clone(),
        password: smtp_server.password.clone(),
    };
    let redactor = PasswordRedactor::new(&auth.username, &auth.password);

    emit_json(
        &ctx.events,
        EVENT_EMAIL_OUTREACH_PROGRESS,
        &EmailOutreachProgressPayload {
            progress: 0.0,
            status: String::from("running"),
            message: String::from("Starting email outreach..."),
        },
    );

    if lead_ids.is_empty() {
        emit_json(
            &ctx.events,
            EVENT_EMAIL_OUTREACH_PROGRESS,
            &EmailOutreachProgressPayload {
                progress: 100.0,
                status: String::from("completed"),
                message: String::from("No leads selected."),
            },
        );
        emit_json(
            &ctx.events,
            EVENT_EMAIL_OUTREACH_COMPLETE,
            &EmailOutreachCompletePayload {
                total_sent: 0,
                message: String::from("No leads selected; no emails were sent."),
            },
        );
        return Ok(String::from("null"));
    }

    let rt = smtp_runtime()?;
    let events = ctx.events.clone();
    let total_leads = lead_ids.len();

    // Run transport construction, batch sends, pool shutdown, and transport drop strictly inside the
    // Tokio runtime context (`lettre::AsyncSmtpTransport<Tokio1Executor>` spawns background pool
    // tasks in both `Pool::new` and `Pool::drop` and panics with `TryCurrentError` on sync threads).
    // Reuse a single transport instance across the entire `lead_ids` batch.
    let total_sent = rt.block_on(async move {
        let mut total_sent: i32 = 0;
        let mut transport_slot: Option<Result<AsyncSmtpTransport<Tokio1Executor>, String>> = None;

        for (idx, &lead_id) in lead_ids.iter().enumerate() {
            let lead = match rustsale_core::commands::get_lead_details_internal(&conn, lead_id) {
                Ok(l) => l,
                Err(e) => {
                    emit_json(
                        &events,
                        EVENT_EMAIL_OUTREACH_LOG,
                        &EmailOutreachLogPayload {
                            message: format!("Lead ID {lead_id} not found: {e}"),
                        },
                    );
                    continue;
                }
            };

            let trimmed_email = lead.email.trim();
            if trimmed_email.is_empty() || !trimmed_email.contains('@') {
                let log_msg = format!(
                    "Skipping lead '{}' (ID {}): No valid email address",
                    lead.name, lead_id
                );
                let history = EmailOutreachHistory {
                    id: None,
                    lead_id,
                    template_id,
                    smtp_id,
                    status: String::from("SKIPPED"),
                    error_message: Some(String::from("No valid email address")),
                    sent_at: chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string(),
                };
                let _ = rustsale_core::db::log_email_outreach_attempt(&conn, &history);
                emit_json(
                    &events,
                    EVENT_EMAIL_OUTREACH_LOG,
                    &EmailOutreachLogPayload { message: log_msg },
                );
                let progress_val = ((idx + 1) as f64 / total_leads as f64) * 100.0;
                emit_json(
                    &events,
                    EVENT_EMAIL_OUTREACH_PROGRESS,
                    &EmailOutreachProgressPayload {
                        progress: progress_val,
                        status: String::from("running"),
                        message: format!("Processed {}/{total_leads} leads", idx + 1),
                    },
                );
                continue;
            }

            let interpolated_subject =
                rustsale_core::commands::replace_email_template_variables(&template.subject, &lead);
            let interpolated_body =
                rustsale_core::commands::replace_email_template_variables(&template.content, &lead);

            let from_str = if smtp_server.from_name.trim().is_empty() {
                smtp_server.from_email.clone()
            } else {
                format!("{} <{}>", smtp_server.from_name, smtp_server.from_email)
            };
            let to_str = if lead.name.trim().is_empty() {
                trimmed_email.to_string()
            } else {
                format!("{} <{}>", lead.name, trimmed_email)
            };

            let from_header = match from_str.parse() {
                Ok(h) => h,
                Err(e) => {
                    emit_json(
                        &events,
                        EVENT_EMAIL_OUTREACH_LOG,
                        &EmailOutreachLogPayload {
                            message: format!("Invalid from header: {e}"),
                        },
                    );
                    continue;
                }
            };

            let to_header = match to_str.parse() {
                Ok(h) => h,
                Err(_) => match trimmed_email.parse() {
                    Ok(h) => h,
                    Err(e) => {
                        emit_json(
                            &events,
                            EVENT_EMAIL_OUTREACH_LOG,
                            &EmailOutreachLogPayload {
                                message: format!(
                                    "Invalid recipient email address for {}: {e}",
                                    lead.name
                                ),
                            },
                        );
                        continue;
                    }
                },
            };

            let email_builder = Message::builder()
                .from(from_header)
                .to(to_header)
                .subject(interpolated_subject)
                .header(ContentType::TEXT_HTML)
                .body(interpolated_body);

            let send_result = match email_builder {
                Ok(email_msg) => {
                    let transport_res = transport_slot.get_or_insert_with(|| {
                        build_smtp_transport(&smtp_server, &auth, port, &redactor)
                    });
                    match transport_res {
                        Ok(transport) => transport
                            .send(email_msg)
                            .await
                            .map(|_| ())
                            .map_err(|e| redactor.redact(&e.to_string())),
                        Err(e) => Err(redactor.redact(e)),
                    }
                }
                Err(e) => Err(redactor.redact(&format!("Failed to build email message: {e}"))),
            };

            let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();

            match send_result {
                Ok(()) => {
                    total_sent += 1;
                    let history = EmailOutreachHistory {
                        id: None,
                        lead_id,
                        template_id,
                        smtp_id,
                        status: String::from("SUCCESS"),
                        error_message: None,
                        sent_at: now.clone(),
                    };
                    let _ = rustsale_core::db::log_email_outreach_attempt(&conn, &history);
                    let _ = conn.execute(
                        "INSERT INTO activities (lead_id, activity_type, content, created_at, performed_by) VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![
                            lead_id,
                            "Email Outreach",
                            format!("Sent email template '{}' to {}", template.name, lead.email),
                            &now,
                            "System"
                        ],
                    );
                    let _ = conn.execute(
                        "UPDATE leads SET last_activity = ?1 WHERE id = ?2",
                        rusqlite::params![&now, lead_id],
                    );
                    emit_json(
                        &events,
                        EVENT_EMAIL_OUTREACH_LOG,
                        &EmailOutreachLogPayload {
                            message: format!(
                                "Successfully sent email to {} ({})",
                                lead.name, lead.email
                            ),
                        },
                    );
                }
                Err(raw_err_msg) => {
                    let err_msg = redactor.redact(&raw_err_msg);
                    let history = EmailOutreachHistory {
                        id: None,
                        lead_id,
                        template_id,
                        smtp_id,
                        status: String::from("FAILED"),
                        error_message: Some(err_msg.clone()),
                        sent_at: now.clone(),
                    };
                    let _ = rustsale_core::db::log_email_outreach_attempt(&conn, &history);
                    let _ = conn.execute(
                        "INSERT INTO activities (lead_id, activity_type, content, created_at, performed_by) VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![
                            lead_id,
                            "Email Outreach",
                            format!("Failed to send email to {}: {}", lead.email, err_msg),
                            &now,
                            "System"
                        ],
                    );
                    emit_json(
                        &events,
                        EVENT_EMAIL_OUTREACH_LOG,
                        &EmailOutreachLogPayload {
                            message: format!(
                                "Failed sending email to {} ({}): {}",
                                lead.name, lead.email, err_msg
                            ),
                        },
                    );
                }
            }

            let progress_val = ((idx + 1) as f64 / total_leads as f64) * 100.0;
            emit_json(
                &events,
                EVENT_EMAIL_OUTREACH_PROGRESS,
                &EmailOutreachProgressPayload {
                    progress: progress_val,
                    status: String::from("running"),
                    message: format!("Processed {}/{total_leads} leads", idx + 1),
                },
            );
        }

        if let Some(Ok(transport)) = transport_slot.take() {
            transport.shutdown().await;
            drop(transport);
        }

        total_sent
    });

    emit_json(
        &ctx.events,
        EVENT_EMAIL_OUTREACH_COMPLETE,
        &EmailOutreachCompletePayload {
            total_sent,
            message: format!("Email outreach completed. {total_sent} emails sent."),
        },
    );

    Ok(String::from("null"))
}
