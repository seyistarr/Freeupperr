// rec-home-mmr-shadow: sole owner of cursor HMAC use + shadow sampling.
// Disabled by SQL gates; no secret is provisioned by this code. The
// browser never calls this function: only the freeupper-web scheduled
// trigger, authenticated by anon-claims pin + constant-time worker
// secret. Responses/logs carry status only, never key material.
const PROJECT_URL = "https://jmjtqidirpmnegzvmiaq.supabase.co";
const PROJECT_REF = "jmjtqidirpmnegzvmiaq";
const HEX64 = /^[a-f0-9]{64}$/;
const ACTIONS = new Set(["probe", "sample", "prune"]);
const SAMPLE_STATUSES = new Set(["ok", "disabled", "error", "secret_unconfigured",
  "profile_disabled", "skipped_not_allowlist", "unknown"]);
const HEADERS = { "Content-Type": "application/json",
  "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow", "Vary": "Authorization" };
const enc = new TextEncoder();
// RFC 4231 test case 2 (ASCII-safe through the SQL text parameter).
const RFC_KEY = "Jefe";
const RFC_MESSAGE = "what do ya want for nothing?";
const RFC_EXPECTED =
  "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";
const PROBE_PAYLOAD = "freeupper-rec-home-mmr-shadow-probe-v1";
// Exhaustive probe contract: status + booleans/null + checked_at.
// Nothing else (no SQLSTATE, digest, key material, raw error) may be
// persisted in the probe record or returned by action=probe.
const PROBE_FIELDS = ["status", "current_key_present",
  "current_key_format_ok", "previous_key_present",
  "previous_key_format_ok", "previous_hmac_agreement",
  "trigger_secret_present", "trigger_secret_distinct",
  "service_role_present", "rfc4231_ok", "hmac_agreement",
  "tamper_rejected", "checked_at"];

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: HEADERS });
}
// Constant-time for equal-length inputs; length itself is not secret
// here because both sides must be exactly 64 hex chars to proceed.
export function constantTimeEqual(a, b) {
  const x = enc.encode(String(a ?? "")), y = enc.encode(String(b ?? ""));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i % (x.length || 1)] || 0) ^ (y[i % (y.length || 1)] || 0);
  return diff === 0 && x.length === y.length;
}
function anonPinned(request, anonKey) {
  const auth = request.headers.get("Authorization") || "";
  const apikey = request.headers.get("apikey") || "";
  const match = /^Bearer ([^ ]+)$/.exec(auth);
  if (!match || apikey !== match[1]) return false;
  if (anonKey && match[1] === anonKey) return true;
  // Platform verify_jwt=true has already verified the signature; pin
  // the claims so a user JWT can never act as the scheduled trigger.
  try {
    const part = match[1].split(".")[1];
    if (!part) return false;
    const claims = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    return claims.role === "anon" && claims.ref === PROJECT_REF;
  } catch { return false; }
}
async function hmacHex(key, message) {
  const cryptoKey = await crypto.subtle.importKey("raw", enc.encode(key),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}
const sqlstate = error =>
  /^[0-9A-Z]{5}$/.test(error?.code || "") ? error.code : null;
const nonNegInt = v => Number.isSafeInteger(v) && v >= 0 ? v : null;

export function createRecHomeMmrShadowHandler({ createClient, env, now = () => new Date() }) {
  const get = name => env.get(name) || "";
  return async function handler(request) {
    const started = Date.now();
    const action = request.headers.get("X-FreeUpper-Action") || "";
    const done = (status, body) => {
      console.log(JSON.stringify({ fn: "rec-home-mmr-shadow",
        action: ACTIONS.has(action) ? action : "invalid",
        status: body.status || status, duration_ms: Date.now() - started }));
      return json(status, body);
    };
    if (request.method !== "POST") return done(405, { status: "method_not_allowed" });
    if (!ACTIONS.has(action)) return done(400, { status: "invalid_action" });
    if (Number(request.headers.get("content-length") || 0) > 0)
      return done(400, { status: "invalid_request" });

    const url = get("SUPABASE_URL"), anon = get("SUPABASE_ANON_KEY"),
      service = get("SUPABASE_SERVICE_ROLE_KEY"),
      trigger = get("REC_SHADOW_TRIGGER_SECRET"),
      current = get("REC_CURSOR_HMAC_KEY"),
      previous = get("REC_CURSOR_HMAC_KEY_PREVIOUS");
    if (!anonPinned(request, anon)) return done(403, { status: "forbidden" });
    const supplied = request.headers.get("X-FreeUpper-Worker-Secret") || "";
    if (!HEX64.test(trigger))
      return done(503, { status: "secret_unconfigured" });
    if (!HEX64.test(supplied) || !constantTimeEqual(supplied, trigger))
      return done(403, { status: "forbidden" });
    if (url !== PROJECT_URL || !service || !anon || service === anon)
      return done(503, { status: "secret_unconfigured" });
    // Separation invariant: the trigger secret lives in Cloudflare,
    // so it must never equal a cursor signing key. Probe records the
    // failure; other actions fail closed before any RPC.
    const triggerDistinct = !constantTimeEqual(trigger, current) &&
      !(previous && constantTimeEqual(trigger, previous));
    const db = createClient(url, service,
      { auth: { persistSession: false, autoRefreshToken: false } });

    if (action === "probe") {
      // Never calls the sampler, never writes sampling/aggregate data.
      // Only write: whitelisted boolean/status fields + checked_at to
      // the probe-status record, refreshed on failure too so a stale
      // pass can never masquerade as current.
      const status = {
        status: "fail",
        current_key_present: current.length > 0,
        current_key_format_ok: HEX64.test(current),
        previous_key_present: previous.length > 0,
        previous_key_format_ok: previous.length === 0 || HEX64.test(previous),
        previous_hmac_agreement: null,
        trigger_secret_present: true,
        trigger_secret_distinct: triggerDistinct,
        service_role_present: true,
        rfc4231_ok: false, hmac_agreement: false, tamper_rejected: false,
        checked_at: now().toISOString()
      };
      let rpcFailed = false;
      try {
        const rfc = await db.rpc("rec_hmac_sha256_hex",
          { p_key: RFC_KEY, p_message: RFC_MESSAGE });
        if (rfc.error) rpcFailed = true;
        else status.rfc4231_ok = rfc.data === RFC_EXPECTED;
        if (status.current_key_format_ok) {
          const local = await hmacHex(current, PROBE_PAYLOAD);
          const remote = await db.rpc("rec_hmac_sha256_hex",
            { p_key: current, p_message: PROBE_PAYLOAD });
          if (remote.error) rpcFailed = true;
          else status.hmac_agreement = constantTimeEqual(local, remote.data || "");
          const tampered = await hmacHex(current, PROBE_PAYLOAD + "-tampered");
          status.tamper_rejected = !constantTimeEqual(local, tampered);
        }
        if (previous && HEX64.test(previous)) {
          const local = await hmacHex(previous, PROBE_PAYLOAD);
          const remote = await db.rpc("rec_hmac_sha256_hex",
            { p_key: previous, p_message: PROBE_PAYLOAD });
          if (remote.error) rpcFailed = true;
          else status.previous_hmac_agreement =
            constantTimeEqual(local, remote.data || "");
        }
      } catch { rpcFailed = true; }
      const pass = status.trigger_secret_distinct && status.current_key_format_ok && status.previous_key_format_ok &&
        status.rfc4231_ok && status.hmac_agreement && status.tamper_rejected &&
        status.previous_hmac_agreement !== false && !rpcFailed;
      status.status = pass ? "pass" : "fail";
      const record = Object.fromEntries(
        PROBE_FIELDS.map(field => [field, status[field]]));
      // Narrow SECURITY DEFINER RPC: service_role has no general
      // rec_config write grant, and this typed call can only record
      // the fixed probe-status fields above.
      const { error } = await db.rpc("rec_record_shadow_probe_status", {
        p_status: record.status,
        p_current_key_present: record.current_key_present,
        p_current_key_format_ok: record.current_key_format_ok,
        p_previous_key_present: record.previous_key_present,
        p_previous_key_format_ok: record.previous_key_format_ok,
        p_previous_hmac_agreement: record.previous_hmac_agreement,
        p_trigger_secret_present: record.trigger_secret_present,
        p_trigger_secret_distinct: record.trigger_secret_distinct,
        p_service_role_present: record.service_role_present,
        p_rfc4231_ok: record.rfc4231_ok,
        p_hmac_agreement: record.hmac_agreement,
        p_tamper_rejected: record.tamper_rejected,
        p_checked_at: record.checked_at
      });
      if (error) return done(503, { status: "probe_record_failed" });
      return done(pass ? 200 : 503, record);
    }

    if (!triggerDistinct) return done(503, { status: "secret_unconfigured" });
    if (action === "prune") {
      // Retention owner; deliberately independent of the HMAC key and
      // sample switch so rollback can keep pruning until aggregates
      // age out. Deletes only candidate_mmr runs older than 30 days.
      const { data, error } = await db.rpc("rec_home_mmr_shadow_prune");
      if (error) return done(502, { status: "error",
        ...(sqlstate(error) ? { error_sqlstate: sqlstate(error) } : {}) });
      const deleted = nonNegInt(data);
      if (deleted === null) return done(502, { status: "invalid_response" });
      return done(200, { status: "ok", deleted });
    }

    // action=sample: previous key is never used or validated here.
    if (!HEX64.test(current)) return done(503, { status: "secret_unconfigured" });
    const { data, error } = await db.rpc("rec_home_mmr_shadow_sample",
      { p_hmac_key: current });
    if (error) return done(502, { status: "error",
      ...(sqlstate(error) ? { error_sqlstate: sqlstate(error) } : {}) });
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        !SAMPLE_STATUSES.has(data.status))
      return done(502, { status: "invalid_response" });
    // Whitelist with tolerance: extra fields are dropped, missing
    // optional fields become null, malformed counts are rejected.
    const ran = data.ran === undefined ? null : nonNegInt(data.ran);
    const sampledOut = data.sampled_out === undefined ? null : nonNegInt(data.sampled_out);
    const rate = data.sample_rate === undefined ? null : data.sample_rate;
    if ((data.ran !== undefined && ran === null) ||
        (data.sampled_out !== undefined && sampledOut === null) ||
        (rate !== null && !(typeof rate === "number" && rate >= 0 && rate <= 1)))
      return done(502, { status: "invalid_response" });
    const statuses = {};
    if (data.statuses !== undefined) {
      if (!data.statuses || typeof data.statuses !== "object" || Array.isArray(data.statuses))
        return done(502, { status: "invalid_response" });
      for (const [key, value] of Object.entries(data.statuses)) {
        if (!SAMPLE_STATUSES.has(key) || nonNegInt(value) === null)
          return done(502, { status: "invalid_response" });
        statuses[key] = value;
      }
    }
    return done(200, { status: data.status, ran, sampled_out: sampledOut,
      sample_rate: rate, statuses });
  };
}
