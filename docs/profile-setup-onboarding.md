# Profile setup onboarding rollout

This PR does not deploy anything and does not apply the Supabase migration.

## What changes

- New profiles inserted after the migration require identity, date of birth/home
  location, and gender before interest onboarding.
- Existing profiles are backfilled as `legacy_exempt`; no DOB is invented.
- `profile_setup` is the private source of truth for DOB, gender, detected
  signup location, and home location.
- `profiles.profile_country_code/profile_region` is editable display location
  only. It does not change home recommendations.
- Active sessions store country code, region/state, city, device type/label,
  OS, browser, first/last seen. Raw IP stays server-side.
- Cloudflare injects trusted geo/IP/user-agent metadata for session
  registration and setup completion. Browser-supplied trusted fields are
  stripped.

## Required secrets (names only)

Set the same value in both places; never commit it:

- Cloudflare API Worker: `FREEUPPER_TRUSTED_GEO_SECRET`
- Supabase Edge Functions: `FREEUPPER_TRUSTED_GEO_SECRET`

Existing Supabase function secrets `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` are also required by the Edge Functions.

## Rollout order

1. Set `FREEUPPER_TRUSTED_GEO_SECRET` in Cloudflare API Worker and Supabase.
2. Apply `supabase/migrations/20261226094500_profile_setup_onboarding.sql` to
   staging first; verify existing users are `legacy_exempt`.
3. Deploy `manage-sessions` and `complete-profile-setup` Edge Functions.
4. Deploy API Worker, then web Worker (`/api/geo`), then frontend.
5. Test new Google user, new email user, returning user, existing user,
   interrupted setup, username race, under-13, 13–17, adult, VPN/wrong
   detection, travel/session-location change, profile-location edit, session
   revoke, and direct spoof attempts.
6. Monitor onboarding completion, RPC errors, session registration errors, and
   age-band distribution before widening rollout.

## Remaining work not in this PR

- Feed candidate pools by home/current location, persistent seen-post
  exclusion, viral breakout scoring, and post age/safety classification for
  teen-safe filtering. This PR exposes session `location_changed` and a feed
  refresh event as the hook.
- DOB correction workflow for locked dates of birth.
- Session/IP retention cleanup job.
- Removing legacy `profiles.dob/gender/country` after all readers migrate.

## Mock-up redo + hidden location (follow-up PR)

- The 3 screens follow Mia's UI/UX mock-up code (CSS variables, waves,
  brand, progress, avatar, fields, DOB wheel picker, gender cards, safe
  line). Missing mock-up image assets are inline SVG art in the same
  layout box.
- Detected country/state/IP are never shown in onboarding and never
  supplied by the client. `save_onboarding_dob(p_dob)` saves DOB alone;
  trusted completion sets the locked home location from the first
  detected signup location. Profile-settings country selection remains
  display-only and cannot change it.
- Recommendations blend locked home location with currently detected
  session location client-side, matched only against authors' public
  display location. Server-side candidate pools by private home/current
  location, viral breakout, and teen-safe classification remain future
  work.
- Active Sessions shows the session's current detected location, falling
  back to the first detected signup location, plus device label/browser.
  Raw IP is never returned.
- Rollout order for this follow-up: apply
  `20261226193000_hidden_location_onboarding.sql` first, deploy
  `manage-sessions`, then merge/deploy the frontend.
