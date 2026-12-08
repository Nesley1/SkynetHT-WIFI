import { createServer } from "node:http";
import { isIP } from "node:net";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { disconnectHotspotDevice, getRouterStatus, isRouterConfigured } from "./router.js";

const PORT = Number(process.env.PORT || 10000);
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "https://skynetht-wifi.vercel.app";
// Capacitor serves the bundled native app from localhost/custom app schemes.
const ALLOWED_ORIGINS = new Set([
  ALLOWED_ORIGIN,
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
]);
// Automatic Tranzak checkout, webhooks, and reconciliation stay gated until the hotspot is verified.
const WIFI_PAYMENTS_ENABLED = process.env.WIFI_PAYMENTS_ENABLED === "true";
const TRANZAK_API_URL = "https://api.tranzak.co/api/gateway/v1";
const MIKROTIK_HOTSPOT_WEBHOOK_SECRET = process.env.MIKROTIK_HOTSPOT_WEBHOOK_SECRET || "";

const supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  : null;


function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const chain = Array.isArray(forwarded) ? forwarded.join(",") : String(forwarded || "");
  // The hosting proxy appends the client address; use the final hop, not a client-supplied first value.
  return chain.split(",").map((part) => part.trim()).filter(Boolean).at(-1)
    || req.socket.remoteAddress
    || "unknown";
}

async function checkRateLimit(req, bucket, limit, windowMs) {
  if (!supabase) return { allowed: false, unavailable: true, retryAfter: 1 };
  const keyHash = createHash("sha256")
    .update(`${bucket}:${getClientIp(req)}`, "utf8")
    .digest("hex");
  try {
    const { data, error } = await supabase.rpc("consume_api_rate_limit", {
      p_key_hash: keyHash,
      p_limit: limit,
      p_window_seconds: Math.max(1, Math.ceil(windowMs / 1000)),
    });
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    if (!result || typeof result.allowed !== "boolean") {
      throw new Error("INVALID_RATE_LIMIT_RESPONSE");
    }
    return {
      allowed: result.allowed,
      retryAfter: Math.max(1, Number(result.retry_after) || 1),
    };
  } catch (error) {
    console.error("Persistent rate limit unavailable:", error?.message || error);
    return { allowed: false, unavailable: true, retryAfter: 1 };
  }
}

function send(res, status, data, origin) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Strict-Transport-Security": "max-age=31536000",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    ...(origin ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin" } : {}),
  });
  res.end(JSON.stringify(data));
}

async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new Error("Request body too large");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function readBody(req, maxBytes = 16_384) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > maxBytes) throw new Error("Request body too large");
  }
  return raw ? JSON.parse(raw) : {};
}

function ticketPlanPrefix(plan) {
  const seconds = Number(plan?.duration_seconds);
  if (Number.isSafeInteger(seconds) && seconds > 0) {
    if (seconds % 86400 === 0) return `Sky-${seconds / 86400}D`;
    if (seconds % 3600 === 0) return `Sky-${seconds / 3600}h`;
    if (seconds % 60 === 0) return `Sky-${seconds / 60}m`;
  }

  const code = String(plan?.code || "").trim().replace(/[^a-zA-Z0-9]/g, "");
  const name = String(plan?.name || "").trim().replace(/[^a-zA-Z0-9]/g, "");
  return `Sky-${code || name || "WiFi"}`;
}

function createTicketCode(plan) {
  const suffix = randomBytes(6).toString("hex").toUpperCase();
  return `${ticketPlanPrefix(plan)}-${suffix.slice(0, 6)}-${suffix.slice(6)}`;
}

async function requireUser(req, res, origin, admin = false) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!token || !supabase) {
    send(res, token ? 503 : 401, { error: token ? "API_NOT_CONFIGURED" : "UNAUTHORIZED" }, origin);
    return null;
  }
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) {
    send(res, 401, { error: "INVALID_SESSION" }, origin);
    return null;
  }
  if (admin) {
    const { data: profile, error: profileError } = await supabase
      .from("profiles").select("role").eq("id", user.id).maybeSingle();
    if (profileError || profile?.role !== "admin") {
      send(res, 403, { error: "ADMIN_REQUIRED" }, origin);
      return null;
    }
  }
  return user;
}

async function recordAdminAction(user, action, entityType, entityId = null, details = {}) {
  const { error } = await supabase.from("admin_audit_logs").insert({
    actor_id: user.id,
    action,
    entity_type: entityType,
    entity_id: entityId == null ? null : String(entityId),
    details,
  });
  if (error) throw error;
}

async function createCustomerNotifications(userIds, { title, message, kind }) {
  const ids = [...new Set((userIds || []).filter((id) => typeof id === "string" && id))];
  if (!ids.length) return;
  const rows = ids.map((user_id) => ({ user_id, title, message, kind }));
  for (let offset = 0; offset < rows.length; offset += 500) {
    const { error } = await supabase.from("customer_notifications").insert(rows.slice(offset, offset + 500));
    if (error) throw error;
  }
}

async function notifyAllCustomers({ title, message, kind }, { excludeUsers = [] } = {}) {
  const { data, error } = await supabase.from("profiles").select("id").neq("role", "admin");
  if (error) throw error;
  const excluded = new Set(excludeUsers);
  await createCustomerNotifications((data || []).map((profile) => profile.id).filter((id) => !excluded.has(id)), { title, message, kind });
}

async function finalizeTranzakPayment(payment, providerPayment) {
  const transactionId = String(providerPayment?.transaction_id || "");
  const reference = String(providerPayment?.reference || "");
  const providerData = payment?.provider_payload || {};
  const amount = Number(providerPayment?.amount);
  const currency = String(providerPayment?.currency || "");
  const method = String(providerPayment?.payment_method || "");
  if (!payment || providerData.provider !== "tranzak"
      || transactionId !== String(payment.provider_reference || "")
      || reference !== String(payment.id)
      || !Number.isFinite(amount)
      || Math.round(amount * 100) !== Math.round(Number(providerData.amount) * 100)
      || currency !== String(providerData.currency)
      || method !== String(providerData.payment_method)) {
    throw new Error("TRANZAK_PAYMENT_MISMATCH");
  }

  if (providerPayment.status === "failed") {
    if (payment.status === "pending") {
      const { error } = await supabase.from("payments")
        .update({ status: "rejected", verified_at: new Date().toISOString(), updated_at: new Date().toISOString(),
          provider_payload: { ...providerData, final_status: "failed", failure_reason: providerPayment.failure_reason || null } })
        .eq("id", payment.id).eq("status", "pending");
      if (error) throw error;
    }
    return { status: payment.status === "confirmed" ? "confirmed" : "rejected" };
  }

  if (providerPayment.status !== "completed") return { status: payment.status };
  const ticketCode = createTicketCode(payment.wifi_plans);
  const codeHash = createHash("sha256").update(ticketCode, "utf8").digest("hex");
  const { data: result, error } = await supabase.rpc("tranzak_confirm_wifi_payment", {
    p_payment_id: payment.id,
    p_transaction_id: transactionId,
    p_amount: amount,
    p_currency: currency,
    p_payment_method: method,
    p_code_hash: codeHash,
    p_router_username: ticketCode,
  });
  if (error) throw error;
  return { status: "confirmed", result: result?.result || "confirmed" };
}

