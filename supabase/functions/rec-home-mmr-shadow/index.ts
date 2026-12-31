import { createClient } from "npm:@supabase/supabase-js@2.57.0";
import { createRecHomeMmrShadowHandler } from "./handler.js";

// Deployment is a separate Mia approval. There is no
// supabase/config.toml in this repo, so nothing in source enforces
// JWT verification: the deploy operation itself MUST explicitly pass
// verify_jwt: true (never rely on a default), and immediately after
// deploying, list_edge_functions must show this slug with
// verify_jwt === true before any secret is provisioned. See the
// deployment runbook in
// docs/recommendation-mmr-secret-architecture.md. Merging this code
// provisions no secret and enables nothing: SQL shadow/serving flags
// stay off until Mia approves each activation step.
Deno.serve(createRecHomeMmrShadowHandler({
  createClient,
  env: { get: (name: string) => Deno.env.get(name) }
}));
