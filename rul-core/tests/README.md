# [Archived — Historical] RSale v4 Golden Parity Fixtures (Refs #133)

> [!NOTE]
> **Historical Reference:** The 74 JSON fixtures in `rul-core/tests/fixtures/` are preserved as historical golden reference data from the Phase 1 Rust-to-Rul parity verification. The Rust generator crate (`parity/` / `crates/rustsale-core`) and legacy `.rls` files were retired in `#385` when RSale reached `0` Rust repo-wide. Active tests live under `rul-core/{cli,daemon,mcp,media,wa,zalo,worker}/`.

This directory contains the golden reference fixtures originally captured so the Rul core could be verified 1:1 against the retired v3 implementation.

## Layout

- `parity/` — Rust generator & verifier crate (`rsv4-parity-fixtures`) that calls `crates/rustsale-core` functions over isolated temporary SQLite WAL databases (`tempfile::TempDir`, never touching any live v3/v4 database).
- `fixtures/` — Deterministic JSON fixtures (74 individual case files + `manifest.json`) grouped across five suites:
  - `channel_filter_*` (22 cases): `Channel::from_str`/`as_str` (valid & invalid channels), `ConversationRepository::get_contact_timeline` (All 4 channels, single channels, all 6 two-channel pairs, 3-channel combo, empty/missing/duplicate filters, cursor pagination, same-`occurredAt` tie-breaking across channels), and `paging::inbox::page_inbox` (channel filter, Vietnamese Unicode search, Zalo + `unread_only` filter, sorting, empty inbox).
  - `message_norm_*` (22 cases): VN & E.164 phone normalization (`normalize_phone_digits`, `is_vn_mobile`, `normalize_e164`), WhatsApp JID/LID helpers, Zalo lead target validation, Zalo/WhatsApp/Facebook Messenger message & timestamp normalizers, phone-to-lead resolution across `+84`/`0xx`/`84xx`/JID variants and group JID (`@g.us`) exclusion, attachment-only messages (empty/null text body), attachment MIME fallback, and reaction emoji canonicalization.
  - `crm_contacts_*` (18 cases): Currency validation, CRM lead create/read/update/status update (`add_lead_with_currency_internal`, `get_leads_internal`, `get_lead_details_internal`, `update_lead_with_currency_internal`, `update_lead_status_internal`), Vietnamese Unicode case-insensitive search (`unicode_lower`), `LIKE` metacharacter escaping, multi-currency VND/USD value filtering, Zalo state filters, keyset cursor pagination, and distinct owners.
  - `db_schema_*` (6 cases): `init_db` PRAGMAs (`journal_mode=wal`, `foreign_keys=1`, `synchronous`, `unicode_lower` UDF) + tables/columns/indexes/triggers, migration idempotency across repeated `init_db` runs with row preservation, `apply_normalized_message` insert + `provider_message_id` deduplication, attachment-only persistence, `mark_conversation_read_with_ids` + live `unreadCounts` & "Zalo + chưa đọc" inbox impact, and same-`occurredAt` tie-breaking by `id` with cursor pagination.
  - `crm_ops_*` (6 cases): CRM domain operations assigned to `rustsale_crm_exec` — deals CRUD & errors, categories & many-to-many lead assignment, templates & folders CRUD/filtering/usage increment, campaigns & ordered campaign steps, currency & language settings, and outreach/email templates with placeholder substitution.

## Wall-Clock Boolean Invariants (`<field>IsRfc3339Utc`)

Wall-clock fields generated internally by `crates/rustsale-core` (via SQLite `strftime(..., 'now')` or `chrono::Utc::now()`) cannot be compared by literal string equality across runs. Every such field is checked for RFC 3339 UTC validity and serialized under the unified boolean naming convention `<field>IsRfc3339Utc`:

| Legacy Field | Fixture Flag Name | Legacy Format | Fixtures |
| --- | --- | --- | --- |
| `Lead.last_activity` | `lastActivityIsRfc3339Utc` | RFC 3339 ending in `Z` | `crm_contacts_03..11` |
| `NormalizedMessage.ingested_at` | `ingestedAtIsRfc3339Utc` | RFC 3339 millis ending in `Z` | `message_norm_05..14`, `message_norm_22` |
| `WhatsAppNormalizer::normalize_iso_timestamp` fallback | `normalizedIsRfc3339Utc` | RFC 3339 millis ending in `Z` | `message_norm_15` |
| `FacebookMessengerNormalizer::normalize_iso_timestamp("")` fallback | `emptyTimestampIsRfc3339Utc` | RFC 3339 millis ending in `Z` | `message_norm_17` |
| `Deal.created_at` | `createdAtIsRfc3339Utc` | RFC 3339 UTC (`+00:00` via `Utc::now().to_rfc3339()`) | `crm_ops_01` |
| `TemplateFolderRecord.created_at` / `updated_at` | `createdAtIsRfc3339Utc`, `updatedAtIsRfc3339Utc` | RFC 3339 ending in `Z` | `crm_ops_03` |
| `TemplateRecord.created_at` / `updated_at` / `last_used_at` | `createdAtIsRfc3339Utc`, `updatedAtIsRfc3339Utc`, `lastUsedAtIsRfc3339Utc` | RFC 3339 ending in `Z` (`null` when unused) | `crm_ops_03` |
| `Campaign.created_at` / `updated_at`, `CampaignStep.created_at` | `createdAtIsRfc3339Utc`, `updatedAtIsRfc3339Utc` | RFC 3339 ending in `Z` | `crm_ops_04` |
| `OutreachTemplate.created_at`, `EmailTemplate.created_at` | `createdAtIsRfc3339Utc` | RFC 3339 ending in `Z` | `crm_ops_06` |

## Money / Currency Parity Note

In legacy `crates/rustsale-core` (`leads.value`, `deals.value`), monetary amounts are stored as SQLite `REAL` (`f64`, e.g. `15000000.0`). These golden fixtures intentionally preserve `f64` values so legacy-parity checks against `crates/rustsale-core` remain 1:1. **New RustSale v4 schemas and financial logic MUST store money as integer minor units (`BIGINT` / `i64`), not floating-point numbers** — do not copy `f64` into new v4 storage tables.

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

### Handling Intentional `crates/rustsale-core` Changes

`committed_fixtures_match_live_rustsale_core` is expected to fail whenever `crates/rustsale-core` changes observable behavior. When an intentional core change occurs:

1. Regenerate fixtures: `cargo run -p rsv4-parity-fixtures`
2. Inspect `git diff rul-core/tests/fixtures/` carefully to confirm every changed field is intentional and notify Rul parity consumers (`rul-core/conversations`, `rul-core/src/db.rls`).
3. Re-run `cargo run -p rsv4-parity-fixtures -- --check` and `cargo test -p rsv4-parity-fixtures` before committing.

## Isolation & Determinism Notes

- Every SQLite-backed fixture opens a fresh temporary file inside `tempfile::TempDir` initialized with `rustsale_core::db::init_db`; no real application data directory is read or modified.
- `serde_json::Value` uses `BTreeMap` for object keys and `manifest.json` iterates fixtures in fixed deterministic order, guaranteeing byte-for-byte identical output across repeated runs.
