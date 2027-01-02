import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const HARDEN_MIGRATION_PATH = resolve(
  REPO_ROOT,
  "supabase/migrations/20270102000001_harden_license_and_meta_rls.sql",
);
const DROP_BILLING_MIGRATION_PATH = resolve(
  REPO_ROOT,
  "supabase/migrations/20270102000002_drop_membership_and_billing.sql",
);
const SCHEMA_PATH = resolve(REPO_ROOT, "docs/supabase_schema.sql");
const CONFIG_TOML_PATH = resolve(REPO_ROOT, "supabase/config.toml");
const META_WEBHOOK_PATH = resolve(REPO_ROOT, "supabase/functions/meta-webhook/index.ts");

const hardenMigrationSql = readFileSync(HARDEN_MIGRATION_PATH, "utf8");
const dropBillingMigrationSql = readFileSync(DROP_BILLING_MIGRATION_PATH, "utf8");
const schemaSql = readFileSync(SCHEMA_PATH, "utf8");
const configToml = readFileSync(CONFIG_TOML_PATH, "utf8");
const metaWebhookTs = readFileSync(META_WEBHOOK_PATH, "utf8");

interface SqlFunctionBlock {
  name: string;
  headerAndTail: string;
  body: string;
  full: string;
}

function extractSqlFunctions(sql: string): SqlFunctionBlock[] {
  const blocks: SqlFunctionBlock[] = [];
  const fnRe =
    /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-zA-Z0-9_."]+)\s*\([\s\S]*?\$\$[\s\S]*?\$\$[\s\S]*?;/gi;
  for (const match of sql.matchAll(fnRe)) {
    const full = match[0];
    const name = match[1].replaceAll('"', "");
    const firstDollar = full.indexOf("$$");
    const lastDollar = full.lastIndexOf("$$");
    const body = firstDollar >= 0 && lastDollar > firstDollar
      ? full.slice(firstDollar + 2, lastDollar)
      : "";
    const headerAndTail = firstDollar >= 0 && lastDollar > firstDollar
      ? full.slice(0, firstDollar) + "\n" + full.slice(lastDollar + 2)
      : full;
    blocks.push({ name, headerAndTail, body, full });
  }
  return blocks;
}

function findFunction(blocks: SqlFunctionBlock[], nameSuffix: string): SqlFunctionBlock {
  const found = blocks.find(
    (b) => b.name === nameSuffix || b.name === `public.${nameSuffix}`,
  );
  if (!found) {
    throw new Error(`Expected SQL function ${nameSuffix} to exist`);
  }
  return found;
}

