import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildPayosCanonicalQuery,
  computePayosSignature,
  constantTimeEqualBytes,
  constantTimeEqualStrings,
  extractSepayOrderCode,
  parseSepayWebhookPayload,
  verifyPayosSignature,
  verifySepayApiKey,
} from "../functions/_shared/payment-webhook-auth.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const MIGRATION_PATH = resolve(
  REPO_ROOT,
  "supabase/migrations/20270102000001_harden_license_and_meta_rls.sql",
);
const SCHEMA_PATH = resolve(REPO_ROOT, "docs/supabase_schema.sql");
const CONFIG_TOML_PATH = resolve(REPO_ROOT, "supabase/config.toml");
const META_WEBHOOK_PATH = resolve(REPO_ROOT, "supabase/functions/meta-webhook/index.ts");
const SEPAY_WEBHOOK_PATH = resolve(REPO_ROOT, "supabase/functions/sepay-webhook/index.ts");
const PAYOS_WEBHOOK_PATH = resolve(REPO_ROOT, "supabase/functions/payos-webhook/index.ts");
const PAYOS_GUIDE_PATH = resolve(REPO_ROOT, "docs/payos_webhook_guide.md");
const SEPAY_GUIDE_PATH = resolve(REPO_ROOT, "docs/sepay_webhook_guide.md");

const migrationSql = readFileSync(MIGRATION_PATH, "utf8");
const schemaSql = readFileSync(SCHEMA_PATH, "utf8");
const configToml = readFileSync(CONFIG_TOML_PATH, "utf8");
const metaWebhookTs = readFileSync(META_WEBHOOK_PATH, "utf8");
const sepayWebhookTs = readFileSync(SEPAY_WEBHOOK_PATH, "utf8");
const payosWebhookTs = readFileSync(PAYOS_WEBHOOK_PATH, "utf8");
const payosGuideMd = readFileSync(PAYOS_GUIDE_PATH, "utf8");
const sepayGuideMd = readFileSync(SEPAY_GUIDE_PATH, "utf8");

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

