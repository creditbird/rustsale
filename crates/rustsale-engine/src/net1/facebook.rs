//! Facebook Page discovery and verification (`facebook.discoverPages`, `facebook.saveAccount`).
//!
//! A faithful port of `app/stores/facebookNet.ts` (RS-V4 #186): the same Graph calls, the same checks and the
//! same error classes. The differences are the point of NET-1: the Page access tokens stay in RAM behind
//! `pageRef` handles ([`super::refs`]) and the long-lived token exchange reads the App Secret from the engine's
//! own secret store, so neither ever reaches the TSX side.

use super::guard::{redact, Guard, Limits, NetError, Reply};
use super::refs::{user_binding, PageEntry, PageRefTable, Token};
use rustsale_core::commands::{
    intersect_tasks_and_app_permissions, map_facebook_legacy_perms_to_scopes,
    map_facebook_tasks_to_scopes, parse_meta_app_permissions, parse_meta_token_exchange_response,
};
use serde::Serialize;
use serde_json::Value;
use url::Url;

/// Shown next to the discovered Pages whenever the token was used as given (same text as the TSX).
pub const TOKEN_EXPIRY_WARNING: &str = "Token chưa được đổi sang loại dài hạn. Nếu đây là token ngắn hạn, các trang này có thể hết hạn sau 1–2 giờ và cần kết nối lại.";

/// Pages of `/me/accounts` read at most.
const MAX_PAGES: usize = 5;

/// Scopes assumed when nothing else is known (same as the TSX default).
const DEFAULT_SCOPES: [&str; 4] = [
    "pages_show_list",
    "pages_messaging",
    "pages_manage_posts",
    "pages_read_engagement",
];

/// Meta error codes for throttling and transient faults: the token is fine, retry.
const META_RETRY_CODES: [i64; 6] = [1, 2, 4, 17, 32, 613];

/// The Facebook App ID and secret used for the long-lived token exchange.
#[derive(Clone, Default)]
pub struct Credentials {
    pub app_id: Option<String>,
    pub app_secret: Option<String>,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("app_id", &self.app_id)
            .field("app_secret", &self.app_secret.as_ref().map(|_| "[set]"))
            .finish()
    }
}

/// Where the credentials come from.
#[derive(Debug, Clone)]
pub enum CredentialSource {
    /// Fixed values (tests).
    Fixed(Credentials),
    /// The process secret store (`facebook_app_secret`), then the same environment variables as the core.
    Environment,
}

impl CredentialSource {
    fn resolve(&self, app_id_arg: Option<&str>) -> Credentials {
        match self {
            Self::Fixed(c) => c.clone(),
            Self::Environment => {
                let first_env = |keys: &[&str]| {
                    keys.iter()
                        .filter_map(|k| std::env::var(k).ok())
                        .map(|v| v.trim().to_string())
                        .find(|v| !v.is_empty())
                };
                let app_id = app_id_arg
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .or_else(|| {
                        first_env(&[
                            "APP_ID",
                            "VITE_FACEBOOK_APP_ID",
                            "FACEBOOK_APP_ID",
                            "META_APP_ID",
                        ])
                    });
                let from_store =
                    rustsale_core::secret_store::SecretName::new("facebook_app_secret")
                        .ok()
                        .and_then(|name| {
                            rustsale_core::secret_store::process_store()
                                .ok()
                                .and_then(|store| store.get(&name).ok().flatten())
                        })
                        .map(|v| v.expose().trim().to_string())
                        .filter(|v| !v.is_empty());
                let app_secret = from_store.or_else(|| {
                    first_env(&[
                        "APP_SECRET",
                        "VITE_FACEBOOK_APP_SECRET",
                        "FACEBOOK_APP_SECRET",
                        "META_APP_SECRET",
                    ])
                });
                Credentials { app_id, app_secret }
            }
        }
    }
}

/// One Page in the `discoverPages` reply. The access token is not part of it.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PageOut {
    pub id: String,
    pub name: String,
    pub category: Option<String>,
    pub avatar_url: Option<String>,
    pub permissions: Vec<String>,
    pub page_ref: String,
}

/// The `discoverPages` reply.
#[derive(Debug, Serialize, PartialEq)]
pub struct Discovered {
    pub pages: Vec<PageOut>,
    pub notice: Option<&'static str>,
}

/// What Meta confirmed about a Page token.
#[derive(Debug, PartialEq)]
pub struct Verified {
    pub id: String,
    pub name: String,
    pub scopes: Vec<String>,
}

