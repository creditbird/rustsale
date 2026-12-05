//! Reads build-time settings (`VITE_SUPABASE_*`) from the environment or a `.env` file that is never committed.
//! Shared by `build.rs` and, for its tests, by the library (`#[path]`), so the parsing has one copy.

/// A value of `.env` syntax: `KEY=value`, optional `export `, optional single or double quotes, `#` comments.
pub fn parse_dotenv(text: &str, key: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let line = line.trim();
        if line.starts_with('#') {
            return None;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let (name, value) = line.split_once('=')?;
        if name.trim() != key {
            return None;
        }
        let value = value.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|v| v.strip_suffix('"'))
            .or_else(|| value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')))
            .unwrap_or(value);
        Some(value.to_owned())
    })
}

/// Whether `value` is a real setting: not empty and not the placeholder `.env.example` ships.
pub fn is_real(value: &str) -> bool {
    let v = value.trim();
    !(v.is_empty()
        || v.contains("your-project-ref")
        || v.contains("your_supabase")
        || v.contains("xyzcompany"))
}

/// The value for `key`: the process environment wins over the `.env` text.
pub fn resolve(env: Option<String>, dotenv: Option<&str>, key: &str) -> Option<String> {
    env.filter(|v| is_real(v)).or_else(|| {
        dotenv
            .and_then(|t| parse_dotenv(t, key))
            .filter(|v| is_real(v))
    })
}

/// Why `VITE_SUPABASE_ANON_KEY` is not an anon key. No variant carries the key or any part of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyIssue {
    /// Not three dot-separated JWT parts, or the payload is not base64url JSON with a string `role`.
    NotAJwt,
    /// A well-formed JWT whose `role` claim is not `anon` (for example the `service_role` key).
    WrongRole,
}

/// Reads the payload of a JWT (base64url, no signature check: the build only needs to know the role)
/// and accepts it only when `role` is `anon`. Whatever is wrong, the result never echoes the key.
pub fn check_anon_key(key: &str) -> Result<(), KeyIssue> {
    use base64::Engine as _;
    let mut parts = key.trim().split('.');
    let (Some(head), Some(payload), Some(sig), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(KeyIssue::NotAJwt);
    };
    if head.is_empty() || payload.is_empty() || sig.is_empty() {
        return Err(KeyIssue::NotAJwt);
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .map_err(|_| KeyIssue::NotAJwt)?;
    let claims: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| KeyIssue::NotAJwt)?;
    match claims.get("role").and_then(serde_json::Value::as_str) {
        Some("anon") => Ok(()),
        Some(_) => Err(KeyIssue::WrongRole),
        None => Err(KeyIssue::NotAJwt),
    }
}

