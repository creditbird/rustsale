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
        Some(_) => {}
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn problems_name_each_bad_setting_without_its_value() {
        assert!(problems(Some("https://p.supabase.co"), Some("k")).is_empty());
        assert_eq!(problems(None, None).len(), 2);
        let p = problems(Some("http://secret-ref.supabase.co"), Some("a\nb"));
        assert_eq!(p.len(), 2);
        assert!(p.iter().all(|m| !m.contains("secret-ref")));
        assert_eq!(problems(Some("https://x\n"), Some("k")).len(), 1);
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
