//! Build-time settings for the native module:
//! - turns the demo exports on when RUSTSALE_DEMO=1 is set while building (tests and screenshots only);
//! - hands `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` to the crate from the environment or an
//!   uncommitted `.env` (repo root or `native/`); nothing is read at run time and nothing is committed;
//! - stops any build whose `VITE_SUPABASE_ANON_KEY` is a JWT with a role other than `anon` (issue #103);
//! - stops a release-profile build (what `nsh package` makes) that has no usable Supabase settings, so no
//!   package ships that cannot log in (issue #88). `RUSTSALE_DEV_BUILD=1` lets such a build through on
//!   purpose (a demo artifact); `nsh check`, `nsh test` and `cargo test` build the debug profile and are not gated.

#[path = "build_env.rs"]
mod build_env;

const SETTINGS: [(&str, &str); 2] = [
    ("VITE_SUPABASE_URL", "RUSTSALE_BUILD_SUPABASE_URL"),
    ("VITE_SUPABASE_ANON_KEY", "RUSTSALE_BUILD_SUPABASE_ANON_KEY"),
];

fn main() {
    println!("cargo:rustc-check-cfg=cfg(rustsale_demo)");
    println!("cargo:rerun-if-env-changed=RUSTSALE_DEMO");
    if std::env::var("RUSTSALE_DEMO").is_ok_and(|v| v == "1") {
        println!("cargo:rustc-cfg=rustsale_demo");
    }

    println!("cargo:rerun-if-changed=build_env.rs");
    println!("cargo:rerun-if-changed=../.env");
    println!("cargo:rerun-if-changed=.env");
    let dotenv: String = [".env", "../.env"]
        .iter()
        .filter_map(|p| std::fs::read_to_string(p).ok())
        .collect::<Vec<_>>()
        .join("\n");
    println!("cargo:rerun-if-env-changed=RUSTSALE_DEV_BUILD");
    let values = SETTINGS.map(|(key, _)| {
        println!("cargo:rerun-if-env-changed={key}");
        build_env::resolve(std::env::var(key).ok(), Some(&dotenv), key)
    });
    let [url, anon_key] = &values;
    let problems = build_env::problems(url.as_deref(), anon_key.as_deref());

    // A key that is not public (an `sb_secret_` key, or a JWT whose role is not `anon`, the service_role key say) must never be compiled into a binary:
    // this stops debug and `RUSTSALE_DEV_BUILD=1` builds too. Names only, never the key (issue #103).
    if anon_key.as_deref().map(build_env::check_anon_key)
        == Some(Err(build_env::KeyIssue::WrongRole))
    {
        eprintln!(
            "error: build stopped: VITE_SUPABASE_ANON_KEY is not a public key (a secret key, or a JWT whose role claim is not anon)"
        );
        eprintln!(
            "  Use the project's anon (JWT) or publishable (sb_publishable_) key in VITE_SUPABASE_ANON_KEY; never a service_role or sb_secret_ key."
        );
        std::process::exit(1);
    }

    let release = std::env::var("PROFILE").is_ok_and(|p| p == "release");
    let dev_build = std::env::var("RUSTSALE_DEV_BUILD").is_ok_and(|v| v == "1");
    if release && !problems.is_empty() {
        if dev_build {
            println!(
                "cargo:warning=RUSTSALE_DEV_BUILD=1: release build without Supabase settings, license login is off"
            );
        } else {
            // Names only, never values. Exiting (not panicking) keeps cargo's message short and readable.
            eprintln!(
                "error: release build stopped: the Supabase settings are not usable (issue #88)"
            );
            for problem in &problems {
                eprintln!("  - {problem}");
            }
            eprintln!(
                "  Put VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in the environment or in the repo-root .env \
                 (mode 0600, never committed; see packaging/linux/README.md). For a deliberate demo package \
                 without login set RUSTSALE_DEV_BUILD=1."
            );
            std::process::exit(1);
        }
    }

    for ((_, out), value) in SETTINGS.iter().zip(values) {
        // A newline would end the directive early, so such a value is dropped, not truncated
        // (a release build has already stopped on it above).
        if let Some(value) = value.filter(|v| !v.contains(['\n', '\r'])) {
            println!("cargo:rustc-env={out}={value}");
        }
    }
}