/// What is wrong with the resolved Supabase settings, by name only (a value is never part of the text).
/// Empty when both are usable: the same rule `config::supabase()` applies at run time
/// (`https://` URL, non-empty key) plus no line break, which a `cargo:rustc-env` line cannot carry.
pub fn problems(url: Option<&str>, anon_key: Option<&str>) -> Vec<&'static str> {
    let mut out = Vec::new();
    match url {
        None => {
            out.push("VITE_SUPABASE_URL is missing, empty or still the .env.example placeholder")
        }
        Some(u) if u.contains(['\n', '\r']) => out.push("VITE_SUPABASE_URL contains a line break"),
        Some(u) if !u.starts_with("https://") => {
            out.push("VITE_SUPABASE_URL is not an https:// URL")
        }
        Some(_) => {}
    }
    match anon_key {
        None => out
            .push("VITE_SUPABASE_ANON_KEY is missing, empty or still the .env.example placeholder"),
        Some(k) if k.contains(['\n', '\r']) => {
            out.push("VITE_SUPABASE_ANON_KEY contains a line break")
        }
        Some(k) => match check_anon_key(k) {
            Ok(()) => {}
            Err(KeyIssue::NotAJwt) => {
                out.push("VITE_SUPABASE_ANON_KEY is not a JWT with a readable role claim")
            }
            Err(KeyIssue::WrongRole) => {
                out.push("VITE_SUPABASE_ANON_KEY is not an anon key (its role claim is not anon)")
            }
        },
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A made-up JWT (fixed header, fake signature): never a real key.
    fn fake_jwt(claims: &str) -> String {
        use base64::Engine as _;
        let enc = |t: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(t);
        format!(
            "{}.{}.fake-signature",
            enc(r#"{"alg":"HS256","typ":"JWT"}"#),
            enc(claims)
        )
    }

    #[test]
    fn problems_name_each_bad_setting_without_its_value() {
        let anon = fake_jwt(r#"{"role":"anon","iss":"supabase"}"#);
        assert!(problems(Some("https://p.supabase.co"), Some(&anon)).is_empty());
        assert_eq!(problems(None, None).len(), 2);
        let p = problems(Some("http://secret-ref.supabase.co"), Some("a\nb"));
        assert_eq!(p.len(), 2);
        assert!(p.iter().all(|m| !m.contains("secret-ref")));
        assert_eq!(problems(Some("https://x\n"), Some(&anon)).len(), 1);
    }

    #[test]
    fn an_anon_jwt_is_accepted() {
        assert_eq!(check_anon_key(&fake_jwt(r#"{"role":"anon"}"#)), Ok(()));
        // surrounding whitespace and base64 padding on the payload do not matter
        let key = fake_jwt(r#"{"role":"anon","exp":1}"#);
        let parts: Vec<&str> = key.split('.').collect();
        assert_eq!(check_anon_key(&format!("  {}\n", key)), Ok(()));
        assert_eq!(
            check_anon_key(&format!("{}.{}==.{}", parts[0], parts[1], parts[2])),
            Ok(())
        );
    }

    #[test]
    fn a_service_role_jwt_is_refused_as_the_wrong_role() {
        let key = fake_jwt(r#"{"role":"service_role"}"#);
        assert_eq!(check_anon_key(&key), Err(KeyIssue::WrongRole));
        let p = problems(Some("https://p.supabase.co"), Some(&key));
        assert_eq!(p.len(), 1);
        // the message names the variable only: no part of the key and not the role value
        assert!(p.iter().all(|m| !m.contains("service_role")));
        assert!(
            p.iter()
                .all(|m| key.split('.').all(|part| !m.contains(part)))
        );
        for other in [r#"{"role":"authenticated"}"#, r#"{"role":""}"#] {
            assert_eq!(check_anon_key(&fake_jwt(other)), Err(KeyIssue::WrongRole));
        }
    }

    #[test]
    fn a_broken_jwt_is_refused_without_echoing_it() {
        use base64::Engine as _;
        let enc = |t: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(t);
        for bad in [
            "aaa.%%%not-base64%%%.sig".to_owned(),
            format!("aaa.{}.sig", enc("not json")),
            format!("aaa.{}.sig", enc(r#"{"sub":"no role"}"#)),
            format!("aaa.{}.sig", enc(r#"{"role":7}"#)),
            "aaa..sig".to_owned(),
        ] {
            assert_eq!(check_anon_key(&bad), Err(KeyIssue::NotAJwt), "{bad}");
        }
        let p = problems(
            Some("https://p.supabase.co"),
            Some("aaa.%%%not-base64%%%.sig"),
        );
        assert_eq!(p.len(), 1);
        assert!(p.iter().all(|m| !m.contains("not-base64")));
    }

    #[test]
    fn a_string_that_is_not_a_jwt_is_refused() {
        for bad in [
            "k",
            "plain-secret-text",
            "one.two",
            "a.b.c.d",
            "sb_secret_fake",
        ] {
            assert_eq!(check_anon_key(bad), Err(KeyIssue::NotAJwt), "{bad}");
        }
        let p = problems(Some("https://p.supabase.co"), Some("plain-secret-text"));
        assert_eq!(p.len(), 1);
        assert!(p.iter().all(|m| !m.contains("plain-secret-text")));
    }

    #[test]
    fn dotenv_values_are_read_with_quotes_and_comments() {
        let text =
            "# c\nVITE_A=one\nexport VITE_B=\"two words\"\nVITE_C='three'\n  VITE_D = four \n";
        assert_eq!(parse_dotenv(text, "VITE_A").as_deref(), Some("one"));
        assert_eq!(parse_dotenv(text, "VITE_B").as_deref(), Some("two words"));
        assert_eq!(parse_dotenv(text, "VITE_C").as_deref(), Some("three"));
        assert_eq!(parse_dotenv(text, "VITE_D").as_deref(), Some("four"));
        assert_eq!(parse_dotenv(text, "VITE_E"), None);
    }

    #[test]
    fn the_example_placeholders_never_count_as_settings() {
        let example = "VITE_SUPABASE_URL=https://your-project-ref.supabase.co\nVITE_SUPABASE_ANON_KEY=your_supabase_anon_key_here\n";
        assert_eq!(resolve(None, Some(example), "VITE_SUPABASE_URL"), None);
        assert_eq!(resolve(None, Some(example), "VITE_SUPABASE_ANON_KEY"), None);
        assert_eq!(
            resolve(Some(String::new()), None, "VITE_SUPABASE_URL"),
            None
        );
    }

    #[test]
    fn the_environment_wins_over_the_file() {
        let file = "VITE_SUPABASE_URL=https://file.supabase.co\n";
        assert_eq!(
            resolve(
                Some("https://env.supabase.co".into()),
                Some(file),
                "VITE_SUPABASE_URL"
            )
            .as_deref(),
            Some("https://env.supabase.co")
        );
        assert_eq!(
            resolve(None, Some(file), "VITE_SUPABASE_URL").as_deref(),
            Some("https://file.supabase.co")
        );
    }
}