function stripSqlComments(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("Membership & billing removal migration (20270102000002_drop_membership_and_billing.sql)", () => {
  const cleanDropSql = stripSqlComments(dropBillingMigrationSql);

  test("drops all 4 membership/device/payment tables with IF EXISTS CASCADE", () => {
    for (const table of [
      "payment_transactions",
      "user_devices",
      "subscriptions",
      "subscription_plans",
    ]) {
      expect(cleanDropSql).toMatch(
        new RegExp(`DROP\\s+TABLE\\s+IF\\s+EXISTS\\s+public\\.${table}\\s+CASCADE\\s*;`, "i"),
      );
    }
  });

  test("drops all legacy triggers and RPCs idempotently (including to_regclass guard)", () => {
    expect(cleanDropSql).toMatch(
      /DROP\s+TRIGGER\s+IF\s+EXISTS\s+trigger_on_auth_user_created\s+ON\s+auth\.users\s*;/i,
    );
    expect(cleanDropSql).toMatch(
      /DO\s+\$\$[\s\S]*IF\s+to_regclass\(\s*'public\.payment_transactions'\s*\)\s+IS\s+NOT\s+NULL\s+THEN[\s\S]*DROP\s+TRIGGER\s+IF\s+EXISTS\s+trg_enforce_payment_transaction_integrity\s+ON\s+public\.payment_transactions\s*;[\s\S]*END\s+IF\s*;[\s\S]*END\s+\$\$\s*;/i,
    );

    const droppedFunctions = [
      "public\\.handle_new_user_subscription\\(\\)",
      "public\\.check_or_register_device\\(VARCHAR,\\s*VARCHAR,\\s*VARCHAR\\)",
      "public\\.process_payment_webhook\\(BIGINT,\\s*NUMERIC,\\s*VARCHAR\\)",
      "public\\.payos_webhook_receiver\\(TEXT,\\s*TEXT,\\s*JSON,\\s*TEXT\\)",
      "public\\.payos_webhook_receiver\\(TEXT,\\s*TEXT,\\s*BOOLEAN,\\s*JSON,\\s*TEXT\\)",
      "public\\.sepay_webhook_receiver\\(BIGINT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*NUMERIC,\\s*NUMERIC,\\s*TEXT\\)",
      "public\\.enforce_payment_transaction_integrity\\(\\)",
    ];
    for (const sig of droppedFunctions) {
      expect(cleanDropSql).toMatch(
        new RegExp(`DROP\\s+FUNCTION\\s+IF\\s+EXISTS\\s+${sig}\\s*;`, "i"),
      );
    }
  });

  test("does not drop any Meta OAuth, Webhook, or Compliance table or RPC", () => {
    const protectedMetaObjects = [
      "meta_data_deletion_requests",
      "meta_tenant_pages",
      "meta_user_page_interactions",
      "tenant_registered_devices",
      "meta_device_deletion_tasks",
      "meta_compliance_audit_logs",
      "meta_webhook_buffer",
      "meta_tenant_deletion_tombstones",
      "claim_device_deletion_tasks",
      "complete_device_deletion_task",
      "release_device_deletion_task",
      "register_or_heartbeat_device",
      "create_data_deletion_request_and_tasks",
      "ingest_meta_webhook_batch",
    ];
    for (const obj of protectedMetaObjects) {
      expect(cleanDropSql).not.toMatch(
        new RegExp(`DROP\\s+(?:TABLE|FUNCTION|TRIGGER|POLICY)[^;]*\\b${obj}\\b`, "i"),
      );
    }
  });
});

describe("Google Auth user_profiles schema & RLS (migration 20270102000002 & docs/supabase_schema.sql)", () => {
  for (const [label, sql] of [
    ["migration 20270102000002_drop_membership_and_billing.sql", dropBillingMigrationSql],
    ["docs/supabase_schema.sql", schemaSql],
  ] as const) {
    describe(label, () => {
      const cleanSql = stripSqlComments(sql);
      const functions = extractSqlFunctions(cleanSql);

      test("defines public.user_profiles with expected columns, RLS, and least-privilege grants", () => {
        expect(cleanSql).toMatch(
          /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.user_profiles\s*\([\s\S]*id\s+UUID\s+PRIMARY\s+KEY\s+REFERENCES\s+auth\.users\(id\)\s+ON\s+DELETE\s+CASCADE[\s\S]*email\s+TEXT[\s\S]*full_name\s+TEXT[\s\S]*avatar_url\s+TEXT[\s\S]*provider\s+TEXT[\s\S]*created_at\s+TIMESTAMPTZ\s+NOT\s+NULL\s+DEFAULT\s+NOW\(\)[\s\S]*last_sign_in_at\s+TIMESTAMPTZ[\s\S]*updated_at\s+TIMESTAMPTZ\s+NOT\s+NULL\s+DEFAULT\s+NOW\(\)/i,
        );
        expect(cleanSql).toMatch(
          /ALTER\s+TABLE\s+public\.user_profiles\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\s*;/i,
        );
        expect(cleanSql).toContain(
          "REVOKE ALL ON TABLE public.user_profiles FROM PUBLIC, anon, authenticated;",
        );
        expect(cleanSql).toContain(
          "GRANT SELECT ON TABLE public.user_profiles TO authenticated;",
        );
        expect(cleanSql).toContain(
          "GRANT ALL ON TABLE public.user_profiles TO service_role;",
        );
        expect(cleanSql).toMatch(
          /CREATE\s+POLICY\s+"Users view own profile"\s+ON\s+public\.user_profiles\s+FOR\s+SELECT\s+TO\s+authenticated\s+USING\s*\(\s*auth\.uid\(\)\s*=\s*id\s*\)\s*;/i,
        );
      });

      test("forbids INSERT, UPDATE, and DELETE grants or policies on user_profiles for anon/authenticated", () => {
        expect(cleanSql).not.toMatch(
          /GRANT\s+[^;]*\b(?:INSERT|UPDATE|DELETE|ALL)\b[^;]*ON\s+TABLE\s+public\.user_profiles\s+TO\s+[^;]*\b(?:PUBLIC|anon|authenticated)\b/i,
        );
        expect(cleanSql).not.toMatch(
          /GRANT\s+SELECT\s+ON\s+TABLE\s+public\.user_profiles\s+TO\s+[^;]*\banon\b/i,
        );
        expect(cleanSql).not.toMatch(
          /CREATE\s+POLICY\s+[^;]*ON\s+(?:public\.)?user_profiles\s+FOR\s+(?:INSERT|UPDATE|DELETE|ALL)\b/i,
        );
      });

      test("handle_google_user_profile is SECURITY DEFINER with empty search_path, locked down, and triggered on auth.users", () => {
        const fn = findFunction(functions, "handle_google_user_profile");
        expect(fn.headerAndTail).toMatch(/\bSECURITY\s+DEFINER\b/i);
        expect(fn.headerAndTail).toMatch(/\bSET\s+search_path\s*=\s*''/i);
        expect(fn.body).toMatch(/INSERT\s+INTO\s+public\.user_profiles/i);
        expect(fn.body).toMatch(/ON\s+CONFLICT\s*\(id\)\s+DO\s+UPDATE/i);

        expect(cleanSql).toMatch(
          /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.handle_google_user_profile\(\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated\s*;/i,
        );
        expect(cleanSql).toMatch(
          /CREATE\s+TRIGGER\s+trigger_sync_google_user_profile\s+AFTER\s+INSERT\s+OR\s+UPDATE\s+OF\s+last_sign_in_at,\s*email,\s*raw_user_meta_data\s+ON\s+auth\.users\s+FOR\s+EACH\s+ROW\s+EXECUTE\s+FUNCTION\s+public\.handle_google_user_profile\(\)\s*;/i,
        );
      });

      test("includes idempotent backfill from auth.users and never grants EXECUTE to anon", () => {
        expect(cleanSql).toMatch(
          /INSERT\s+INTO\s+public\.user_profiles\s*\([\s\S]*SELECT[\s\S]*FROM\s+auth\.users[\s\S]*ON\s+CONFLICT\s*\(id\)\s+DO\s+UPDATE/i,
        );
        expect(cleanSql).not.toMatch(
          /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+[^;]*\bTO\s+[^;]*\banon\b/i,
        );
      });
    });
  }

  test("docs/supabase_schema.sql contains zero membership, device-lock, or payment objects", () => {
    const forbiddenTerms = [
      "subscriptions",
      "subscription_plans",
      "user_devices",
      "payment_transactions",
      "handle_new_user_subscription",
      "check_or_register_device",
      "process_payment_webhook",
      "payos_webhook_receiver",
      "sepay_webhook_receiver",
      "enforce_payment_transaction_integrity",
      "payos",
      "sepay",
    ];
    for (const term of forbiddenTerms) {
      expect(schemaSql).not.toMatch(new RegExp(`\\b${term}\\b`, "i"));
    }
  });
});

describe("Deleted payment Edge Functions, guides, and supabase/config.toml audit", () => {
  test("removed payment webhook functions, shared helper, and guides do not exist", () => {
    const deletedPaths = [
      "supabase/functions/sepay-webhook",
      "supabase/functions/payos-webhook",
      "supabase/functions/_shared/payment-webhook-auth.ts",
      "docs/sepay_webhook_guide.md",
      "docs/payos_webhook_guide.md",
    ];
    for (const relPath of deletedPaths) {
      expect(existsSync(resolve(REPO_ROOT, relPath))).toBe(false);
    }
  });

  test("supabase/config.toml drops sepay/payos functions and preserves Meta verify_jwt = false", () => {
    expect(configToml).not.toContain("sepay-webhook");
    expect(configToml).not.toContain("payos-webhook");

    for (const fn of ["meta-webhook", "meta-oauth", "meta-data-deletion"]) {
      const escaped = fn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(configToml).toMatch(
        new RegExp(`\\[functions\\.${escaped}\\]\\s*\\nverify_jwt\\s*=\\s*false\\b`),
      );
    }
  });
});

describe("Meta security & compliance invariants (preserved)", () => {
  test("meta-webhook removes global Realtime broadcast and keeps tenant-isolated DB ingestion", () => {
    expect(metaWebhookTs).not.toContain("meta-realtime-channel");
    expect(metaWebhookTs).not.toContain("/realtime/v1/api/broadcast");
    expect(metaWebhookTs).toContain('rpc("ingest_meta_webhook_batch"');
  });

  test("migration 20270102000001 locks down all 5 Meta compliance RPCs and 3 Meta tables", () => {
    const cleanMigration = stripSqlComments(hardenMigrationSql);
    const migrationFns = extractSqlFunctions(cleanMigration);

    // Every SECURITY DEFINER function sets search_path = '' and qualifies pgcrypto calls
    const secDefFns = migrationFns.filter((f) =>
      /\bSECURITY\s+DEFINER\b/i.test(f.headerAndTail),
    );
    expect(secDefFns.length).toBeGreaterThanOrEqual(5);
    for (const fn of secDefFns) {
      expect(fn.headerAndTail).toMatch(/\bSET\s+search_path\s*=\s*''/i);
      expect(fn.body).not.toMatch(/(?<!extensions\.)\bdigest\s*\(/i);
      expect(fn.body).not.toMatch(/(?<!extensions\.)\bgen_random_bytes\s*\(/i);
    }

    // No GRANT EXECUTE to anon
    expect(cleanMigration).not.toMatch(
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+[^;]*\bTO\s+[^;]*\banon\b/i,
    );

    // P0-5: create_data_deletion_request_and_tasks is service_role-only
    expect(cleanMigration).toMatch(
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.create_data_deletion_request_and_tasks\(TEXT,\s*TEXT,\s*JSONB\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated\s*;/i,
    );
    expect(cleanMigration).toMatch(
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.create_data_deletion_request_and_tasks\(TEXT,\s*TEXT,\s*JSONB\)\s+TO\s+service_role\s*;/i,
    );

    // P1: compliance RPCs revoked from PUBLIC, anon and granted to authenticated, service_role
    const authComplianceFns = [
      "public\\.claim_device_deletion_tasks\\(TEXT,\\s*TEXT,\\s*INT\\)",
      "public\\.complete_device_deletion_task\\(UUID,\\s*TEXT,\\s*TEXT,\\s*TEXT\\)",
      "public\\.release_device_deletion_task\\(UUID,\\s*TEXT,\\s*TEXT,\\s*TEXT\\)",
      "public\\.register_or_heartbeat_device\\(TEXT,\\s*TEXT,\\s*TEXT\\)",
    ];
    for (const sig of authComplianceFns) {
      expect(cleanMigration).toMatch(
        new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+${sig}\\s+FROM\\s+PUBLIC,\\s*anon\\s*;`, "i"),
      );
      expect(cleanMigration).toMatch(
        new RegExp(
          `GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+${sig}\\s+TO\\s+authenticated,\\s*service_role\\s*;`,
          "i",
        ),
      );
    }

    // register_or_heartbeat_device guards auth.uid() IS NULL
    const heartbeatFn = findFunction(migrationFns, "register_or_heartbeat_device");
    expect(heartbeatFn.body).toMatch(/IF\s+auth\.uid\(\)\s+IS\s+NULL\s+THEN/i);
    expect(heartbeatFn.body).toMatch(/extensions\.digest\(/i);

    // claim_device_deletion_tasks qualifies extensions.gen_random_bytes
    const claimFn = findFunction(migrationFns, "claim_device_deletion_tasks");
    expect(claimFn.body).toMatch(/extensions\.gen_random_bytes\(/i);
    expect(claimFn.body).toMatch(/extensions\.digest\(/i);

    // Explicit least-privilege grants on the 3 Meta tables
    expect(cleanMigration).toContain(
      "REVOKE ALL ON TABLE public.meta_data_deletion_requests FROM PUBLIC, anon, authenticated;",
    );
    expect(cleanMigration).toContain(
      "GRANT ALL ON TABLE public.meta_data_deletion_requests TO service_role;",
    );
    expect(cleanMigration).not.toMatch(
      /GRANT\s+[^;]*ON\s+TABLE\s+public\.meta_data_deletion_requests\s+TO\s+[^;]*(?:anon|authenticated)/i,
    );

    expect(cleanMigration).toContain(
      "REVOKE ALL ON TABLE public.meta_tenant_pages FROM PUBLIC, anon, authenticated;",
    );
    expect(cleanMigration).toContain(
      "GRANT SELECT ON TABLE public.meta_tenant_pages TO authenticated;",
    );
    expect(cleanMigration).toContain(
      "GRANT ALL ON TABLE public.meta_tenant_pages TO service_role;",
    );

    expect(cleanMigration).toContain(
      "REVOKE ALL ON TABLE public.meta_user_page_interactions FROM PUBLIC, anon, authenticated;",
    );
    expect(cleanMigration).toContain(
      "GRANT SELECT ON TABLE public.meta_user_page_interactions TO authenticated;",
    );
    expect(cleanMigration).toContain(
      "GRANT ALL ON TABLE public.meta_user_page_interactions TO service_role;",
    );
  });
});
