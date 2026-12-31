// Scheduled clock only for rec-home-mmr-shadow. Holds no HMAC key and
// no service-role credential; the trigger secret authenticates the
// invocation and SQL gates decide whether any comparison happens.
// Every branch is disabled unless its plain variable is exactly
// "true" (absent by default): merging auto-deploys these branches to
// freeupper-web, but disabled branches make no network call.
const EDGE_URL =
  "https://jmjtqidirpmnegzvmiaq.supabase.co/functions/v1/rec-home-mmr-shadow";
const HEX64 = /^[a-f0-9]{64}$/;
const SWITCH = {
  probe: "REC_SHADOW_PROBE_ENABLED",
  sample: "REC_SHADOW_TRIGGER_ENABLED",
  // Separate switch so rollback can stop sampling while monthly
  // retention pruning continues until aggregates age out.
  prune: "REC_SHADOW_PRUNE_ENABLED"
};

export async function runRecShadowTrigger(env, action, upstreamFetch = fetch) {
  const switchName = SWITCH[action];
  if (!switchName) return { action, status: "invalid_action" };
  if (env[switchName] !== "true") return { action, status: "disabled" };
  if (!HEX64.test(env.REC_SHADOW_TRIGGER_SECRET || "") || !env.SUPABASE_ANON_KEY) {
    console.log(JSON.stringify({ fn: "rec-shadow-trigger", action,
      status: "secret_unconfigured" }));
    return { action, status: "secret_unconfigured" };
  }
  const response = await upstreamFetch(EDGE_URL, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(30000),
    headers: { Authorization: "Bearer " + env.SUPABASE_ANON_KEY,
      apikey: env.SUPABASE_ANON_KEY, "X-FreeUpper-Action": action,
      "X-FreeUpper-Worker-Secret": env.REC_SHADOW_TRIGGER_SECRET }
  });
  await response.body?.cancel();
  console.log(JSON.stringify({ fn: "rec-shadow-trigger", action,
    status: response.ok ? "ok" : "upstream_" + response.status }));
  if (!response.ok) throw new Error("rec shadow trigger failed: " + response.status);
  return { action, status: "ok" };
}

// Exact-cron dispatch with failure isolation: protected maintenance,
// probe, sample and prune can never fail or delay each other, and an
// unknown cron does nothing.
export async function runScheduled(event, env, { maintenance, trigger }) {
  const jobs = [];
  if (event.cron === "*/5 * * * *") {
    jobs.push(["maintenance", () => maintenance(env)]);
    jobs.push(["probe", () => trigger(env, "probe")]);
  } else if (event.cron === "*/30 * * * *") {
    jobs.push(["sample", () => trigger(env, "sample")]);
  } else if (event.cron === "17 2 1 * *") {
    jobs.push(["prune", () => trigger(env, "prune")]);
  }
  const results = await Promise.allSettled(jobs.map(([, run]) => run()));
  return jobs.map(([name], i) => ({ name,
    status: results[i].status === "fulfilled" ? "ok" : "error" }));
}