/// The Facebook side of NET-1.
pub struct FacebookNet {
    guard: Guard,
    refs: PageRefTable,
    creds: CredentialSource,
}

impl FacebookNet {
    pub fn new(guard: Guard, refs: PageRefTable, creds: CredentialSource) -> Self {
        Self { guard, refs, creds }
    }

    pub fn refs(&self) -> &PageRefTable {
        &self.refs
    }

    /// The Pages a user token (or a Page token) grants. An empty list is an error too.
    ///
    /// # Errors
    /// [`NetError::Rejected`] for a wrong or empty token and for "no Pages"; [`NetError::Unavailable`] for
    /// throttling and network faults.
    pub async fn discover(
        &self,
        token: &str,
        app_id: Option<&str>,
    ) -> Result<Discovered, NetError> {
        let clean = token.trim();
        if clean.is_empty() {
            return Err(NetError::Rejected("Cần nhập access token.".to_string()));
        }
        let creds = self.creds.resolve(app_id);
        let app_secret = creds.app_secret.clone().unwrap_or_default();

        let mut working = clean.to_string();
        let mut exchanged = false;
        if let (Some(id), Some(secret)) = (creds.app_id.as_deref(), creds.app_secret.as_deref()) {
            if !id.is_empty() && !secret.is_empty() {
                // Same as native: a failed exchange keeps the token the person gave.
                if let Ok(long_lived) = self.exchange(clean, id, secret).await {
                    working = long_lived;
                    exchanged = true;
                }
            }
        }
        let secrets = [clean, working.as_str(), app_secret.as_str()];
        let notice = if exchanged {
            None
        } else {
            Some(TOKEN_EXPIRY_WARNING)
        };

        let held = self.app_permissions(&working, &secrets).await;
        let mut found: Vec<Found> = Vec::new();
        let mut url = Some(format!(
            "{}/me/accounts?fields=id,name,access_token,category,tasks,picture.type(large)&limit=100",
            self.guard.endpoints().graph_base()
        ));
        let mut round = 0;
        while let Some(current) = url.take() {
            if round >= MAX_PAGES {
                break;
            }
            round += 1;
            let body = self.graph_json(&current, &working, &secrets).await?;
            if let Some(items) = body.get("data").and_then(Value::as_array) {
                for item in items {
                    if let Some(page) = Found::from_item(item, &held) {
                        found.push(page);
                    }
                }
            }
            url = body
                .get("paging")
                .and_then(|p| p.get("next"))
                .and_then(Value::as_str)
                .and_then(|next| self.safe_next_url(next));
        }

        if found.is_empty() {
            // No Pages listed: the token may itself be a Page token, which `/me` describes.
            let me_url = format!(
                "{}/me?fields=id,name,category,picture.type(large)",
                self.guard.endpoints().graph_base()
            );
            match self.graph_json(&me_url, &working, &secrets).await {
                Ok(me) => {
                    if let Some(page) = Found::from_me(&me, &working, &held) {
                        found.push(page);
                    }
                }
                Err(e @ NetError::Unavailable(_)) => return Err(e),
                Err(NetError::Rejected(_)) => {}
            }
        }
        if found.is_empty() {
            return Err(NetError::Rejected(
                "Không tìm thấy Fanpage nào. Cần là quản trị viên của ít nhất một Fanpage và đã cấp quyền 'pages_show_list'.".to_string(),
            ));
        }

        let entries: Vec<PageEntry> = found.iter().map(Found::entry).collect();
        let handles = self
            .refs
            .insert_batch(user_binding(clean), entries)
            .ok_or_else(|| {
                NetError::Unavailable(
                    "Không tạo được mã tham chiếu (hệ điều hành không cấp số ngẫu nhiên)."
                        .to_string(),
                )
            })?;
        let pages = found
            .into_iter()
            .zip(handles)
            .map(|(page, (page_ref, _))| PageOut {
                id: page.id,
                name: page.name,
                category: page.category,
                avatar_url: page.avatar_url,
                permissions: page.permissions,
                page_ref,
            })
            .collect();
        Ok(Discovered { pages, notice })
    }

