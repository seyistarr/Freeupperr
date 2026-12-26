// Final step of new-user profile setup (gender screen).
//
// The browser only supplies { gender }. Detected country/region/city, IP and
// user-agent come from the gateway-injected __trusted context, proven by the
// shared secret header; any geo/device fields in the client body are ignored.
// The database RPC performs the atomic completion (private setup record,
// home location, device summary, profile_setup_completed_at).
import { createClient } from "npm:@supabase/supabase-js@2.57.0";
import {
  corsHeaders,
  jsonResponse,
  parseDevice,
  readJsonObject,
  serviceClient,
  trustedFromBody,
  verifyTrusted,
  verifyUser,
} from "../_shared/trusted-device.ts";

const GENDERS = new Set(["female", "male", "other", "prefer_not_to_say"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== "POST") {
    return jsonResponse(req, 405, { error: "Method not allowed" });
  }
  if (!verifyTrusted(req)) {
    return jsonResponse(req, 403, { error: "Trusted gateway required" });
  }

  const body = await readJsonObject(req);
  if (!body) return jsonResponse(req, 400, { error: "Invalid request body" });
  const gender = typeof body.gender === "string" ? body.gender : "";
  if (!GENDERS.has(gender)) {
    return jsonResponse(req, 400, { error: "Invalid gender" });
  }
  const trusted = trustedFromBody(body);
  if (!trusted) return jsonResponse(req, 400, { error: "Missing trusted context" });

  const admin = serviceClient(createClient);
  if (!admin) return jsonResponse(req, 503, { error: "Profile setup unavailable" });

  const verified = await verifyUser(admin, req);
  if (!verified) return jsonResponse(req, 401, { error: "Authentication required" });

  const device = parseDevice(trusted.user_agent);
  try {
    const { data, error } = await admin.rpc("complete_profile_setup_trusted", {
      p_user_id: verified.userId,
      p_gender: gender,
      p_detected_country_code: trusted.country_code,
      p_detected_region: trusted.region,
      p_detected_city: trusted.city,
      p_device_type: device.device_type,
      p_device_label: device.device_label,
    });
    if (error) {
      const message = String(error.message || "");
      if (error.code === "23505" || /conflict|setup_not_started|setup_incomplete/i.test(message)) {
        return jsonResponse(req, 409, { error: "Profile setup already completed or incomplete" });
      }
      if (["22023", "23514", "22P02"].includes(String(error.code))
        || /invalid_|under_13/i.test(message)) {
        return jsonResponse(req, 400, { error: "Profile setup could not be completed" });
      }
      console.error("complete_profile_setup_trusted failed:", error.code || "error");
      return jsonResponse(req, 503, { error: "Profile setup unavailable" });
    }
    const result = Array.isArray(data) ? data[0] : data;
    if (result && typeof result === "object") {
      const status = String((result as Record<string, unknown>).status || "");
      // already_completed_same is an idempotent retry (200); only a
      // conflicting re-completion is a 409.
      if (/conflict/i.test(status)) {
        return jsonResponse(req, 409, { ok: false, ...result });
      }
      return jsonResponse(req, 200, { ok: true, ...result });
    }
    return jsonResponse(req, 200, { ok: true, status: result ?? "completed" });
  } catch (err) {
    console.error("complete-profile-setup failed:", err instanceof Error ? err.name : "Error");
    return jsonResponse(req, 503, { error: "Profile setup unavailable" });
  }
});
