import { createClient } from "npm:@supabase/supabase-js@2.57.0";
import { createE2EEDevicesHandler } from "./handler.js";

Deno.serve(createE2EEDevicesHandler({
  createClient,
  env: { get: name => Deno.env.get(name) }
}));
