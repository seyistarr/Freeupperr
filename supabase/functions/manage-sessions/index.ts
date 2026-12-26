// Active-session registration/listing/revocation.
//
// "register" is a trusted action: it only accepts geo/IP/device values
// injected by the Cloudflare API gateway (proven by the shared secret
// header), never values the browser claims. "list", "revoke" and
// "revoke_others" only need the caller's verified JWT, so they keep working
// even if the gateway secret is not configured yet.
//
// Raw IP and user-agent are stored server-side in user_sessions and are
// never returned to the client.
import { createClient } from "npm:@supabase/supabase-js@2.57.0";
import {
  corsHeaders,
  countryName,
  isUuid,
  jsonResponse,
  parseDevice,
  readJsonObject,
  serviceClient,
  trustedFromBody,
  verifyTrusted,
  verifyUser,
} from "../_shared/trusted-device.ts";

const SESSION_COLUMNS =
  "session_id, city, region, country, country_code, device_type, device_label, " +
  "os_name, browser_name, first_seen_at, last_seen_at, created_at, updated_at";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== "POST") {
    return jsonResponse(req, 405, { error: "Method not allowed" });
  }

  const body = await readJsonObject(req);
  if (!body) return jsonResponse(req, 400, { error: "Invalid request body" });
  const action = typeof body.action === "string" ? body.action : "";

  const admin = serviceClient(createClient);
  if (!admin) return jsonResponse(req, 503, { error: "Sessions unavailable" });

  const verified = await verifyUser(admin, req);
  if (!verified) return jsonResponse(req, 401, { error: "Authentication required" });
  const { userId, sessionId } = verified;

  try {
    if (action === "register") {
      if (!verifyTrusted(req)) {
        return jsonResponse(req, 403, { error: "Trusted gateway required" });
      }
      const trusted = trustedFromBody(body);
      if (!trusted) return jsonResponse(req, 400, { error: "Missing trusted context" });
      if (!sessionId) return jsonResponse(req, 401, { error: "Session not identified" });

      const device = parseDevice(trusted.user_agent);
      const { data, error } = await admin.rpc("register_trusted_session", {
        p_user_id: userId,
        p_session_id: sessionId,
        p_ip: trusted.ip,
        p_user_agent: trusted.user_agent,
        p_country_code: trusted.country_code,
        p_country: countryName(trusted.country_code),
        p_region: trusted.region,
        p_city: trusted.city,
        p_device_type: device.device_type,
        p_device_label: device.device_label,
        p_os_name: device.os_name,
        p_browser_name: device.browser_name,
      });
      if (error) {
        console.error("register_trusted_session failed:", error.code || "error");
        return jsonResponse(req, 503, { error: "Could not register session" });
      }
      const row = (Array.isArray(data) ? data[0] : data) ?? {};
      return jsonResponse(req, 200, {
        ok: true,
        session_id: sessionId,
        location_changed: row.location_changed === true,
        country_code: row.country_code ?? trusted.country_code,
        country: row.country ?? countryName(trusted.country_code),
        region: row.region ?? trusted.region,
        city: row.city ?? trusted.city,
        device_type: row.device_type ?? device.device_type,
        device_label: row.device_label ?? device.device_label,
        os_name: row.os_name ?? device.os_name,
        browser_name: row.browser_name ?? device.browser_name,
      });
    }

    if (action === "list") {
      const { data, error } = await admin
        .from("user_sessions")
        .select(SESSION_COLUMNS)
        .eq("user_id", userId)
        .order("last_seen_at", { ascending: false, nullsFirst: false })
        .limit(100);
      if (error) {
        console.error("list sessions failed:", error.code || "error");
        return jsonResponse(req, 503, { error: "Could not load sessions" });
      }
      // Display fallback: a session with no detected location (location
      // off / not yet registered) shows the first detected signup
      // location. Owner-only: this list is the caller's own sessions.
      // Raw IP is never selected or returned.
      const { data: setup } = await admin
        .from("profile_setup")
        .select("detected_country_code, detected_region, detected_city, home_country_code, home_region")
        .eq("user_id", userId)
        .maybeSingle();
      const fallbackCode = (setup?.detected_country_code ?? setup?.home_country_code ?? null) as string | null;
      const fallbackRegion = (setup?.detected_region ?? setup?.home_region ?? null) as string | null;
      const fallbackCity = (setup?.detected_city ?? null) as string | null;
      const sessions = (data ?? []).map((row: Record<string, unknown>) => ({
        // Existing settings code compares s.id with the JWT session_id.
        id: row.session_id,
        session_id: row.session_id,
        is_current: row.session_id === sessionId,
        city: row.city ?? fallbackCity,
        region: row.region ?? fallbackRegion,
        country: row.country ?? countryName((row.country_code as string | null) ?? fallbackCode),
        country_code: row.country_code ?? fallbackCode,
        location_source: row.country_code || row.region || row.city ? "current" : "signup",
        device_type: row.device_type ?? null,
        device_label: row.device_label ?? null,
        os_name: row.os_name ?? null,
        browser_name: row.browser_name ?? null,
        first_seen_at: row.first_seen_at ?? row.created_at ?? null,
        last_seen_at: row.last_seen_at ?? row.updated_at ?? null,
        created_at: row.created_at ?? null,
        updated_at: row.updated_at ?? row.last_seen_at ?? null,
      }));
      return jsonResponse(req, 200, { ok: true, sessions });
    }

    if (action === "revoke") {
      const target = body.session_id ?? body.id;
      if (!isUuid(target)) return jsonResponse(req, 400, { error: "Invalid session id" });
      try { await admin.auth.admin.signOut(userId, { session_id: target }); }
      catch (e) { console.warn("admin.signOut warning:", e instanceof Error ? e.name : "Error"); }
      const { data, error } = await admin
        .from("user_sessions")
        .delete()
        .eq("user_id", userId)
        .eq("session_id", target)
        .select("session_id");
      if (error) {
        console.error("revoke session failed:", error.code || "error");
        return jsonResponse(req, 503, { error: "Could not revoke session" });
      }
      if (!data?.length) return jsonResponse(req, 404, { error: "Session not found" });
      return jsonResponse(req, 200, { ok: true, revoked: data.length });
    }

    if (action === "revoke_others") {
      // Prefer the session proven by the verified JWT; fall back to the
      // client-supplied current_session_id for older tokens without the claim.
      const current = sessionId ?? body.current_session_id;
      if (!isUuid(current)) {
        return jsonResponse(req, 400, { error: "Current session id is required" });
      }
      const { data: others } = await admin.from("user_sessions")
        .select("session_id").eq("user_id", userId).neq("session_id", current);
      for (const row of others ?? []) {
        try { await admin.auth.admin.signOut(userId, { session_id: row.session_id }); }
        catch (e) { console.warn("admin.signOut warning:", e instanceof Error ? e.name : "Error"); }
      }
      const { data, error } = await admin
        .from("user_sessions")
        .delete()
        .eq("user_id", userId)
        .neq("session_id", current)
        .select("session_id");
      if (error) {
        console.error("revoke other sessions failed:", error.code || "error");
        return jsonResponse(req, 503, { error: "Could not revoke sessions" });
      }
      return jsonResponse(req, 200, { ok: true, revoked: data?.length ?? 0 });
    }

    return jsonResponse(req, 400, { error: "Unsupported action" });
  } catch (err) {
    console.error("manage-sessions failed:", err instanceof Error ? err.name : "Error");
    return jsonResponse(req, 503, { error: "Sessions unavailable" });
  }
});