    /// Checks with Meta that the token behind `entry` is the Page access token of `entry.page_id`.
    ///
    /// # Errors
    /// [`NetError::Rejected`] when the token is not that Page's or is a personal profile.
    pub async fn verify(&self, entry: &PageEntry) -> Result<Verified, NetError> {
        let token = entry.token.expose();
        let secrets = [token];
        let url = format!(
            "{}/me?fields=id,name,category",
            self.guard.endpoints().graph_base()
        );
        let me = self.graph_json(&url, token, &secrets).await?;
        let returned = str_of(&me, "id").unwrap_or_default();
        if returned != entry.page_id {
            return Err(NetError::Rejected(
                "Token này không thuộc Page đã chọn. Kết nối lại từ đầu.".to_string(),
            ));
        }
        let category = str_of(&me, "category").map(str::trim).unwrap_or_default();
        if category.is_empty() {
            return Err(NetError::Rejected(
                "Token này là của tài khoản cá nhân, không phải Page. Cần Page Access Token."
                    .to_string(),
            ));
        }
        let base: Vec<String> = if entry.scopes.is_empty() {
            DEFAULT_SCOPES.iter().map(|s| (*s).to_string()).collect()
        } else {
            entry.scopes.clone()
        };
        let held = self.app_permissions(token, &secrets).await;
        let scopes = if held.is_empty() {
            base
        } else {
            intersect_tasks_and_app_permissions(&base, &held)
        };
        Ok(Verified {
            id: returned.to_string(),
            name: str_of(&me, "name").unwrap_or(returned).to_string(),
            scopes,
        })
    }

    /// POST `/oauth/access_token`: a short-lived user token for a long-lived one.
    async fn exchange(&self, clean: &str, app_id: &str, secret: &str) -> Result<String, NetError> {
        let secrets = [clean, secret];
        let url = format!("{}/oauth/access_token", self.guard.endpoints().graph_base());
        let reply = self
            .guard
            .post_form(
                &url,
                &[
                    ("grant_type", "fb_exchange_token"),
                    ("client_id", app_id),
                    ("client_secret", secret),
                    ("fb_exchange_token", clean),
                ],
                Limits::JSON,
            )
            .await
            .map_err(|e| redact_error(e, &secrets))?;
        let body = parse_reply(&reply, &secrets)?;
        parse_meta_token_exchange_response(&body)
            .map_err(|e| NetError::Unavailable(redact(&e, &secrets)))
    }

    /// `/me/permissions`; an unreadable answer is "no information", never a failure.
    async fn app_permissions(&self, token: &str, secrets: &[&str]) -> Vec<String> {
        let url = format!("{}/me/permissions", self.guard.endpoints().graph_base());
        match self.graph_json(&url, token, secrets).await {
            Ok(body) => parse_meta_app_permissions(&body),
            Err(_) => Vec::new(),
        }
    }

    async fn graph_json(
        &self,
        url: &str,
        token: &str,
        secrets: &[&str],
    ) -> Result<Value, NetError> {
        let reply = self
            .guard
            .get(url, Some(token), Limits::JSON, None)
            .await
            .map_err(|e| redact_error(e, secrets))?;
        parse_reply(&reply, secrets)
    }

    /// The next `/me/accounts` link, or `None` when it is not on the Graph origin. `access_token` and
    /// `client_secret` are stripped from it.
    fn safe_next_url(&self, next: &str) -> Option<String> {
        let mut parsed = Url::parse(next).ok()?;
        if !self.guard.endpoints().is_graph_origin(&parsed) {
            return None;
        }
        let kept: Vec<(String, String)> = parsed
            .query_pairs()
            .filter(|(k, _)| {
                let key = k.to_ascii_lowercase();
                key != "access_token" && key != "client_secret"
            })
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        parsed.set_fragment(None);
        parsed.set_query(None);
        if !kept.is_empty() {
            parsed.query_pairs_mut().extend_pairs(&kept);
        }
        Some(parsed.to_string())
    }
}

/// A Page found by Meta, before it gets a handle.
struct Found {
    id: String,
    name: String,
    category: Option<String>,
    avatar_url: Option<String>,
    token: String,
    permissions: Vec<String>,
}

impl Found {
    fn from_item(item: &Value, held: &[String]) -> Option<Self> {
        let id = str_of(item, "id")?;
        let name = str_of(item, "name")?;
        let token = str_of(item, "access_token")?;
        let raw = if let Some(tasks) = item.get("tasks").and_then(Value::as_array) {
            map_facebook_tasks_to_scopes(tasks)
        } else if let Some(perms) = item.get("perms").and_then(Value::as_array) {
            map_facebook_legacy_perms_to_scopes(perms)
        } else {
            vec!["pages_show_list".to_string()]
        };
        Some(Self {
            id: id.to_string(),
            name: name.to_string(),
            category: str_of(item, "category").map(String::from),
            avatar_url: picture_url(item),
            token: token.to_string(),
            permissions: intersect_tasks_and_app_permissions(&raw, held),
        })
    }

