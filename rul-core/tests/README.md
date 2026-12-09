# RustSale v4 Golden Parity Fixtures (Refs #133)

This directory contains the golden reference fixtures generated directly from `crates/rustsale-core` so the Rul v1.2 core (`rul-core/src/db.rls` and `rul-core/src/conversations.rls`) can be verified 1:1 against the legacy Rust implementation.

## Layout

- `parity/` — Rust generator & verifier crate (`rsv4-parity-fixtures`) that calls `crates/rustsale-core` functions over isolated temporary SQLite WAL databases (`tempfile::TempDir`, never touching any live v3/v4 database).
- `fixtures/` — Deterministic JSON fixtures (58 individual case files + `manifest.json`) grouped across three suites:
  - `channel_filter_*` (20 cases): `Channel::from_str`/`as_str` (valid & invalid channels), `ConversationRepository::get_contact_timeline` (All 4 channels, single channels, all 2-channel pairs, 3-channel combo, empty/missing/duplicate filters, cursor pagination), and `paging::inbox::page_inbox` (channel filter, Vietnamese Unicode search, unread filter, sorting, empty inbox).
  - `message_norm_*` (20 cases): VN & E.164 phone normalization (`normalize_phone_digits`, `is_vn_mobile`, `normalize_e164`), WhatsApp JID/LID helpers, Zalo lead target validation, Zalo/WhatsApp/Facebook Messenger message & timestamp normalizers, phone-to-lead resolution (unique & ambiguous duplicates), attachment MIME fallback, and reaction emoji canonicalization.
  - `crm_contacts_*` (18 cases): Currency validation, CRM contact create/read/update/status update (`add_lead_with_currency_internal`, `get_leads_internal`, `get_lead_details_internal`, `update_lead_with_currency_internal`, `update_lead_status_internal`), Vietnamese Unicode case-insensitive search (`unicode_lower`), `LIKE` metacharacter escaping, multi-currency VND/USD value filtering, Zalo state filters, keyset cursor pagination, and distinct owners.

## Regenerating Fixtures

Run from the repository root (on the shared dev machine, wrap with `/home/arch/.local/bin/heavy-job`):

```bash
cargo run -p rsv4-parity-fixtures
```

To write fixtures to a custom directory:

```bash
cargo run -p rsv4-parity-fixtures -- --out /path/to/output
```

## Verifying Fixtures (No Drift Check)

Check that committed JSON files in `rul-core/tests/fixtures/` match live `crates/rustsale-core` output byte-for-byte:

```bash
cargo run -p rsv4-parity-fixtures -- --check
```

Or run the full parity test suite:

```bash
cargo test -p rsv4-parity-fixtures
```

## Isolation & Determinism Notes

- Every SQLite-backed fixture opens a fresh temporary file inside `tempfile::TempDir` initialized with `rustsale_core::db::init_db`; no real application data directory is read or modified.
- Wall-clock fields generated internally by `rustsale-core` (such as `NormalizedMessage.ingested_at` or fallback `Utc::now()` timestamps on empty inputs) are asserted for valid RFC 3339 UTC format and serialized as boolean invariants so repeated runs produce byte-for-byte identical JSON.
