# Contributing to RSale

Thank you for contributing to **RSale**!

## Development Rules

1. **Zero Rust:** RSale is built with pure **Rul** (`rul-core/**/*.rul`, Compact `.rul` format) and **NSH TSX** (`app/`). Pull requests must contain `0` `.rs`, `Cargo.toml`, or `Cargo.lock` files.
2. **Sample Data Only:** Never commit real customer names, phone numbers, email addresses, chat IDs, screenshots with real data, or API keys. Every PR is checked by `bun scripts/check-sample-data.ts`.
3. **Verify Before Opening a PR:**
   ```bash
   (cd app && nsh check && nsh build && nsh test -j 2)
   scripts/v4/check-zero-new-rust.sh origin/master
   scripts/v4/check-compact-rul.sh
   bun test scripts/v4/build-config scripts/v4/nsh-capabilities scripts/check-sample-data.test.ts
   ```
4. **Community Self-Build:** Local builds without `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` run with the startup license gate disabled automatically. To build local Linux packages without release billing credentials, pass `RUSTSALE_DEV_BUILD=1`.

## Contributor License Agreement (CLA)

RSale is dual-licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** and **CreditBird Commercial Licenses** (see [`LICENSE`](LICENSE) and [`COMMERCIAL-LICENSE.md`](COMMERCIAL-LICENSE.md)).

By submitting a pull request, patch, or other contribution to this repository, you confirm and agree that:

1. You have the legal right to submit the contribution (it is your original work or you hold the necessary rights/employer permission to submit it).
2. You grant **CreditBird Technology Co., Ltd.** and recipients of software distributed by CreditBird a perpetual, worldwide, non-exclusive, no-charge, royalty-free, irrevocable copyright and patent license to reproduce, prepare derivative works of, publicly display, publicly perform, sublicense, and distribute your contribution and derivative works under **both** the GNU AGPL-3.0 license **and** any commercial or other license offered by CreditBird.
3. You retain copyright ownership of your own contribution.

If you cannot agree to these terms, please do not submit a pull request. For commercial licensing questions, reach us at [creditbirdtech.com](https://creditbirdtech.com).
