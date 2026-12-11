//! Small utilities: the license hardware id and build-time Supabase config.

use crate::config::SupabaseConfig;
use crate::error::CoreApiError;
use nsh_core::JsonValue;
use nsh_core::prelude::*;
use rustsale_core::commands;

fn supabase_config_value(cfg: Option<SupabaseConfig>) -> JsonValue {
    match cfg {
        Some(cfg) => serde_json::json!({
            "url": cfg.url,
            "anon_key": cfg.anon_key,
        }),
        None => JsonValue::Null,
    }
}

/// Utility commands kept from the v2 shell.
#[module]
pub struct Util;

#[module]
impl Util {
    /// The license hardware id: `{ hardware_id, hostname, os_info }`, hashed from the OS, arch,
    /// hostname and user.
    pub async fn hardware_id() -> Result<JsonValue, JsError> {
        crate::runtime::on_blocking(move |_h| Ok::<_, CoreApiError>(commands::get_hardware_id()?))
            .await
    }

    /// Build-time Supabase project settings (`{ url, anon_key }`), or `null` when this build had
    /// no real `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (dev builds).
    pub fn supabase_config() -> Result<JsonValue, JsError> {
        Ok(supabase_config_value(crate::config::supabase()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supabase_config_value_is_null_when_unconfigured() {
        assert_eq!(supabase_config_value(None), JsonValue::Null);
    }

    #[test]
    fn supabase_config_value_serializes_url_and_anon_key() {
        let value = supabase_config_value(Some(SupabaseConfig {
            url: "https://license.example.test",
            anon_key: "anon-key",
        }));
        assert_eq!(value["url"], "https://license.example.test");
        assert_eq!(value["anon_key"], "anon-key");
    }
}
