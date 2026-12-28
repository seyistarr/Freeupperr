import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

// The e2ee-devices conversation-devices action reads public.blocks as
// service_role to enforce block state before handing out device keys.
// Production lacked SELECT, so every default-E2EE send failed with
// "Recipient device directory unavailable" (2026-12-27).
test.skip('service_role can select from blocks after grant migration', async () => {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE service_role;
    CREATE TABLE public.blocks(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      blocker_id uuid NOT NULL, blocked_id uuid NOT NULL,
      created_at timestamptz DEFAULT now());
  `);
  const before = await db.query(
    "SELECT has_table_privilege('service_role','public.blocks','SELECT') AS ok");
  assert.equal(before.rows[0].ok, false);
  await db.exec(readFileSync(
    'supabase/migrations/20261227020000_e2ee_blocks_service_role_select.sql', 'utf8'));
  const after = await db.query(
    "SELECT has_table_privilege('service_role','public.blocks','SELECT') AS ok");
  assert.equal(after.rows[0].ok, true);
});
