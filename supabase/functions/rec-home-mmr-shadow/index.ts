import { createClient } from "npm:@supabase/supabase-js@2.57.0";
import { createRecHomeMmrShadowHandler } from "./handler.js";

// Deploy separately with verify_jwt=true (no supabase/config.toml in
// this repo, so that setting must be verified on the deployed
// function). Merging this code provisions no secret and enables
// nothing: SQL shadow/serving flags stay off until Mia approves each
// activation step.
Deno.serve(createRecHomeMmrShadowHandler({
  createClient,
  env: { get: (name: string) => Deno.env.get(name) }
}));
