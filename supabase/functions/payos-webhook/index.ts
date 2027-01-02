// Supabase Edge Function: /payos-webhook
// Verifies PayOS HMAC-SHA256 signature over canonical `payload.data` before any
// processing, handles signed dashboard test pings, and invokes service-role-only
// `public.process_payment_webhook`.
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.8";
import { verifyPayosSignature } from "../_shared/payment-webhook-auth.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const PAYOS_CHECKSUM_KEY = Deno.env.get("PAYOS_CHECKSUM_KEY") ?? "";

const MAX_BODY_BYTES = 1_048_576;

let supabaseAdmin: ReturnType<typeof createClient> | null = null;

function logStructured(fields: Record<string, unknown>): void {
  // Redacted by construction: never log checksum keys, signatures, or raw payloads.
  console.log(JSON.stringify({ fn: "payos-webhook", ...fields }));
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

serve(async (req: Request) => {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !PAYOS_CHECKSUM_KEY) {
    logStructured({ event: "server_misconfigured" });
    return jsonResponse({ success: false, error: "Server configuration error" }, 500);
  }

  if (req.method !== "POST") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  const declaredLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    logStructured({ event: "body_too_large", declared_length: declaredLength });
    return jsonResponse({ success: false, error: "Payload too large" }, 413);
  }

  const rawBodyBytes = new Uint8Array(await req.arrayBuffer());
  if (rawBodyBytes.byteLength > MAX_BODY_BYTES) {
    logStructured({ event: "body_too_large", actual_length: rawBodyBytes.byteLength });
    return jsonResponse({ success: false, error: "Payload too large" }, 413);
  }

  let payload: Record<string, unknown>;
  try {
    const decoded = JSON.parse(new TextDecoder().decode(rawBodyBytes));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      return jsonResponse({ success: false, error: "Invalid JSON payload" }, 400);
    }
    payload = decoded as Record<string, unknown>;
  } catch {
    logStructured({ event: "invalid_json" });
    return jsonResponse({ success: false, error: "Invalid JSON" }, 400);
  }

  // Always verify PayOS HMAC-SHA256 checksum before processing any field (including test pings).
  const isValidSignature = await verifyPayosSignature(payload, PAYOS_CHECKSUM_KEY);
  if (!isValidSignature) {
    logStructured({ event: "signature_rejected" });
    return jsonResponse({ success: false, error: "Invalid signature" }, 401);
  }

  const data = payload.data as Record<string, unknown>;

  // Signed test ping without an orderCode succeeds cleanly without invoking DB RPC.
  if (
    data.orderCode === undefined ||
    data.orderCode === null ||
    data.orderCode === "" ||
    Number(data.orderCode) === 0
  ) {
    logStructured({ event: "test_ping_verified" });
    return jsonResponse({ success: true, reason: "webhook_test_ok" }, 200);
  }

  const orderCode = Number(data.orderCode);
  if (!Number.isSafeInteger(orderCode) || orderCode <= 0) {
    logStructured({ event: "invalid_order_code" });
    return jsonResponse({ success: false, error: "Invalid orderCode" }, 400);
  }

  const amount = Number(data.amount ?? 0);
  if (!Number.isFinite(amount) || amount < 0) {
    logStructured({ event: "invalid_amount" });
    return jsonResponse({ success: false, error: "Invalid amount" }, 400);
  }

  const payCode = typeof data.code === "string"
    ? data.code
    : typeof payload.code === "string"
      ? payload.code
      : "";
  const isPaid = payload.success === false
    ? false
    : payCode === "00" || payload.success === true;

  if (!supabaseAdmin) {
    supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  }

  const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc(
    "process_payment_webhook",
    {
      p_order_code: orderCode,
      p_amount: amount,
      p_status: isPaid ? "PAID" : "FAILED",
    },
  );

  if (rpcError) {
    logStructured({ event: "rpc_failed", code: rpcError.code ?? null });
    // Return 500 so PayOS retries delivery instead of dropping payment confirmation.
    return jsonResponse({ success: false, error: "Payment processing failed" }, 500);
  }

  logStructured({ event: "payment_processed", order_code: orderCode, paid: isPaid });
  return jsonResponse({ success: true, result: rpcData }, 200);
});
