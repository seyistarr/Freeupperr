// Trusted geo/device context injected by the Cloudflare API gateway
// (cloudflare/api/worker.js). The gateway strips any client-supplied
// __trusted body field and x-freeupper-trusted-secret header, then injects
// values read from the real incoming request (request.cf geo plus coarse
// device fields derived from User-Agent at the gateway) plus the shared
// secret. Raw IP and raw User-Agent are never injected (D3). Edge
// Functions must only trust the
// injected values when verifyTrusted() passes; direct calls to
// *.supabase.co that invent a country/IP/device are rejected.

// @ts-ignore -- plain ESM module shared with Node tests; Deno imports it as-is.
import { parseDevice as parseDeviceJs } from "./device.js";

export interface DeviceInfo {
  device_type: "ios" | "android" | "desktop" | "other";
  device_label: string;
  os_name: string;
  browser_name: string;
}

export interface TrustedContext {
  country_code: string | null;
  region: string | null;
  city: string | null;
  device: DeviceInfo;
}

export const TRUSTED_SECRET_HEADER = "x-freeupper-trusted-secret";

export function parseDevice(userAgent: string | null | undefined): DeviceInfo {
  return parseDeviceJs(userAgent) as DeviceInfo;
}

const encoder = new TextEncoder();

// Constant-ish comparison: always scans the longer input so the timing does
// not reveal the position of the first mismatch. Fails closed when the
// expected secret is not configured.
export function secretsMatch(provided: string | null | undefined, expected: string | null | undefined): boolean {
  if (!provided || !expected) return false;
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function verifyTrusted(
  req: Request,
  expectedSecret: string | null | undefined = Deno.env.get("FREEUPPER_TRUSTED_GEO_SECRET"),
): boolean {
  return secretsMatch(req.headers.get(TRUSTED_SECRET_HEADER), expectedSecret);
}

function cleanString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, maxLength);
  return trimmed ? trimmed : null;
}

// Extract and normalize the gateway-injected __trusted object from a parsed
// JSON body. Returns null when it is absent or not an object. Callers must
// still gate on verifyTrusted() before believing any of these values.
export function trustedFromBody(body: unknown): TrustedContext | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const raw = (body as Record<string, unknown>).__trusted;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const trusted = raw as Record<string, unknown>;
  const country = cleanString(trusted.country_code, 8);
  // D3: ip/user_agent keys are deliberately never read here, even if an
  // older gateway still sends them during the deploy window. Coarse device
  // fields are validated against the known enums/labels; a legacy
  // user_agent is parsed transiently only when device fields are absent
  // (old gateway + new Edge Function) and is never stored or returned.
  const deviceType = cleanString(trusted.device_type, 16);
  const device: DeviceInfo = deviceType && ["ios", "android", "desktop", "other"].includes(deviceType)
    ? {
      device_type: deviceType as DeviceInfo["device_type"],
      device_label: cleanString(trusted.device_label, 80) || "Unknown device",
      os_name: cleanString(trusted.os_name, 40) || "Unknown",
      browser_name: cleanString(trusted.browser_name, 40) || "Unknown browser",
    }
    : parseDevice(cleanString(trusted.user_agent, 1024));
  return {
    country_code: country && /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : null,
    region: cleanString(trusted.region, 80),
    city: cleanString(trusted.city, 120),
    device,
  };
}

export function countryName(countryCode: string | null): string | null {
  if (!countryCode) return null;
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(countryCode) ?? null;
  } catch {
    return null;
  }
}

// --- Shared HTTP/auth helpers for the trusted Edge Functions ---------------

const ORIGINS = new Set([
  "https://freeupper.com",
  "https://www.freeupper.com",
  "https://freeupper-web.oluwaseyistarr.workers.dev",
]);

export function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") || "";
  if (!ORIGINS.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type",
    "Vary": "Origin, Authorization",
  };
}

export function jsonResponse(req: Request, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...corsHeaders(req),
    },
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

// Parse a JSON object body with a size cap. Returns null on invalid JSON,
// a non-object payload, or an oversized body.
export async function readJsonObject(req: Request, maxBytes = 16_384): Promise<Record<string, unknown> | null> {
  const raw = await req.text();
  if (raw.length > maxBytes) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface VerifiedUser {
  userId: string;
  sessionId: string | null;
}

// Verify the caller's JWT with the service-role (admin) client. The
// session_id claim is only read after getUser() has validated the token
// signature, and its subject must match the verified user.
// deno-lint-ignore no-explicit-any
export async function verifyUser(admin: any, req: Request): Promise<VerifiedUser | null> {
  const token = /^Bearer ([^\s]+)$/i.exec(req.headers.get("Authorization") || "")?.[1];
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  const user = data?.user;
  if (error || !user?.id || user.is_anonymous === true) return null;
  let sessionId: string | null = null;
  try {
    const payload = token.split(".")[1];
    if (typeof payload !== "string") return null;
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
    if (claims.sub !== user.id) return null;
    if (isUuid(claims.session_id)) sessionId = claims.session_id;
  } catch {
    return null;
  }
  return { userId: user.id, sessionId };
}

// deno-lint-ignore no-explicit-any
export function serviceClient(createClient: any): any | null {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) return null;
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