describe("Static SQL security audit (migration & docs/supabase_schema.sql)", () => {
  for (const [label, sql] of [
    ["migration 20270102000001_harden_license_and_meta_rls.sql", migrationSql],
    ["docs/supabase_schema.sql", schemaSql],
  ] as const) {
    describe(label, () => {
      const cleanSql = stripSqlComments(sql);
      const functions = extractSqlFunctions(cleanSql);

      test("every SECURITY DEFINER function sets search_path = '' and qualifies pgcrypto calls", () => {
        const secDefFns = functions.filter((f) =>
          /\bSECURITY\s+DEFINER\b/i.test(f.headerAndTail),
        );
        expect(secDefFns.length).toBeGreaterThanOrEqual(6);

        for (const fn of secDefFns) {
          expect(fn.headerAndTail).toMatch(/\bSET\s+search_path\s*=\s*''/i);
          // No unqualified pgcrypto digest(...) or gen_random_bytes(...) calls
          expect(fn.body).not.toMatch(/(?<!extensions\.)\bdigest\s*\(/i);
          expect(fn.body).not.toMatch(/(?<!extensions\.)\bgen_random_bytes\s*\(/i);
        }
      });

      test("no GRANT EXECUTE to anon on payment, device, or compliance RPCs", () => {
        expect(cleanSql).not.toMatch(
          /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+[^;]*\bTO\s+[^;]*\banon\b/i,
        );
      });

      test("payment webhook RPCs are service_role-only", () => {
        const serviceOnlyFns = [
          "public\\.process_payment_webhook\\(BIGINT,\\s*NUMERIC,\\s*VARCHAR\\)",
          "public\\.payos_webhook_receiver\\(TEXT,\\s*TEXT,\\s*BOOLEAN,\\s*JSON,\\s*TEXT\\)",
          "public\\.sepay_webhook_receiver\\(BIGINT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*TEXT,\\s*NUMERIC,\\s*NUMERIC,\\s*TEXT\\)",
        ];
        for (const sig of serviceOnlyFns) {
          expect(cleanSql).toMatch(
            new RegExp(
              `REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+${sig}\\s+FROM\\s+PUBLIC,\\s*anon,\\s*authenticated\\s*;`,
              "i",
            ),
          );
          expect(cleanSql).toMatch(
            new RegExp(
              `GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+${sig}\\s+TO\\s+service_role\\s*;`,
              "i",
            ),
          );
        }
      });

      test("process_payment_webhook enforces row locks, pending state, amount >= v_tx.amount, and paid_at", () => {
        const fn = findFunction(functions, "process_payment_webhook");
        expect(fn.body).toMatch(
          /FROM\s+public\.payment_transactions[\s\S]*WHERE\s+order_code\s*=\s*p_order_code[\s\S]*FOR\s+UPDATE/i,
        );
        expect(fn.body).toMatch(/v_tx\.status\s*=\s*'completed'/i);
        expect(fn.body).toMatch(/v_tx\.status\s*(?:<>|!=)\s*'pending'/i);
        expect(fn.body).toMatch(/p_amount\s+IS\s+NOT\s+NULL\s+AND\s+p_amount\s*>=\s*v_tx\.amount/i);
        expect(fn.body).toMatch(/paid_at\s*=\s*NOW\(\)/i);
        expect(fn.body).toMatch(
          /INSERT\s+INTO\s+public\.subscriptions[\s\S]*ON\s+CONFLICT\s*\(user_id\)\s*DO\s+NOTHING/i,
        );
        expect(fn.body).toMatch(
          /FROM\s+public\.subscriptions[\s\S]*WHERE\s+user_id\s*=\s*v_tx\.user_id[\s\S]*FOR\s+UPDATE/i,
        );
      });

      test("payment_transactions columns, RLS INSERT policy, and BEFORE INSERT integrity trigger are enforced", () => {
        expect(cleanSql).toMatch(
          /ALTER\s+TABLE\s+public\.payment_transactions[\s\S]*ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+paid_at\s+TIMESTAMPTZ/i,
        );
        expect(cleanSql).toMatch(
          /ALTER\s+TABLE\s+public\.payment_transactions[\s\S]*ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+provider_tx_id\s+TEXT/i,
        );
        expect(cleanSql).toMatch(
          /CREATE\s+POLICY\s+"Users can insert their own transactions"\s+ON\s+public\.payment_transactions\s+FOR\s+INSERT[\s\S]*WITH\s+CHECK\s*\(\s*auth\.uid\(\)\s*=\s*user_id\s+AND\s+status\s*=\s*'pending'\s*\)/i,
        );
        expect(cleanSql).toMatch(
          /REVOKE\s+UPDATE,\s*DELETE\s+ON\s+TABLE\s+public\.payment_transactions\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i,
        );
        expect(cleanSql).toMatch(
          /CREATE\s+TRIGGER\s+trg_enforce_payment_transaction_integrity\s+BEFORE\s+INSERT\s+ON\s+public\.payment_transactions\s+FOR\s+EACH\s+ROW\s+EXECUTE\s+FUNCTION\s+public\.enforce_payment_transaction_integrity\(\)/i,
        );

        const trigFn = findFunction(functions, "enforce_payment_transaction_integrity");
        expect(trigFn.body).toMatch(/auth\.role\(\)\s+IS\s+DISTINCT\s+FROM\s+'service_role'/i);
        expect(trigFn.body).toMatch(/IF\s+auth\.uid\(\)\s+IS\s+NULL\s+THEN/i);
        expect(trigFn.body).toMatch(/NEW\.user_id\s*:=\s*auth\.uid\(\)/i);
        expect(trigFn.body).toMatch(/NEW\.status\s*:=\s*'pending'/i);
        expect(trigFn.body).toMatch(/NEW\.paid_at\s*:=\s*NULL/i);
        expect(trigFn.body).toMatch(/NEW\.provider_tx_id\s*:=\s*NULL/i);
        expect(trigFn.body).toMatch(/NEW\.provider\s+NOT\s+IN\s*\(\s*'sepay'\s*,\s*'payos'\s*\)/i);
        expect(trigFn.body).toMatch(/NEW\.qr_code_url\s*!~\s*'\^https:\/\/'/i);
        expect(trigFn.body).toMatch(/NEW\.payment_url\s*!~\s*'\^https:\/\/'/i);
        expect(trigFn.body).toMatch(/FROM\s+public\.subscription_plans[\s\S]*is_active\s*=\s*TRUE/i);
        expect(trigFn.body).toMatch(/NEW\.amount\s*:=\s*v_plan\.price/i);
        expect(trigFn.body).toMatch(/NEW\.duration_days\s*:=\s*v_plan\.duration_days/i);
      });

      test("user_devices has no INSERT policy and check_or_register_device serializes on subscriptions FOR UPDATE", () => {
        expect(cleanSql).toMatch(
          /DROP\s+POLICY\s+IF\s+EXISTS\s+"Users can insert their own devices"\s+ON\s+public\.user_devices/i,
        );
        expect(cleanSql).not.toMatch(
          /CREATE\s+POLICY\s+[^;]+ON\s+(?:public\.)?user_devices\s+FOR\s+INSERT/i,
        );
        expect(cleanSql).toMatch(
          /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.user_devices\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i,
        );
        expect(cleanSql).toMatch(
          /GRANT\s+SELECT,\s*DELETE\s+ON\s+TABLE\s+public\.user_devices\s+TO\s+authenticated/i,
        );

        const deviceFn = findFunction(functions, "check_or_register_device");
        expect(deviceFn.body).toMatch(
          /INSERT\s+INTO\s+public\.subscriptions[\s\S]*ON\s+CONFLICT\s*\(user_id\)\s*DO\s+NOTHING/i,
        );
        expect(deviceFn.body).toMatch(
          /FROM\s+public\.subscriptions[\s\S]*WHERE\s+user_id\s*=\s*v_user_id[\s\S]*FOR\s+UPDATE/i,
        );
        expect(cleanSql).toMatch(
          /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.check_or_register_device\(VARCHAR,\s*VARCHAR,\s*VARCHAR\)\s+FROM\s+PUBLIC,\s*anon/i,
        );
        expect(cleanSql).toMatch(
          /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.check_or_register_device\(VARCHAR,\s*VARCHAR,\s*VARCHAR\)\s+TO\s+authenticated,\s*service_role/i,
        );
      });

      test("least-privilege table grants on core license tables", () => {
        const expectedCoreTables: Array<[string, string]> = [
          ["public.subscriptions", "GRANT SELECT ON TABLE public.subscriptions TO authenticated"],
          [
            "public.subscription_plans",
            "GRANT SELECT ON TABLE public.subscription_plans TO anon, authenticated",
          ],
          ["public.user_devices", "GRANT SELECT, DELETE ON TABLE public.user_devices TO authenticated"],
          [
            "public.payment_transactions",
            "GRANT SELECT, INSERT ON TABLE public.payment_transactions TO authenticated",
          ],
        ];
        for (const [table, grantStmt] of expectedCoreTables) {
          expect(cleanSql).toContain(
            `REVOKE ALL ON TABLE ${table} FROM PUBLIC, anon, authenticated;`,
          );
          expect(cleanSql).toContain(`${grantStmt};`);
          expect(cleanSql).toContain(`GRANT ALL ON TABLE ${table} TO service_role;`);
        }
      });
    });
  }

  test("migration locks down Meta compliance RPCs and all 7 tables", () => {
    const cleanMigration = stripSqlComments(migrationSql);
    const migrationFns = extractSqlFunctions(cleanMigration);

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

describe("Payment webhook auth helpers (_shared/payment-webhook-auth.ts)", () => {
  test("constantTimeEqualBytes & constantTimeEqualStrings handle equality, diffs, and different lengths", async () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 4]);
    const c = new Uint8Array([1, 2, 3, 5]);
    const d = new Uint8Array([1, 2, 3]);
    expect(constantTimeEqualBytes(a, b)).toBe(true);
    expect(constantTimeEqualBytes(a, c)).toBe(false);
    expect(constantTimeEqualBytes(a, d)).toBe(false);
    expect(constantTimeEqualBytes(new Uint8Array(), new Uint8Array())).toBe(true);

    expect(await constantTimeEqualStrings("secret-token-123", "secret-token-123")).toBe(true);
    expect(await constantTimeEqualStrings("secret-token-123", "secret-token-124")).toBe(false);
    expect(await constantTimeEqualStrings("secret-token-123", "short")).toBe(false);
    expect(await constantTimeEqualStrings("", "")).toBe(true);
    expect(await constantTimeEqualStrings("khóa-bí-mật", "khóa-bí-mật")).toBe(true);
    expect(await constantTimeEqualStrings("khóa-bí-mật", "khóa-bí-mất")).toBe(false);
  });

  test("verifySepayApiKey validates scheme, token case sensitivity, length mismatches, and missing config", async () => {
    const secret = "SePay_Test_Key_AbC123456";
    expect(await verifySepayApiKey(`Apikey ${secret}`, secret)).toBe(true);
    expect(await verifySepayApiKey(`apikey ${secret}`, secret)).toBe(true);
    expect(await verifySepayApiKey(`APIKEY   ${secret}  `, secret)).toBe(true);

    // Wrong case in token itself must fail
    expect(await verifySepayApiKey(`Apikey ${secret.toLowerCase()}`, secret)).toBe(false);
    // Wrong token, different length, prefix/suffix truncation
    expect(await verifySepayApiKey("Apikey wrong-key", secret)).toBe(false);
    expect(await verifySepayApiKey(`Apikey ${secret}x`, secret)).toBe(false);
    expect(await verifySepayApiKey(`Apikey ${secret.slice(0, -1)}`, secret)).toBe(false);
    // Wrong auth scheme or malformed header
    expect(await verifySepayApiKey(`Bearer ${secret}`, secret)).toBe(false);
    expect(await verifySepayApiKey(secret, secret)).toBe(false);
    expect(await verifySepayApiKey("Apikey ", secret)).toBe(false);
    expect(await verifySepayApiKey(`Apikey ${secret} extra`, secret)).toBe(false);
    expect(await verifySepayApiKey(null, secret)).toBe(false);
    expect(await verifySepayApiKey("", secret)).toBe(false);
    // Missing server secret fails closed
    expect(await verifySepayApiKey(`Apikey ${secret}`, "")).toBe(false);
    expect(await verifySepayApiKey(`Apikey ${secret}`, "   ")).toBe(false);
  });

  test("extractSepayOrderCode & parseSepayWebhookPayload parse valid payloads and reject invalid ones", () => {
    expect(extractSepayOrderCode({ content: "RS SEVQR TKPRS 442368189" })).toBe(442368189);
    expect(extractSepayOrderCode({ content: "SEVN442368189" })).toBe(442368189);
    expect(extractSepayOrderCode({ code: "123456" })).toBe(123456);
    expect(extractSepayOrderCode({ code: "SEVN442368189", description: "Bank ref 100000" })).toBe(442368189);
    expect(extractSepayOrderCode({ description: "order 123456789012 paid" })).toBe(123456789012);

    // Reject <6 digits or >12 digits
    expect(extractSepayOrderCode({ content: "short 12345" })).toBeNull();
    expect(extractSepayOrderCode({ content: "too long 1234567890123" })).toBeNull();
    expect(extractSepayOrderCode({})).toBeNull();

    // Valid incoming payment
    expect(
      parseSepayWebhookPayload({
        transferType: "in",
        transferAmount: 199000,
        content: "RS 442368189",
      }),
    ).toEqual({ status: "valid", orderCode: 442368189, amount: 199000 });

    // Numeric string amount is supported
    expect(
      parseSepayWebhookPayload({
        transferType: "in",
        transferAmount: "499000",
        code: "SEVN987654321",
      }),
    ).toEqual({ status: "valid", orderCode: 987654321, amount: 499000 });

    // Outgoing transfer is ignored
    expect(
      parseSepayWebhookPayload({
        transferType: "out",
        transferAmount: 199000,
        content: "RS 442368189",
      }),
    ).toEqual({ status: "ignored_outgoing" });

    // Missing or invalid transferType is rejected
    expect(
      parseSepayWebhookPayload({
        transferAmount: 199000,
        content: "RS 442368189",
      }),
    ).toEqual({ status: "invalid", reason: "invalid_transfer_type" });

    // Zero, negative, NaN, Infinity, or missing amounts are rejected
    for (const badAmount of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, "", null, undefined]) {
      expect(
        parseSepayWebhookPayload({
          transferType: "in",
          transferAmount: badAmount,
          content: "RS 442368189",
        }),
      ).toEqual({ status: "invalid", reason: "invalid_transfer_amount" });
    }

    // Missing order code is rejected
    expect(
      parseSepayWebhookPayload({
        transferType: "in",
        transferAmount: 199000,
        content: "no digits here",
      }),
    ).toEqual({ status: "invalid", reason: "missing_order_code" });

    // Non-object payload
    expect(parseSepayWebhookPayload(null)).toEqual({
      status: "invalid",
      reason: "invalid_payload",
    });
    expect(parseSepayWebhookPayload([])).toEqual({
      status: "invalid",
      reason: "invalid_payload",
    });
  });

  test("PayOS canonicalization and HMAC-SHA256 verification handle sorting, nulls, nested objects, and tampering", async () => {
    const checksumKey = "payos_test_checksum_key_sample_01";

    const dataUnsorted = {
      orderCode: 442368189,
      amount: 199000,
      description: "PRO plan",
      counterAccountName: null,
      counterAccountNumber: undefined,
      virtualAccountName: "null",
      virtualAccountNumber: "undefined",
      metadata: { z: 1, a: 2, nested: { b: true, a: false } },
      items: [
        { qty: 1, name: "PRO" },
        { price: 199000, id: "pro" },
      ],
    };

    const canonical = buildPayosCanonicalQuery(dataUnsorted);
    expect(canonical).toBe(
      'amount=199000&counterAccountName=&counterAccountNumber=&description=PRO plan&items=[{"name":"PRO","qty":1},{"id":"pro","price":199000}]&metadata={"a":2,"nested":{"a":false,"b":true},"z":1}&orderCode=442368189&virtualAccountName=&virtualAccountNumber=',
    );

    const sig = await computePayosSignature(dataUnsorted, checksumKey);
    expect(sig).toMatch(/^[0-9a-f]{64}$/);

    // Same fields in a different insertion order produce the exact same signature
    const dataReordered = {
      items: [
        { name: "PRO", qty: 1 },
        { id: "pro", price: 199000 },
      ],
      virtualAccountNumber: "",
      virtualAccountName: "",
      counterAccountNumber: "",
      counterAccountName: "",
      metadata: { nested: { a: false, b: true }, a: 2, z: 1 },
      description: "PRO plan",
      amount: 199000,
      orderCode: 442368189,
    };
    expect(await computePayosSignature(dataReordered, checksumKey)).toBe(sig);

    // Valid signature passes (both lowercase and uppercase hex)
    expect(
      await verifyPayosSignature({ code: "00", success: true, data: dataUnsorted, signature: sig }, checksumKey),
    ).toBe(true);
    expect(
      await verifyPayosSignature(
        { code: "00", success: true, data: dataUnsorted, signature: sig.toUpperCase() },
        checksumKey,
      ),
    ).toBe(true);

    // Tampering with amount or orderCode fails
    expect(
      await verifyPayosSignature(
        { code: "00", success: true, data: { ...dataUnsorted, amount: 0 }, signature: sig },
        checksumKey,
      ),
    ).toBe(false);
    expect(
      await verifyPayosSignature(
        { code: "00", success: true, data: { ...dataUnsorted, orderCode: 442368190 }, signature: sig },
        checksumKey,
      ),
    ).toBe(false);

    // Wrong checksum key fails
    expect(
      await verifyPayosSignature({ code: "00", data: dataUnsorted, signature: sig }, "other-key"),
    ).toBe(false);
    // Empty checksum key fails closed
    expect(
      await verifyPayosSignature({ code: "00", data: dataUnsorted, signature: sig }, ""),
    ).toBe(false);
    // Invalid signature formats fail
    expect(
      await verifyPayosSignature({ code: "00", data: dataUnsorted, signature: sig.slice(0, 62) }, checksumKey),
    ).toBe(false);
    expect(
      await verifyPayosSignature({ code: "00", data: dataUnsorted, signature: "g".repeat(64) }, checksumKey),
    ).toBe(false);
    expect(
      await verifyPayosSignature({ code: "00", data: dataUnsorted }, checksumKey),
    ).toBe(false);
    expect(
      await verifyPayosSignature({ code: "00", data: null, signature: sig }, checksumKey),
    ).toBe(false);
  });
});

describe("Edge Functions, config.toml, and webhook docs security audit", () => {
  test("meta-webhook removes global Realtime broadcast and keeps tenant-isolated DB ingestion", () => {
    expect(metaWebhookTs).not.toContain("meta-realtime-channel");
    expect(metaWebhookTs).not.toContain("/realtime/v1/api/broadcast");
    expect(metaWebhookTs).toContain('rpc("ingest_meta_webhook_batch"');
  });

  test("sepay-webhook and payos-webhook enforce method, size bound, fail-closed env, and 500 on RPC error", () => {
    for (const src of [sepayWebhookTs, payosWebhookTs]) {
      expect(src).toContain("MAX_BODY_BYTES = 1_048_576");
      expect(src).toContain('req.method !== "POST"');
      expect(src).toContain("413");
      expect(src).toContain("401");
      expect(src).toContain("500");
      expect(src).toContain('"process_payment_webhook"');
    }
    expect(sepayWebhookTs).toContain("SEPAY_WEBHOOK_API_KEY");
    expect(sepayWebhookTs).toContain("verifySepayApiKey");
    expect(payosWebhookTs).toContain("PAYOS_CHECKSUM_KEY");
    expect(payosWebhookTs).toContain("verifyPayosSignature");
  });

  test("supabase/config.toml sets verify_jwt = false for all signature/API-key verified webhook functions", () => {
    const requiredFunctions = [
      "meta-webhook",
      "meta-oauth",
      "meta-data-deletion",
      "sepay-webhook",
      "payos-webhook",
    ];
    for (const fn of requiredFunctions) {
      const escaped = fn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(configToml).toMatch(
        new RegExp(`\\[functions\\.${escaped}\\]\\s*\\nverify_jwt\\s*=\\s*false\\b`),
      );
    }
  });

  test("webhook documentation does not instruct granting EXECUTE to anon", () => {
    expect(payosGuideMd).not.toMatch(/GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+[^`]*\bTO\s+anon\b/i);
    expect(sepayGuideMd).not.toMatch(/GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+[^`]*\bTO\s+anon\b/i);
    expect(payosGuideMd).toContain("PAYOS_CHECKSUM_KEY");
    expect(sepayGuideMd).toContain("SEPAY_WEBHOOK_API_KEY");
  });
});
