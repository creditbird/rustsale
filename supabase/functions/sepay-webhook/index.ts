// Supabase Edge Function: /sepay-webhook
// Verifies SePay `Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>` in constant time,
// validates incoming transfer fields, and invokes service-role-only
// `public.process_payment_webhook`.
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.8";
import {
  parseSepayWebhookPayload,
  verifySepayApiKey,
} from "../_shared/payment-webhook-auth.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const SEPAY_WEBHOOK_API_KEY = Deno.env.get("SEPAY_WEBHOOK_API_KEY") ?? "";

const MAX_BODY_BYTES = 1_048_576;

let supabaseAdmin: ReturnType<typeof createClient> | null = null;

function logStructured(fields: Record<string, unknown>): void {
  // Redacted by construction: never log secrets, Authorization headers, or raw payloads.
  console.log(JSON.stringify({ fn: "sepay-webhook", ...fields }));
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
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SEPAY_WEBHOOK_API_KEY) {
    logStructured({ event: "server_misconfigured" });
    return jsonResponse({ success: false, error: "Server configuration error" }, 500);
  }

  if (req.method !== "POST") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  const isAuthorized = await verifySepayApiKey(
    req.headers.get("authorization"),
    SEPAY_WEBHOOK_API_KEY,
  );
  if (!isAuthorized) {
    logStructured({ event: "auth_rejected" });
    return jsonResponse({ success: false, error: "Unauthorized" }, 401);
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

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(rawBodyBytes));
  } catch {
    logStructured({ event: "invalid_json" });
    return jsonResponse({ success: false, error: "Invalid JSON" }, 400);
  }

  const parsed = parseSepayWebhookPayload(payload);
  if (parsed.status === "ignored_outgoing") {
    logStructured({ event: "ignored_outgoing" });
    return jsonResponse({ success: true, reason: "ignored_outgoing" }, 200);
  }

  if (parsed.status === "invalid") {
    logStructured({ event: "payload_rejected", reason: parsed.reason });
    return jsonResponse({ success: false, reason: parsed.reason }, 400);
  }

  if (!supabaseAdmin) {
    supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  }

  const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc(
    "process_payment_webhook",
    {
      p_order_code: parsed.orderCode,
      p_amount: parsed.amount,
      p_status: "PAID",
    },
  );

  if (rpcError) {
    logStructured({ event: "rpc_failed", code: rpcError.code ?? null });
    // Return 500 so SePay retries delivery instead of silently dropping payment confirmation.
    return jsonResponse({ success: false, error: "Payment processing failed" }, 500);
  }

  logStructured({ event: "payment_processed", order_code: parsed.orderCode });
  return jsonResponse({ success: true, result: rpcData }, 200);
});