    fn from_me(me: &Value, working: &str, held: &[String]) -> Option<Self> {
        let id = str_of(me, "id")?;
        let name = str_of(me, "name")?;
        let category = str_of(me, "category")?.trim();
        if category.is_empty() {
            return None;
        }
        let raw = match me.get("tasks").and_then(Value::as_array) {
            Some(tasks) => map_facebook_tasks_to_scopes(tasks),
            None => vec!["pages_show_list".to_string()],
        };
        Some(Self {
            id: id.to_string(),
            name: name.to_string(),
            category: Some(category.to_string()),
            avatar_url: picture_url(me),
            token: working.to_string(),
            permissions: intersect_tasks_and_app_permissions(&raw, held),
        })
    }

    fn entry(&self) -> PageEntry {
        PageEntry {
            page_id: self.id.clone(),
            page_name: self.name.clone(),
            avatar_url: self.avatar_url.clone(),
            token: Token::new(self.token.clone()),
            scopes: self.permissions.clone(),
        }
    }
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn picture_url(item: &Value) -> Option<String> {
    item.get("picture")
        .and_then(|p| p.get("data"))
        .and_then(|d| d.get("url"))
        .and_then(Value::as_str)
        .map(String::from)
}

fn redact_error(e: NetError, secrets: &[&str]) -> NetError {
    match e {
        NetError::Unavailable(m) => NetError::Unavailable(redact(&m, secrets)),
        NetError::Rejected(m) => NetError::Rejected(redact(&m, secrets)),
    }
}

/// JSON body of a 2xx reply; a failed status becomes the classified error.
fn parse_reply(reply: &Reply, secrets: &[&str]) -> Result<Value, NetError> {
    if !reply.status.is_success() {
        return Err(graph_failure(reply.status.as_u16(), &reply.body, secrets));
    }
    serde_json::from_slice(&reply.body).map_err(|_| {
        NetError::Unavailable("Meta trả về dữ liệu không đọc được. Thử lại sau.".to_string())
    })
}

/// HTTP failure of a Graph call: 400/401/403 mean the token is wrong (theirs to fix) unless Meta marks the error
/// as throttling or transient; everything else is retried.
pub fn graph_failure(status: u16, body: &[u8], secrets: &[&str]) -> NetError {
    let parsed: Option<Value> = serde_json::from_slice(body).ok();
    let error = parsed.as_ref().and_then(|v| v.get("error"));
    let detail = error
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .map(|m| redact(m, secrets))
        .unwrap_or_else(|| format!("HTTP {status}"));
    let retryable = error.is_some_and(|e| {
        e.get("is_transient").and_then(Value::as_bool) == Some(true)
            || e.get("code")
                .and_then(Value::as_i64)
                .is_some_and(|c| META_RETRY_CODES.contains(&c))
    });
    if matches!(status, 400 | 401 | 403) && !retryable {
        NetError::Rejected(format!("Meta từ chối token: {detail}"))
    } else {
        NetError::Unavailable("Meta tạm thời chưa phản hồi. Thử lại sau ít giây.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_graph_failures_like_the_tsx() {
        let wrong = br#"{"error":{"message":"Invalid OAuth access token tok123","code":190}}"#;
        assert!(matches!(
            graph_failure(400, wrong, &["tok123"]),
            NetError::Rejected(m) if m.contains("[REDACTED]") && !m.contains("tok123")
        ));
        let throttled = br#"{"error":{"message":"slow down","code":4}}"#;
        assert!(matches!(
            graph_failure(403, throttled, &[]),
            NetError::Unavailable(_)
        ));
        let transient = br#"{"error":{"message":"x","code":190,"is_transient":true}}"#;
        assert!(matches!(
            graph_failure(401, transient, &[]),
            NetError::Unavailable(_)
        ));
        assert!(matches!(
            graph_failure(500, b"oops", &[]),
            NetError::Unavailable(_)
        ));
        assert!(matches!(
            graph_failure(404, b"{}", &[]),
            NetError::Unavailable(_)
        ));
    }
}