const server = createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    send(res, 403, { error: "ORIGIN_NOT_ALLOWED" });
    return;
  }
  const responseOrigin = origin && ALLOWED_ORIGINS.has(origin) ? origin : ALLOWED_ORIGIN;
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": responseOrigin,
      "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,Authorization",
      "Access-Control-Max-Age": "86400",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Strict-Transport-Security": "max-age=31536000",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      Vary: "Origin",
    });
    res.end();
    return;
  }

  try {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname !== "/health") {
      let bucket = "api";
      let limit = 300;
      let windowMs = 15 * 60 * 1000;
      if (url.pathname === "/router/hotspot-login") {
        bucket = "hotspot-login";
        limit = 1200;
        windowMs = 60 * 1000;
      } else if (url.pathname === "/webhooks/tranzak") {
        bucket = "tranzak-webhook";
        limit = 120;
        windowMs = 60 * 1000;
      } else if (url.pathname === "/api/payments" || url.pathname === "/api/payments/reconcile") {
        bucket = "payment";
        limit = 12;
      } else if (url.pathname.startsWith("/api/admin/")) {
        bucket = "admin";
        limit = 180;
      }
      const rate = await checkRateLimit(req, bucket, limit, windowMs);
      if (rate.unavailable) {
        send(res, 503, { error: "RATE_LIMIT_STORE_UNAVAILABLE" }, origin);
        return;
      }
      if (!rate.allowed) {
        res.writeHead(429, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
          "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
          "Strict-Transport-Security": "max-age=31536000",
          "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
          "Retry-After": String(rate.retryAfter),
          ...(origin ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin" } : {}),
        });
        res.end(JSON.stringify({ error: "RATE_LIMITED", retryAfter: rate.retryAfter }));
        return;
      }
    }
    if (req.method === "GET" && url.pathname === "/health") {
      send(res, 200, {
        status: "ok",
        service: "skynet-wifi-api",
        supabaseConfigured: Boolean(supabase),
        routerConfigured: isRouterConfigured(),
      }, origin);
      return;
    }
    if (req.method === "POST" && url.pathname === "/router/hotspot-login") {
      const suppliedSecret = String(req.headers["x-skynet-hotspot-key"] || "");
      const expectedSecret = MIKROTIK_HOTSPOT_WEBHOOK_SECRET;
      const validSecret = expectedSecret.length >= 32
        && suppliedSecret.length === expectedSecret.length
        && timingSafeEqual(Buffer.from(suppliedSecret), Buffer.from(expectedSecret));
      if (!validSecret || !supabase) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("DENY");
        return;
      }
      const body = await readBody(req);
      const username = String(body.username || "").trim();
      const mac = String(body.mac || "").trim().toUpperCase();
      const ip = String(body.ip || "").trim();
      if (!/^Sky-[A-Za-z0-9-]{6,80}$/.test(username)
          || !/^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)
          || isIP(ip) !== 4) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("DENY");
        return;
      }
      try {
        const { data, error } = await supabase.rpc("register_wifi_ticket_device", {
          p_router_username: username,
          p_mac_address: mac,
          p_client_ip: ip,
        });
        if (error) throw error;
        const result = Array.isArray(data) ? data[0] : data;
        const allowed = result?.allowed === true;
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end(allowed ? "ALLOW" : "DENY");
        return;
      } catch (error) {
        console.error("HotSpot device registration failed:", error?.message || error);
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("DENY");
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/webhooks/tranzak") {
      if (!WIFI_PAYMENTS_ENABLED) { send(res, 503, { error: "WIFI_PAYMENTS_DISABLED" }); return; }
      const secret = process.env.TRANZAK_WEBHOOK_SECRET;
      if (!secret) { send(res, 503, { error: "TRANZAK_WEBHOOK_NOT_CONFIGURED" }); return; }
      const raw = await readRawBody(req);
      const signature = String(req.headers["x-tranzak-signature"] || "");
      const expected = createHmac("sha256", secret).update(raw).digest("hex");
      const valid = signature.length === expected.length
        && /^[a-f0-9]+$/i.test(signature)
        && timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex"));
      if (!valid) { send(res, 403, { error: "INVALID_WEBHOOK_SIGNATURE" }); return; }
      const event = JSON.parse(raw.toString("utf8"));
      const headerEvent = String(req.headers["x-tranzak-event"] || "");
      if (!["payment.success", "payment.failed"].includes(event?.event)
          || (headerEvent && headerEvent !== event.event)
          || !event?.data?.transaction_id) {
        send(res, 400, { error: "INVALID_WEBHOOK_EVENT" }); return;
      }
      if (!supabase) { send(res, 503, { error: "BACKEND_CONFIGURATION_REQUIRED" }); return; }
      const { data: payment, error } = await supabase.from("payments")
        .select("id,status,plan_id,user_id,provider_reference,provider_payload,wifi_plans(code,name,duration_seconds)")
        .eq("provider_reference", String(event.data.transaction_id))
        .maybeSingle();
      if (error) throw error;
      if (!payment) { send(res, 503, { error: "PAYMENT_NOT_YET_LINKED" }); return; }
      if (event.event === "payment.success") {
        await finalizeTranzakPayment(payment, event.data);
      } else if (event.event === "payment.failed" && payment.status === "pending" && payment.provider_payload?.provider === "tranzak") {
        const { error: updateError } = await supabase.from("payments")
          .update({ status: "rejected", verified_at: new Date().toISOString(), updated_at: new Date().toISOString(),
            provider_payload: { ...payment.provider_payload, final_status: "failed", failure_reason: event.data.failure_reason || null } })
          .eq("id", payment.id).eq("status", "pending");
        if (updateError) throw updateError;
      }

      send(res, 200, { received: true });
      return;
    }

    if (!supabase) {
      send(res, 503, { error: "BACKEND_CONFIGURATION_REQUIRED" }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/promotion") {
      const { data, error } = await supabase.from("system_settings").select("value").eq("key", "homepage_promotions").maybeSingle(); if (error) throw error;
      const stored = data?.value; let items = Array.isArray(stored) ? stored : Array.isArray(stored?.items) ? stored.items : [];
      if (!data) { const { data: legacyRow, error: legacyError } = await supabase.from("system_settings").select("value").eq("key", "homepage_promotion").maybeSingle(); if (legacyError) throw legacyError; const legacy = legacyRow?.value || {}; if (legacy.id && legacy.imagePath) items = [{ ...legacy }]; }
      const promotions = [];
      for (const item of items.filter((entry) => entry.active === true && entry.imagePath)) { const { data: signed, error: signedError } = await supabase.storage.from("wifi-promotions").createSignedUrl(item.imagePath, 86400); if (signedError) throw signedError; promotions.push({ id: item.id, title: item.title || "", description: item.description || "", active: true, imageUrl: signed.signedUrl }); }
      send(res, 200, { promotions }, origin); return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/promotion") {
      const user = await requireUser(req, res, origin, true); if (!user) return;
      const { data, error } = await supabase.from("system_settings").select("value").eq("key", "homepage_promotions").maybeSingle(); if (error) throw error;
      const stored = data?.value; let items = Array.isArray(stored) ? stored : Array.isArray(stored?.items) ? stored.items : [];
      if (!data) { const { data: legacyRow, error: legacyError } = await supabase.from("system_settings").select("value").eq("key", "homepage_promotion").maybeSingle(); if (legacyError) throw legacyError; const legacy = legacyRow?.value || {}; if (legacy.id && legacy.imagePath) items = [{ ...legacy }]; }
      const promotions = [];
      for (const item of items) { let imageUrl = null; if (item.imagePath) { const { data: signed, error: signedError } = await supabase.storage.from("wifi-promotions").createSignedUrl(item.imagePath, 86400); if (signedError) throw signedError; imageUrl = signed.signedUrl; } promotions.push({ id: item.id, title: item.title || "", description: item.description || "", active: item.active === true, imageUrl, imagePath: item.imagePath }); }
      send(res, 200, { promotions }, origin); return;
    }

    if (req.method === "PUT" && url.pathname === "/api/admin/promotion") {
      const user = await requireUser(req, res, origin, true); if (!user) return;
      const body = await readBody(req, 7_500_000); const title = typeof body.title === "string" ? body.title.trim() : ""; const description = typeof body.description === "string" ? body.description.trim() : "";
      if (title.length > 100 || description.length > 300 || typeof body.active !== "boolean") { send(res, 400, { error: "INVALID_PROMOTION_SETTINGS" }, origin); return; }
      const mime = String(body.mimeType || ""); const extension = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" })[mime];
      if (!extension || typeof body.imageBase64 !== "string" || body.imageBase64.length > 7_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.imageBase64)) { send(res, 400, { error: "INVALID_PROMOTION_IMAGE" }, origin); return; }
      const buffer = Buffer.from(body.imageBase64, "base64"); const validSignature = mime === "image/jpeg" ? buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff : mime === "image/png" ? buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP";
      if (!buffer.length || buffer.length > 5 * 1024 * 1024 || !validSignature) { send(res, 400, { error: "INVALID_PROMOTION_IMAGE" }, origin); return; }
      const imagePath = "homepage/" + randomBytes(16).toString("hex") + "." + extension;
      const { error: uploadError } = await supabase.storage.from("wifi-promotions").upload(imagePath, buffer, { contentType: mime, cacheControl: "3600", upsert: false }); if (uploadError) throw uploadError;
      const { data: existingRow, error: existingError } = await supabase.from("system_settings").select("value").eq("key", "homepage_promotions").maybeSingle(); if (existingError) { await supabase.storage.from("wifi-promotions").remove([imagePath]); throw existingError; }
      const stored = existingRow?.value; let items = Array.isArray(stored) ? stored : Array.isArray(stored?.items) ? stored.items : [];
      if (!existingRow) { const { data: legacyRow, error: legacyError } = await supabase.from("system_settings").select("value").eq("key", "homepage_promotion").maybeSingle(); if (legacyError) { await supabase.storage.from("wifi-promotions").remove([imagePath]); throw legacyError; } const legacy = legacyRow?.value || {}; if (legacy.id && legacy.imagePath) items = [{ ...legacy }]; }
      const item = { id: randomBytes(12).toString("hex"), title, description, active: body.active, imagePath, createdAt: new Date().toISOString() }; const nextItems = [...items, item]; const updatedAt = new Date().toISOString();
      const { error: saveError } = await supabase.from("system_settings").upsert({ key: "homepage_promotions", value: nextItems, updated_by: user.id, updated_at: updatedAt }, { onConflict: "key" }); if (saveError) { await supabase.storage.from("wifi-promotions").remove([imagePath]); throw saveError; }
      const { data: signed, error: signedError } = await supabase.storage.from("wifi-promotions").createSignedUrl(imagePath, 86400); if (signedError) throw signedError;
      await recordAdminAction(user, "homepage_promotion_created", "system_setting", item.id, { active: item.active, hasImage: true });
      if (item.active) await notifyAllCustomers({
        title: title || "Nouvelle promotion Skynet Wi-Fi",
        message: description || "Une nouvelle promotion est disponible. Ouvrez Skynet HT Wi-Fi pour la découvrir.",
        kind: "announcement",
      });
      send(res, 200, { promotion: { ...item, imageUrl: signed.signedUrl } }, origin); return;
    }

    if (req.method === "DELETE" && url.pathname === "/api/admin/promotion") {
      const user = await requireUser(req, res, origin, true); if (!user) return; const body = await readBody(req);
      if (typeof body.id !== "string" || !body.id.trim()) { send(res, 400, { error: "INVALID_PROMOTION_ID" }, origin); return; }
      const { data: existingRow, error: existingError } = await supabase.from("system_settings").select("value").eq("key", "homepage_promotions").maybeSingle(); if (existingError) throw existingError;
      const stored = existingRow?.value; let items = Array.isArray(stored) ? stored : Array.isArray(stored?.items) ? stored.items : [];
      if (!existingRow) { const { data: legacyRow, error: legacyError } = await supabase.from("system_settings").select("value").eq("key", "homepage_promotion").maybeSingle(); if (legacyError) throw legacyError; const legacy = legacyRow?.value || {}; if (legacy.id && legacy.imagePath) items = [{ ...legacy }]; }
      const target = items.find((item) => item.id === body.id); if (!target) { send(res, 404, { error: "PROMOTION_NOT_FOUND" }, origin); return; }
      const nextItems = items.filter((item) => item.id !== body.id); const updatedAt = new Date().toISOString();
      const { error: saveError } = await supabase.from("system_settings").upsert({ key: "homepage_promotions", value: nextItems, updated_by: user.id, updated_at: updatedAt }, { onConflict: "key" }); if (saveError) throw saveError;
      if (target.imagePath) { const { error: removeError } = await supabase.storage.from("wifi-promotions").remove([target.imagePath]); if (removeError) console.error("Promotion image cleanup failed:", removeError.message); }
      await recordAdminAction(user, "homepage_promotion_deleted", "system_setting", body.id, {}); send(res, 200, { success: true }, origin); return;
    }
    if (req.method === "GET" && url.pathname === "/api/payment-options") {
      const { data, error } = await supabase.from("system_settings").select("value").eq("key", "manual_payment_methods").maybeSingle();
      if (error) throw error;
      const settings = data?.value || {};
      const method = (key) => {
        const item = settings[key] || {};
        const phone = typeof item.phone === "string" ? item.phone.trim() : "";
        const name = typeof item.name === "string" ? item.name.trim() : "";
        return { enabled: item.enabled === true && Boolean(phone) && Boolean(name), phone, name };
      };
      send(res, 200, {
        manual: { moncash: method("moncash"), natcash: method("natcash") },
        tranzak: { enabled: WIFI_PAYMENTS_ENABLED && Boolean(process.env.TRANZAK_API_KEY) && Boolean(process.env.TRANZAK_WEBHOOK_SECRET) },
      }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/plans") {
      const { data, error } = await supabase
        .from("wifi_plans")
        .select("id,code,name,duration_seconds,price,currency,max_devices,download_speed_mbps,upload_speed_mbps,starts_on_first_login")
        .eq("is_active", true)
        .order("display_order", { ascending: true });
      if (error) throw error;
      send(res, 200, { plans: data || [] }, origin);
      return;
    }

    if (req.method === "PATCH" && url.pathname === "/api/me") {
      const user = await requireUser(req, res, origin); if (!user) return;
      const body = await readBody(req); const updates = {};
      if (Object.hasOwn(body, "fullName")) { if (typeof body.fullName !== "string" || body.fullName.trim().length < 2 || body.fullName.trim().length > 100) { send(res, 400, { error: "INVALID_FULL_NAME" }, origin); return; } updates.full_name = body.fullName.trim(); }
      if (Object.hasOwn(body, "phone")) { if (typeof body.phone !== "string" || body.phone.trim().length < 7 || body.phone.trim().length > 30) { send(res, 400, { error: "INVALID_PHONE" }, origin); return; } updates.phone = body.phone.trim(); }
      if (!Object.keys(updates).length) { send(res, 400, { error: "NO_PROFILE_CHANGES" }, origin); return; }
      const { data, error } = await supabase.from("profiles").update(updates).eq("id", user.id).select("id,full_name,phone,role,customer_reference,created_at").single();
      if (error) throw error; send(res, 200, { profile: { ...data, email: user.email } }, origin); return;
    }
    if (req.method === "GET" && url.pathname === "/api/me") {
      const user = await requireUser(req, res, origin);
      if (!user) return;
      const { data: profile, error } = await supabase
        .from("profiles").select("id,full_name,phone,role,customer_reference,created_at").eq("id", user.id).maybeSingle();
      if (error) throw error;
      const [d, g, n] = await Promise.all([
        supabase.from("customer_discounts").select("percent,enabled").eq("user_id", user.id).maybeSingle(),
        supabase.from("system_settings").select("value").eq("key", "global_customer_discount").maybeSingle(),
        supabase.from("service_notices").select("id,reason,created_at").eq("active", true).or("scope.eq.global,and(scope.eq.individual,user_id.eq." + user.id + ")").order("created_at", { ascending: false }).limit(20),
      ]);
      if (d.error) throw d.error; if (g.error) throw g.error; if (n.error) throw n.error;
      const globalPercent = Number(g.data?.value?.percent || 0);
      send(res, 200, { user: { id: user.id, email: user.email }, profile, discount: { percent: d.data?.enabled ? Number(d.data.percent) : globalPercent, source: d.data?.enabled ? "individual" : globalPercent > 0 ? "global" : "none" }, notices: n.data || [] }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/me/notifications") {
      const user = await requireUser(req, res, origin); if (!user) return;
      const { data, error } = await supabase.from("customer_notifications")
        .select("id,title,message,kind,created_at,read_at")
        .eq("user_id", user.id).order("created_at", { ascending: false }).limit(50);
      if (error) throw error;
      send(res, 200, { notifications: data || [] }, origin); return;
    }
    if (req.method === "PATCH" && url.pathname.startsWith("/api/me/notifications/")) {
      const user = await requireUser(req, res, origin); if (!user) return;
      const id = url.pathname.slice("/api/me/notifications/".length);
      if (!/^[0-9a-f-]{36}$/i.test(id)) { send(res, 400, { error: "INVALID_NOTIFICATION_ID" }, origin); return; }
      const { data, error } = await supabase.from("customer_notifications")
        .update({ read_at: new Date().toISOString() }).eq("id", id).eq("user_id", user.id)
        .select("id,read_at").maybeSingle();
      if (error) throw error;
      if (!data) { send(res, 404, { error: "NOTIFICATION_NOT_FOUND" }, origin); return; }
      send(res, 200, { notification: data }, origin); return;
    }

    if (req.method === "GET" && url.pathname === "/api/my/records") {
      const user = await requireUser(req, res, origin);
      if (!user) return;
      const [paymentResult, ticketResult] = await Promise.all([
        supabase.from("payments")
          .select("id,amount,currency,payment_method,customer_phone,payment_reference,status,provider_payload,created_at,wifi_plans(name,code)")
          .eq("user_id", user.id)
          .order("created_at", { ascending: false })
          .limit(50),
        supabase.from("wifi_tickets")
          .select("id,router_username,status,issued_at,activated_at,expires_at,created_at,wifi_plans(name,code,duration_seconds,starts_on_first_login)")
          .eq("user_id", user.id)
          .order("created_at", { ascending: false })
          .limit(50),
      ]);
      if (paymentResult.error) throw paymentResult.error;
      if (ticketResult.error) throw ticketResult.error;
      send(res, 200, { payments: paymentResult.data || [], tickets: ticketResult.data || [] }, origin);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/payments") {
      const user = await requireUser(req, res, origin);
      if (!user) return;
      const body = await readBody(req);
      const automaticMethod = ["tranzak_moncash", "tranzak_natcash"].includes(body.paymentMethod);
      const manualMethod = ["manual_moncash", "manual_natcash"].includes(body.paymentMethod);
      const network = String(body.paymentMethod || "").replace(/^(?:tranzak_|manual_)/, "");
      const paymentMethod = network;
      if (!body.planId || (!automaticMethod && !manualMethod) || !["moncash", "natcash"].includes(network)
          || typeof body.customerPhone !== "string" || body.customerPhone.trim().length < 7) {
        send(res, 400, { error: "INVALID_PAYMENT_REQUEST" }, origin);
        return;
      }
      const { data: plan, error: planError } = await supabase
        .from("wifi_plans").select("id,price,currency,is_active,name").eq("id", body.planId).maybeSingle();
      if (planError) throw planError;
      if (!plan || !plan.is_active || plan.price == null || Number(plan.price) <= 0) {
        send(res, 409, { error: "PLAN_NOT_PURCHASABLE" }, origin);
        return;
      }

      let manualSettings = null;
      if (manualMethod) {
        const { data: setting, error: settingError } = await supabase.from("system_settings").select("value").eq("key", "manual_payment_methods").maybeSingle();
        if (settingError) throw settingError;
        manualSettings = setting?.value || {};
        const config = manualSettings[network] || {};
        if (config.enabled !== true || !String(config.phone || "").trim() || !String(config.name || "").trim()) {
          send(res, 409, { error: "MANUAL_PAYMENT_METHOD_UNAVAILABLE" }, origin); return;
        }
        const transactionId = typeof body.transactionId === "string" ? body.transactionId.trim() : "";
        const proofPath = typeof body.proofPath === "string" ? body.proofPath : "";
        if (transactionId.length < 5 || transactionId.length > 100 || !/^[A-Za-z0-9._-]+$/.test(transactionId)
            || !proofPath.startsWith(user.id + "/") || proofPath.split("/").length !== 2) {
          send(res, 400, { error: "INVALID_MANUAL_PAYMENT_PROOF" }, origin); return;
        }
        const fileName = proofPath.split("/")[1];
        const { data: files, error: fileError } = await supabase.storage.from("wifi-payment-proofs").list(user.id, { search: fileName, limit: 10 });
        if (fileError) throw fileError;
        if (!(files || []).some((file) => file.name === fileName)) {
          send(res, 400, { error: "PAYMENT_RECEIPT_NOT_FOUND" }, origin); return;
        }
        const { data: duplicate, error: duplicateError } = await supabase.from("payments")
          .select("id").contains("provider_payload", { manual_transaction_id: transactionId }).limit(1).maybeSingle();
        if (duplicateError) throw duplicateError;
        if (duplicate) { send(res, 409, { error: "TRANSACTION_ID_ALREADY_SUBMITTED" }, origin); return; }
      }
      if (automaticMethod && !WIFI_PAYMENTS_ENABLED) {
        send(res, 503, { error: "WIFI_PAYMENTS_DISABLED" }, origin); return;
      }
      if (automaticMethod && (!process.env.TRANZAK_API_KEY || !process.env.TRANZAK_WEBHOOK_SECRET)) {
        send(res, 503, { error: "TRANZAK_NOT_CONFIGURED" }, origin); return;
      }

      const [{ data: individualDiscount, error: individualDiscountError }, { data: globalDiscountSetting, error: globalDiscountError }] = await Promise.all([
        supabase.from("customer_discounts").select("percent,enabled").eq("user_id", user.id).maybeSingle(),
        supabase.from("system_settings").select("value").eq("key", "global_customer_discount").maybeSingle(),
      ]);
      if (individualDiscountError) throw individualDiscountError;
      if (globalDiscountError) throw globalDiscountError;
      const discountPercent = individualDiscount?.enabled ? Number(individualDiscount.percent) : Number(globalDiscountSetting?.value?.percent || 0);
      const finalPrice = Math.round(Number(plan.price) * (1 - discountPercent / 100) * 100) / 100;
      if (finalPrice <= 0) { send(res, 409, { error: "DISCOUNTED_PRICE_INVALID" }, origin); return; }

      const useTranzak = automaticMethod;

      const { data: profile, error: profileError } = await supabase
        .from("profiles").select("full_name").eq("id", user.id).maybeSingle();
      if (profileError) throw profileError;
      const customerName = profile?.full_name?.trim() || user.email?.split("@")[0] || "Client SkynetHT";
      const phoneDigits = body.customerPhone.replace(/\\D/g, "");
      const customerPhone = phoneDigits.length === 8 ? `+509${phoneDigits}`
        : phoneDigits.startsWith("509") && phoneDigits.length === 11 ? `+${phoneDigits}` : undefined;

      const { data: payment, error } = await supabase.from("payments").insert({
        user_id: user.id,
        plan_id: plan.id,
        amount: finalPrice,
        currency: plan.currency,
        payment_method: paymentMethod,
        customer_phone: body.customerPhone.trim(),
        payment_reference: `SKY-${randomBytes(5).toString("hex").toUpperCase()}`,
        proof_path: manualMethod ? body.proofPath : null,
        provider_payload: useTranzak
          ? { provider: "tranzak", state: "creating" }
          : manualMethod ? { provider: "manual", manual_transaction_id: body.transactionId.trim() } : {},
        status: "pending",
      }).select("id,amount,currency,payment_method,status,created_at").single();
      if (error) throw error;

      if (manualMethod) {
        const config = manualSettings[network];
        send(res, 201, {
          payment,
          provider: "manual",
          instructions: { method: network, phone: String(config.phone).trim(), name: String(config.name).trim() },
        }, origin);
        return;
      }

      if (useTranzak) {
        let providerResponse;
        let providerBody = {};
        try {
          providerResponse = await fetch(`${TRANZAK_API_URL}/payments`, {
            method: "POST",
            headers: { "X-Api-Key": process.env.TRANZAK_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({
              amount: finalPrice,
              currency: plan.currency,
              payment_method: paymentMethod,
              customer_name: customerName,
              customer_email: user.email || undefined,
              customer_phone: customerPhone,
              reference: payment.id,
              description: `SkynetHT Wi-Fi - ${plan.name || "Forfait"}`,
              metadata: { payment_id: payment.id, user_id: user.id },
            }),
            signal: AbortSignal.timeout(15000),
          });
          providerBody = await providerResponse.json().catch(() => ({}));
          if (!providerResponse.ok || !providerBody.transaction_id || !providerBody.payment_url) {
            throw new Error(providerBody.message || providerBody.error || `TRANZAK_HTTP_${providerResponse.status}`);
          }
          const paymentUrl = new URL(providerBody.payment_url);
          if (paymentUrl && paymentUrl.protocol !== "https:") throw new Error("INVALID_TRANZAK_PAYMENT_URL");
          const providerAmount = Number(providerBody.amount);
          if (!Number.isFinite(providerAmount) || !["HTG", "USD"].includes(providerBody.currency)) {
            throw new Error("INVALID_TRANZAK_RESPONSE");
          }
          const payload = {
            provider: "tranzak",
            reference: payment.id,
            transaction_id: String(providerBody.transaction_id),
            amount: String(providerBody.amount),
            currency: String(providerBody.currency),
            original_plan_amount: String(plan.price),
            discount_percent: discountPercent,
            original_plan_currency: String(plan.currency),
            payment_method: paymentMethod,
            provider_status: String(providerBody.status || "processing"),
          };
          const { error: saveError } = await supabase.from("payments").update({
            provider_reference: String(providerBody.transaction_id),
            amount: providerAmount,
            currency: String(providerBody.currency),
            provider_payload: payload,
            updated_at: new Date().toISOString(),
          }).eq("id", payment.id).eq("status", "pending");
          if (saveError) throw saveError;
          send(res, 201, {
            payment, provider: "tranzak",
            paymentUrl: paymentUrl.toString(),
          }, origin);
          return;
        } catch (providerError) {
          await supabase.from("payments").update({
            status: "rejected", updated_at: new Date().toISOString(),
            provider_payload: { provider: "tranzak", state: "creation_failed", error: String(providerError?.message || "PROVIDER_ERROR").slice(0, 180) },
          }).eq("id", payment.id).eq("status", "pending");
          console.error("Tranzak payment creation failed:", providerError?.message || providerError);
          send(res, 502, { error: "TRANZAK_PAYMENT_CREATION_FAILED" }, origin);
          return;
        }
      }

      send(res, 201, { payment }, origin);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/payments/reconcile") {
      if (!WIFI_PAYMENTS_ENABLED) { send(res, 503, { error: "WIFI_PAYMENTS_DISABLED" }, origin); return; }
      const user = await requireUser(req, res, origin);
      if (!user) return;
      if (!process.env.TRANZAK_API_KEY) { send(res, 503, { error: "TRANZAK_NOT_CONFIGURED" }, origin); return; }
      const body = await readBody(req);
      const transactionId = typeof body.transactionId === "string" ? body.transactionId : "";
      if (!/^\\d{6,30}$/.test(transactionId)) { send(res, 400, { error: "INVALID_TRANSACTION_ID" }, origin); return; }
      const { data: payment, error } = await supabase.from("payments")
        .select("id,status,plan_id,user_id,provider_reference,provider_payload,wifi_plans(code,name,duration_seconds)")
        .eq("provider_reference", transactionId).eq("user_id", user.id).maybeSingle();
      if (error) throw error;
      if (!payment || payment.provider_payload?.provider !== "tranzak") {
        send(res, 404, { error: "PAYMENT_NOT_FOUND" }, origin); return;
      }
      const providerResponse = await fetch(`${TRANZAK_API_URL}/payments/${encodeURIComponent(transactionId)}`, {
        headers: { "X-Api-Key": process.env.TRANZAK_API_KEY, Accept: "application/json" },
        signal: AbortSignal.timeout(12000),
      });
      const providerBody = await providerResponse.json().catch(() => ({}));
      if (!providerResponse.ok || !providerBody.data) {
        send(res, 502, { error: "TRANZAK_STATUS_CHECK_FAILED" }, origin); return;
      }
      const result = await finalizeTranzakPayment(payment, providerBody.data);
      send(res, 200, { paymentId: payment.id, status: result.status }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/manual-payment-settings") {
      const user = await requireUser(req, res, origin, true); if (!user) return;
      const { data, error } = await supabase.from("system_settings").select("value").eq("key", "manual_payment_methods").maybeSingle();
      if (error) throw error;
      const value = data?.value || {};
      const normalize = (key) => ({
        enabled: value[key]?.enabled === true,
        phone: typeof value[key]?.phone === "string" ? value[key].phone : "",
        name: typeof value[key]?.name === "string" ? value[key].name : "",
      });
      send(res, 200, { moncash: normalize("moncash"), natcash: normalize("natcash") }, origin);
      return;
    }
    if (req.method === "PUT" && url.pathname === "/api/admin/manual-payment-settings") {
      const user = await requireUser(req, res, origin, true); if (!user) return;
      const body = await readBody(req);
      const normalize = (key) => {
        const item = body[key] || {};
        const enabled = item.enabled === true;
        const phone = typeof item.phone === "string" ? item.phone.trim() : "";
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (enabled && (phone.length < 7 || phone.length > 30 || name.length < 2 || name.length > 100)) return null;
        if (phone.length > 30 || name.length > 100) return null;
        return { enabled, phone, name };
      };
      const moncash = normalize("moncash");
      const natcash = normalize("natcash");
      if (!moncash || !natcash) { send(res, 400, { error: "INVALID_MANUAL_PAYMENT_SETTINGS" }, origin); return; }
      const { error } = await supabase.from("system_settings").upsert({
        key: "manual_payment_methods", value: { moncash, natcash },
        updated_by: user.id, updated_at: new Date().toISOString(),
      }, { onConflict: "key" });
      if (error) throw error;
      await recordAdminAction(user, "manual_payment_settings_updated", "system_setting", "manual_payment_methods", {
        moncash: { enabled: moncash.enabled, phoneLast4: moncash.phone.slice(-4) },
        natcash: { enabled: natcash.enabled, phoneLast4: natcash.phone.slice(-4) },
      });
      send(res, 200, { moncash, natcash }, origin); return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/customer-benefits") {
      const user = await requireUser(req, res, origin, true); if (!user) return;
      const [g,d,n] = await Promise.all([supabase.from("system_settings").select("value").eq("key","global_customer_discount").maybeSingle(),supabase.from("customer_discounts").select("user_id,percent,enabled,updated_at"),supabase.from("service_notices").select("id,scope,user_id,reason,active,created_at").order("created_at",{ascending:false}).limit(100)]);
      if (g.error) throw g.error; if (d.error) throw d.error; if (n.error) throw n.error;
      send(res,200,{globalDiscount:Number(g.data?.value?.percent||0),discounts:d.data||[],notices:n.data||[]},origin); return;
    }
    if (req.method === "PUT" && url.pathname === "/api/admin/customer-benefits/global-discount") {
      const user = await requireUser(req,res,origin,true); if (!user) return; const body=await readBody(req); const percent=Number(body.percent||0);
      if (!Number.isFinite(percent)||percent<0||percent>=100) { send(res,400,{error:"INVALID_DISCOUNT"},origin); return; }
      const {error}=await supabase.from("system_settings").upsert({key:"global_customer_discount",value:{percent},updated_by:user.id,updated_at:new Date().toISOString()},{onConflict:"key"}); if(error) throw error;
       await recordAdminAction(user, "global_discount_updated", "system_setting", "global_customer_discount", { percent });
      if (percent > 0) {
        const { data: individual, error: individualError } = await supabase.from("customer_discounts").select("user_id").eq("enabled", true);
        if (individualError) throw individualError;
        await notifyAllCustomers({
          title: "Rabais disponible",
          message: `Vous bénéficiez maintenant d’un rabais de ${percent}% sur votre forfait Wi-Fi.`,
          kind: "discount",
        }, { excludeUsers: (individual || []).map((row) => row.user_id) });
      }
      send(res,200,{percent},origin); return;
    }
    if (req.method === "PUT" && url.pathname === "/api/admin/customer-benefits/individual-discount") {
      const user=await requireUser(req,res,origin,true); if(!user)return; const body=await readBody(req); const percent=Number(body.percent);
      if(!/^[0-9a-f-]{36}$/i.test(body.userId||"")||!Number.isFinite(percent)||percent<0||percent>100){send(res,400,{error:"INVALID_INDIVIDUAL_DISCOUNT"},origin);return;}
      const result=percent===0?await supabase.from("customer_discounts").delete().eq("user_id",body.userId):await supabase.from("customer_discounts").upsert({user_id:body.userId,percent,enabled:true,updated_by:user.id,updated_at:new Date().toISOString()},{onConflict:"user_id"});
      if(result.error)throw result.error;
       await recordAdminAction(user, percent===0?"individual_discount_removed":"individual_discount_updated", "customer_discount", body.userId, { percent });
      if (percent > 0) await createCustomerNotifications([body.userId], {
        title: "Votre rabais est activé",
        message: `Un rabais de ${percent}% vous a été accordé sur votre forfait Wi-Fi.`,
        kind: "discount",
      });
      send(res,200,{userId:body.userId,percent},origin); return;
    }
    if (req.method === "POST" && url.pathname === "/api/admin/service-notices") {
      const user=await requireUser(req,res,origin,true); if(!user)return; const body=await readBody(req);
      if(!["global","individual"].includes(body.scope)||typeof body.reason!=="string"||body.reason.trim().length<3||body.reason.trim().length>1000||(body.scope==="individual"&&!/^[0-9a-f-]{36}$/i.test(body.userId||""))){send(res,400,{error:"INVALID_SERVICE_NOTICE"},origin);return;}
      const {data,error}=await supabase.from("service_notices").insert({scope:body.scope,user_id:body.scope==="individual"?body.userId:null,reason:body.reason.trim(),created_by:user.id}).select("id,scope,user_id,reason,active,created_at").single(); if(error)throw error;
       await recordAdminAction(user, "service_notice_created", "service_notice", data.id, { scope: data.scope, userId: data.user_id });
       if (data.scope === "global") await notifyAllCustomers({
         title: "Nouvelle annonce Skynet Wi-Fi",
         message: data.reason,
         kind: "announcement",
       });
       else await createCustomerNotifications([data.user_id], {
         title: "Information importante",
         message: data.reason,
         kind: "announcement",
       });
       send(res,201,{notice:data},origin); return;
    }
    if (req.method === "PATCH" && url.pathname.startsWith("/api/admin/service-notices/")) {
      const user=await requireUser(req,res,origin,true); if(!user)return; const id=url.pathname.slice("/api/admin/service-notices/".length); const body=await readBody(req);
      if(!/^[0-9a-f-]{36}$/i.test(id)||typeof body.active!=="boolean"){send(res,400,{error:"INVALID_NOTICE_UPDATE"},origin);return;}
      const {data,error}=await supabase.from("service_notices").update({active:body.active}).eq("id",id).select("id,active").single(); if(error)throw error;
       await recordAdminAction(user, body.active?"service_notice_activated":"service_notice_deactivated", "service_notice", data.id, { active: data.active }); send(res,200,{notice:data},origin); return;
    }
    if (req.method === "GET" && url.pathname === "/api/admin/customers") {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const [{ data: profiles, error }, { data: authData, error: authError }] = await Promise.all([
        supabase.from("profiles").select("id,full_name,phone,role,customer_reference,created_at").eq("role", "customer").order("created_at", { ascending: false }).limit(200),
        supabase.auth.admin.listUsers({ page: 1, perPage: 1000 }),
      ]);
      if (error) throw error;
      if (authError) throw authError;
      const emails = new Map((authData.users || []).map((entry) => [entry.id, entry.email || null]));
      send(res, 200, { customers: (profiles || []).map((profile) => ({ ...profile, email: emails.get(profile.id) || null })) }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/plans") {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const { data, error } = await supabase.from("wifi_plans")
        .select("id,code,name,duration_seconds,price,currency,max_devices,is_active,display_order,upload_speed_mbps,download_speed_mbps,starts_on_first_login")
        .order("display_order", { ascending: true });
      if (error) throw error;
      send(res, 200, { plans: data || [] }, origin);
      return;
    }

    const planUpdatePath = req.method === "PATCH"
      && url.pathname.startsWith("/api/admin/plans/");
    const planUpdateId = planUpdatePath
      ? url.pathname.slice("/api/admin/plans/".length)
      : "";
    const planUpdateMatch = planUpdateId && /^[0-9a-f-]{36}$/i.test(planUpdateId)
      ? [null, planUpdateId]
      : null;
    if (planUpdateMatch) {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const body = await readBody(req);
      const updates = {};
      if (Object.hasOwn(body, "price")) {
        if (body.price !== null && (!Number.isFinite(Number(body.price)) || Number(body.price) <= 0)) {
          send(res, 400, { error: "INVALID_PRICE" }, origin);
          return;
        }
        updates.price = body.price === null ? null : Number(body.price);
      }
      if (Object.hasOwn(body, "currency")) {
        if (!["HTG", "USD"].includes(body.currency)) {
          send(res, 400, { error: "INVALID_CURRENCY" }, origin);
          return;
        }
        updates.currency = body.currency;
      }
      if (Object.hasOwn(body, "isActive")) updates.is_active = Boolean(body.isActive);
      if (Object.hasOwn(body, "uploadSpeedMbps")) {
        const n = Number(body.uploadSpeedMbps);
        if (!Number.isFinite(n) || n <= 0) { send(res, 400, { error: "INVALID_SPEED" }, origin); return; }
        updates.upload_speed_mbps = n;
      }
      if (Object.hasOwn(body, "downloadSpeedMbps")) {
        const n = Number(body.downloadSpeedMbps);
        if (!Number.isFinite(n) || n <= 0) { send(res, 400, { error: "INVALID_SPEED" }, origin); return; }
        updates.download_speed_mbps = n;
      }
      if (!Object.keys(updates).length) {
        send(res, 400, { error: "NO_VALID_CHANGES" }, origin);
        return;
      }
      const { data, error } = await supabase.from("wifi_plans").update(updates)
        .eq("id", planUpdateMatch[1])
        .select("id,code,name,duration_seconds,price,currency,max_devices,is_active,display_order,upload_speed_mbps,download_speed_mbps,starts_on_first_login")
        .single();
      if (error) throw error;
      await recordAdminAction(user, "wifi_plan_updated", "wifi_plan", data.id, updates);
      send(res, 200, { plan: data }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/summary") {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const [customers, pending, confirmed, activeTickets, tickets, plans] = await Promise.all([
        supabase.from("profiles").select("id", { count: "exact", head: true }).eq("role", "customer"),
        supabase.from("payments").select("id", { count: "exact", head: true }).eq("status", "pending"),
        supabase.from("payments").select("amount,currency").eq("status", "confirmed"),
        supabase.from("wifi_tickets").select("id", { count: "exact", head: true }).eq("status", "active"),
        supabase.from("wifi_tickets").select("id", { count: "exact", head: true }),
        supabase.from("wifi_plans").select("id", { count: "exact", head: true }).eq("is_active", true),
      ]);
      const failure = [customers, pending, confirmed, activeTickets, tickets, plans].find((item) => item.error);
      if (failure?.error) throw failure.error;
      const revenue = (confirmed.data || []).reduce((sum, payment) => {
        if (payment.currency === "HTG") sum.HTG += Number(payment.amount);
        else sum.USD += Number(payment.amount);
        return sum;
      }, { HTG: 0, USD: 0 });
      send(res, 200, {
        customers: customers.count || 0,
        pendingPayments: pending.count || 0,
        activeTickets: activeTickets.count || 0,
        totalTickets: tickets.count || 0,
        activePlans: plans.count || 0,
        revenue,
      }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/payments") {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const { data, error } = await supabase
        .from("payments")
        .select("id,user_id,amount,currency,payment_method,customer_phone,payment_reference,provider_reference,status,provider_payload,proof_path,created_at,wifi_plans(name,code)")
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      const userIds = [...new Set((data || []).map((payment) => payment.user_id).filter(Boolean))];
      let profileById = new Map();
      let emailById = new Map();
      if (userIds.length) {
        const [{ data: profileRows, error: profilesError }, { data: authData, error: authError }] = await Promise.all([
          supabase.from("profiles").select("id,full_name,phone,customer_reference").in("id", userIds),
          supabase.auth.admin.listUsers({ page: 1, perPage: 1000 }),
        ]);
        if (profilesError) throw profilesError;
        if (authError) throw authError;
        profileById = new Map((profileRows || []).map((profile) => [profile.id, profile]));
        emailById = new Map((authData.users || []).map((authUser) => [authUser.id, authUser.email || null]));
      }
      const payments = await Promise.all((data || []).map(async (payment) => {
        let proofUrl = null;
        if (payment.proof_path) {
          const { data: signed, error: signedError } = await supabase.storage
            .from("wifi-payment-proofs").createSignedUrl(payment.proof_path, 300);
          if (!signedError) proofUrl = signed?.signedUrl || null;
        }
        return {
          ...payment,
          proof_url: proofUrl,
          manual_transaction_id: payment.provider_payload?.manual_transaction_id || null,
          customer_name: profileById.get(payment.user_id)?.full_name || null,
          customer_email: emailById.get(payment.user_id) || null,
          customer_reference: profileById.get(payment.user_id)?.customer_reference || null,
        };
      }));
      send(res, 200, { payments }, origin);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/tickets") {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const body = await readBody(req);
      const validUuid = (value) => typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value);
      if (!validUuid(body.planId) || (body.userId != null && !validUuid(body.userId))) {
        send(res, 400, { error: "INVALID_TICKET_REQUEST" }, origin);
        return;
      }
      const { data: plan, error: planError } = await supabase
        .from("wifi_plans")
        .select("id,name,code,duration_seconds,starts_on_first_login")
        .eq("id", body.planId)
        .eq("is_active", true)
        .maybeSingle();
      if (planError) throw planError;
      if (!plan) {
        send(res, 409, { error: "ACTIVE_PLAN_NOT_FOUND" }, origin);
        return;
      }

      const ticketCode = createTicketCode(plan);
      const codeHash = createHash("sha256").update(ticketCode, "utf8").digest("hex");
      const { data: result, error } = await supabase.rpc("admin_create_wifi_ticket", {
        p_plan_id: plan.id,
        p_admin_id: user.id,
        p_user_id: body.userId || null,
        p_code_hash: codeHash,
        p_router_username: ticketCode,
      });
      if (error) {
        if (error.message?.includes("ADMIN_REQUIRED")) {
          send(res, 403, { error: "ADMIN_REQUIRED" }, origin);
          return;
        }
        throw error;
      }
      send(res, 201, {
        ticket: { id: result.ticketId, code: ticketCode, status: "created", plan },
        message: "Ticket created. It will not provide internet until MikroTik is connected.",
      }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/router/hotspot-script") {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const secret = MIKROTIK_HOTSPOT_WEBHOOK_SECRET;
      const publicApiBase = String(process.env.PUBLIC_API_BASE_URL || "https://skynetht-wifi-api.onrender.com").replace(/\/$/, "");
      let apiUrl;
      try { apiUrl = new URL(publicApiBase); } catch { apiUrl = null; }
      if (!secret || secret.length < 32 || !apiUrl || apiUrl.protocol !== "https:") {
        send(res, 503, { error: "HOTSPOT_DEVICE_TRACKING_NOT_CONFIGURED", required: ["MIKROTIK_HOTSPOT_WEBHOOK_SECRET (32+ characters)", "PUBLIC_API_BASE_URL (HTTPS API URL)"] }, origin);
        return;
      }
      const script = [
        ':local allowed false',
        ':local payload ("{\\\"username\\\":\\\"".$user."\\\",\\\"mac\\\":\\\"".$"mac-address"."\\\",\\\"ip\\\":\\\"".$address."\\\"}")',
        ':do {',
        '  :local response [/tool fetch url="' + apiUrl.origin + '/router/hotspot-login" http-method=post http-header-field=("Content-Type: application/json,X-Skynet-Hotspot-Key: ' + secret + '") http-data=$payload output=user as-value]',
        '  :if (($response->"data") = "ALLOW") do={ :set allowed true }',
        '} on-error={ :set allowed false }',
        ':if (!$allowed) do={ /ip hotspot active remove [find where user=$user and mac-address=$"mac-address"] }',
      ].join("\n");
      send(res, 200, { script, instructions: "Add this script to on-login on the HotSpot user profile used by voucher accounts. Keep the webhook key private; regenerate it if exposed." }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/tickets") {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const { data, error } = await supabase
        .from("wifi_tickets")
        .select("id,user_id,plan_id,payment_id,router_username,status,max_devices,issued_at,activated_at,expires_at,created_at,wifi_plans(name,code,duration_seconds,starts_on_first_login),wifi_ticket_devices(id,mac_address,first_seen_at,last_seen_at,last_ip,is_active,released_at)")
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      const userIds = [...new Set((data || []).map((ticket) => ticket.user_id).filter(Boolean))];
      const paymentIds = [...new Set((data || []).map((ticket) => ticket.payment_id).filter(Boolean))];
      const [profilesResult, paymentsResult] = await Promise.all([
        userIds.length
          ? supabase.from("profiles").select("id,full_name,customer_reference").in("id", userIds)
          : Promise.resolve({ data: [], error: null }),
        paymentIds.length
          ? supabase.from("payments").select("id,payment_method").in("id", paymentIds)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (profilesResult.error) throw profilesResult.error;
      if (paymentsResult.error) throw paymentsResult.error;
      const profilesById = new Map((profilesResult.data || []).map((profile) => [profile.id, profile]));
      const paymentsById = new Map((paymentsResult.data || []).map((payment) => [payment.id, payment]));
      const tickets = (data || []).map((ticket) => ({
        ...ticket,
        customer_name: profilesById.get(ticket.user_id)?.full_name || null,
        customer_reference: profilesById.get(ticket.user_id)?.customer_reference || null,
        payment_method: paymentsById.get(ticket.payment_id)?.payment_method || null,
      }));
      send(res, 200, { tickets }, origin);
      return;
    }

    const ticketUpdatePath = req.method === "PATCH"
      && url.pathname.startsWith("/api/admin/tickets/");
    const ticketUpdateId = ticketUpdatePath
      ? url.pathname.slice("/api/admin/tickets/".length)
      : "";
    if (ticketUpdateId && /^[0-9a-f-]{36}$/i.test(ticketUpdateId)) {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const body = await readBody(req);
      if (body.releaseDeviceId !== undefined) {
        const deviceId = String(body.releaseDeviceId || "");
        if (!/^[0-9a-f-]{36}$/i.test(deviceId)) {
          send(res, 400, { error: "INVALID_DEVICE_ID" }, origin);
          return;
        }
        const { data: ticketInfo, error: ticketInfoError } = await supabase.from("wifi_tickets")
          .select("id,router_username")
          .eq("id", ticketUpdateId)
          .maybeSingle();
        if (ticketInfoError) throw ticketInfoError;
        if (!ticketInfo) {
          send(res, 404, { error: "TICKET_NOT_FOUND" }, origin);
          return;
        }
        const { data: deviceInfo, error: deviceInfoError } = await supabase.from("wifi_ticket_devices")
          .select("id,mac_address")
          .eq("id", deviceId).eq("ticket_id", ticketUpdateId).eq("is_active", true)
          .maybeSingle();
        if (deviceInfoError) throw deviceInfoError;
        if (!deviceInfo) {
          send(res, 404, { error: "ACTIVE_DEVICE_NOT_FOUND" }, origin);
          return;
        }
        try {
          await disconnectHotspotDevice(ticketInfo.router_username, deviceInfo.mac_address);
        } catch (routerError) {
          send(res, 503, { error: routerError?.message || "ROUTER_DISCONNECT_FAILED" }, origin);
          return;
        }
        const { data: device, error: deviceError } = await supabase.from("wifi_ticket_devices")
          .update({ is_active: false, released_at: new Date().toISOString() })
          .eq("id", deviceId).eq("ticket_id", ticketUpdateId).eq("is_active", true)
          .select("id,mac_address")
          .maybeSingle();
        if (deviceError) throw deviceError;
        if (!device) {
          send(res, 409, { error: "DEVICE_ALREADY_RELEASED" }, origin);
          return;
        }
        await recordAdminAction(user, "wifi_ticket_device_released", "wifi_ticket", ticketUpdateId, { device_id: device.id, mac_address: device.mac_address });
        send(res, 200, { released: true, device }, origin);
        return;
      }
      const updates = { updated_at: new Date().toISOString() };
      if (body.status !== undefined) {
        if (!["created", "blocked", "revoked"].includes(body.status)) {
          send(res, 400, { error: "INVALID_TICKET_STATUS" }, origin);
          return;
        }
        updates.status = body.status;
      }
      if (body.maxDevices !== undefined) {
        const maxDevices = Number(body.maxDevices);
        if (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 10) {
          send(res, 400, { error: "INVALID_DEVICE_LIMIT" }, origin);
          return;
        }
        const { count: registeredCount, error: countError } = await supabase.from("wifi_ticket_devices")
          .select("id", { count: "exact", head: true })
          .eq("ticket_id", ticketUpdateId)
          .eq("is_active", true);
        if (countError) throw countError;
        if (maxDevices < (registeredCount || 0)) {
          send(res, 409, { error: "DEVICE_LIMIT_BELOW_REGISTERED_COUNT", registeredDevices: registeredCount || 0 }, origin);
          return;
        }
        updates.max_devices = maxDevices;
      }
      if (updates.status === undefined && updates.max_devices === undefined) {
        send(res, 400, { error: "NO_VALID_TICKET_CHANGES" }, origin);
        return;
      }
      const { data: ticket, error } = await supabase.from("wifi_tickets")
        .update(updates)
        .eq("id", ticketUpdateId)
        .select("id,status,router_username,max_devices")
        .maybeSingle();
      if (error) throw error;
      if (!ticket) {
        send(res, 404, { error: "TICKET_NOT_FOUND" }, origin);
        return;
      }
      if (updates.status !== undefined) {
        await recordAdminAction(user, "wifi_ticket_status_changed", "wifi_ticket", ticket.id, { status: updates.status });
      }
      if (updates.max_devices !== undefined) {
        await recordAdminAction(user, "wifi_ticket_device_limit_changed", "wifi_ticket", ticket.id, { max_devices: updates.max_devices });
      }
      send(res, 200, { ticket }, origin);
      return;
    }

    const confirmPaymentPath = req.method === "POST"
      && url.pathname.startsWith("/api/admin/payments/")
      && url.pathname.endsWith("/confirm");
    const confirmPaymentId = confirmPaymentPath
      ? url.pathname.slice("/api/admin/payments/".length, -"/confirm".length)
      : "";
    const confirmPaymentMatch = confirmPaymentId && /^[0-9a-f-]{36}$/i.test(confirmPaymentId)
      ? [null, confirmPaymentId]
      : null;
    if (confirmPaymentMatch) {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;

      const paymentId = confirmPaymentMatch[1];
      const { data: payment, error: paymentError } = await supabase
        .from("payments")
        .select("id,status,plan_id,provider_payload,wifi_plans(name,code,duration_seconds,starts_on_first_login)")
        .eq("id", paymentId)
        .maybeSingle();
      if (paymentError) throw paymentError;
      if (!payment) {
        send(res, 404, { error: "PAYMENT_NOT_FOUND" }, origin);
        return;
      }
      if (payment.provider_payload?.provider === "tranzak") {
        send(res, 409, { error: "TRANZAK_PAYMENT_MUST_BE_CONFIRMED_BY_PROVIDER" }, origin);
        return;
      }
      if (payment.status !== "pending") {
        send(res, 409, { error: "PAYMENT_NOT_PENDING" }, origin);
        return;
      }

      const ticketCode = createTicketCode(payment.wifi_plans);
      const codeHash = createHash("sha256").update(ticketCode, "utf8").digest("hex");
      const { data: result, error } = await supabase.rpc("admin_confirm_wifi_payment", {
        p_payment_id: paymentId,
        p_admin_id: user.id,
        p_code_hash: codeHash,
        p_router_username: ticketCode,
      });
      if (error) {
        if (error.message?.includes("PAYMENT_NOT_PENDING")) {
          send(res, 409, { error: "PAYMENT_NOT_PENDING" }, origin);
          return;
        }
        if (error.message?.includes("ADMIN_REQUIRED")) {
          send(res, 403, { error: "ADMIN_REQUIRED" }, origin);
          return;
        }
        throw error;
      }
      if (result?.result !== "confirmed") {
        send(res, 409, { error: "PAYMENT_ALREADY_PROCESSED" }, origin);
        return;
      }

      send(res, 200, {
        paymentId,
        status: "confirmed",
        ticket: {
          id: result.ticketId,
          code: ticketCode,
          status: "created",
          plan: payment.wifi_plans,
        },
        message: "Payment confirmed. Ticket created; router activation is not enabled yet.",
      }, origin);
      return;
    }

    const rejectPaymentPath = req.method === "POST"
      && url.pathname.startsWith("/api/admin/payments/")
      && url.pathname.endsWith("/reject");
    const rejectPaymentId = rejectPaymentPath
      ? url.pathname.slice("/api/admin/payments/".length, -"/reject".length)
      : "";
    if (rejectPaymentId && /^[0-9a-f-]{36}$/i.test(rejectPaymentId)) {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const { data: targetPayment, error: targetPaymentError } = await supabase
        .from("payments").select("provider_payload").eq("id", rejectPaymentId).maybeSingle();
      if (targetPaymentError) throw targetPaymentError;
      if (targetPayment?.provider_payload?.provider === "tranzak") {
        send(res, 409, { error: "TRANZAK_PAYMENT_STATUS_IS_MANAGED_AUTOMATICALLY" }, origin);
        return;
      }
      const { data: result, error } = await supabase.rpc("admin_reject_wifi_payment", {
        p_payment_id: rejectPaymentId,
        p_admin_id: user.id,
      });
      if (error) {
        if (error.message?.includes("PAYMENT_NOT_PENDING")) {
          send(res, 409, { error: "PAYMENT_NOT_PENDING" }, origin);
          return;
        }
        if (error.message?.includes("PAYMENT_NOT_FOUND")) {
          send(res, 404, { error: "PAYMENT_NOT_FOUND" }, origin);
          return;
        }
        if (error.message?.includes("ADMIN_REQUIRED")) {
          send(res, 403, { error: "ADMIN_REQUIRED" }, origin);
          return;
        }
        throw error;
      }
      send(res, 200, { paymentId: rejectPaymentId, status: "rejected", result: result?.result }, origin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/router/status") {
      const user = await requireUser(req, res, origin, true);
      if (!user) return;
      const status = await getRouterStatus();
      send(res, status.connected || !status.configured ? 200 : 503, status, origin);
      return;
    }

    send(res, 404, { error: "NOT_FOUND" }, origin);
  } catch (error) {
    console.error("API request failed:", error?.message || error);
    send(res, 500, { error: "INTERNAL_SERVER_ERROR" }, origin);
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Skynet Wi-Fi API listening on port ${PORT}`);
});
