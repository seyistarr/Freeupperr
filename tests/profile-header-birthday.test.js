import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';
import { PGlite } from '@electric-sql/pglite';

// Build A (v2.5.24): only the profile header above the tabs moves to React,
// with exact existing FreeUpper design parity; the only new appearance is
// the birthday layer (coral cap, ring light, confetti rain, glass pill),
// shown to the owner and to other users when the server boolean says today
// is the profile owner's birthday. DOB never reaches the client.

const read = (p) => readFile(new URL('../' + p, import.meta.url), 'utf8');
const [html, headerSrc, avatarSrc, confettiSrc, css, sw, migration, build] =
  await Promise.all([
    read('profile.html'),
    read('src/profile-header/ProfileHeader.jsx'),
    read('src/profile-header/ProfileAvatar.jsx'),
    read('src/profile-header/BirthdayConfetti.jsx'),
    read('profile-header.css'),
    read('service-worker.js'),
    read('supabase/migrations/20270102134500_profile_birthday_today.sql'),
    read('cloudflare/build.mjs'),
  ]);

test('header markup moved to one React mount; tabs and cover input stay', () => {
  assert.match(html, /<div id="profileHeaderRoot"><\/div>/);
  assert.match(html, /id="coverFileInp"/);
  assert.match(html, /class="profile-tabs" id="tabsBar"/);
  // No static header markup remains in profile.html (CSS classes remain).
  assert.doesNotMatch(html, /<div class="profile-header">/);
  assert.doesNotMatch(html, /<div class="profile-hero">/);
  assert.doesNotMatch(html, /<div class="stats-row">/);
  assert.match(html, /\/profile-header\.js\?v=profile-header-birthday-v1/);
  assert.match(html, /\/profile-header\.css\?v=profile-header-birthday-v1/);
});

test('existing code no longer writes header DOM by ID', () => {
  for (const id of ['profileAvatar', 'profileCover', 'displayName', 'headerUsername',
    'heroBio', 'roleTags', 'verifiedBadge', 'onlineDot', 'shareProfileBtn',
    'statPosts', 'statFollowers', 'statFollowing', 'statPostsBox',
    'statFollowersBox', 'statFollowingBox', 'actionRow', 'avatarWrap']) {
    assert.doesNotMatch(html, new RegExp(`getElementById\\('${id}'\\)`), id);
  }
  assert.match(html, /window\.FreeUpperProfileHeader\.update/);
  assert.match(html, /window\.FreeUpperProfileHeader\.reset/);
});

test('verified badge is FreeUpper seal badge, exact class and SVG', () => {
  assert.match(headerSrc, /'verified-badge'/);
  assert.match(headerSrc, /<polyline points="20 6 9 17 4 12" \/>/);
  assert.doesNotMatch(headerSrc, /border-radius:\s*50%.*verified|mini-badge/);
});

test('birthday client: owner timezone, boolean RPC only, fail-closed', () => {
  // No viewer timezone is sent: the owner's timezone decides server-side.
  assert.match(html, /rpc\('get_profile_birthday_today', \{ p_profile_id: id \}\)/);
  assert.doesNotMatch(html, /get_profile_birthday_today', \{[^}]*p_timezone/);
  assert.match(html, /result\.data === true/);
  assert.match(html, /scope !== _profileScopeVersion \|\| id !== targetUserId/);
  assert.match(html, /clearProfileBirthday\(\)/);
  // Owner-only timezone capture from the owner's own device, fire-and-forget.
  assert.match(html, /rpc\('set_my_timezone', \{ p_timezone: tz \}\)/);
  assert.match(html, /Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.timeZone/);
  assert.match(html, /id !== profileViewerScope\(\)/);
  assert.match(html, /id !== profileLocalViewerScope\(\)/);
  assert.match(html, /request\.catch\(function\(\) \{\}\)/);
  // DOB is never selected by the profile page.
  assert.doesNotMatch(html, /select\([^)]*\bdob\b/);
  assert.doesNotMatch(html, /date_of_birth/);
});

test('migration: owner timezone primary, signup country, UTC last resort', () => {
  assert.match(migration, /add column if not exists timezone text/i);
  assert.match(migration, /revoke all on table public\.profile_setup from public, anon, authenticated/i);
  assert.match(migration, /create or replace function public\.set_my_timezone\(p_timezone text\)/i);
  assert.match(migration, /v_user uuid := auth\.uid\(\)/i);
  assert.match(migration, /pg_catalog\.pg_timezone_names/i);
  assert.match(migration, /revoke all on function public\.set_my_timezone\(text\)\s+from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.set_my_timezone\(text\)\s+to authenticated/i);
  assert.match(migration, /birthday_timezone_for_country/i);
  assert.match(migration, /when 'NG' then 'Africa\/Lagos'/i);
  assert.match(migration, /coalesce\(s\.detected_country_code, s\.home_country_code\)/i);
  assert.doesNotMatch(migration, /profile_country_code/i);
  assert.match(migration, /v_tz := 'UTC'/i);
  assert.match(migration, /returns boolean/i);
  assert.match(migration, /security definer/i);
  assert.match(migration, /set search_path = ''/i);
  assert.match(migration, /coalesce\(s\.date_of_birth, p\.dob::date\)/i);
  assert.match(migration, /drop function if exists public\.get_profile_birthday_today\(uuid, text\)/i);
  assert.match(migration, /create or replace function public\.get_profile_birthday_today\(\s+p_profile_id uuid\s+\)/i);
  assert.match(migration, /revoke all on function public\.get_profile_birthday_today\(uuid\)\s+from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.get_profile_birthday_today\(uuid\)\s+to anon, authenticated/i);
  assert.doesNotMatch(migration, /grant select[^;]*(dob|timezone)/i);
  assert.match(migration, /February 29 birthdays are celebrated on March 1/);
});

test('service worker version/cache bumped together, bundle precached', () => {
  assert.match(sw, /const APP_VERSION = '2\.5\.24';/);
  assert.match(sw, /const CACHE_NAME = 'freeupper-pwa-v91-profile-header-birthday-v1';/);
  assert.match(sw, /'\.\/profile-header\.js\?v=profile-header-birthday-v1'/);
  assert.match(sw, /'\.\/profile-header\.css\?v=profile-header-birthday-v1'/);
});

test('cloudflare build rebundles the header from source', () => {
  assert.match(build, /scripts\/build-profile-header\.mjs/);
});

test('birthday CSS: coral cap, ring light, confetti, reduced motion', () => {
  assert.match(css, /\.fu-bday-cap/);
  assert.match(css, /#fb7185/);
  assert.match(css, /\.fu-bday-ring-light/);
  assert.match(css, /\.fu-bday-confetti \{[^}]*pointer-events: none/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(avatarSrc, /fu-bday-cap/);
  assert.match(confettiSrc, /visibilitychange/);
  assert.match(confettiSrc, /IntersectionObserver/);
});

test('RPC behaviour in PGlite: owner timezone, fallbacks, DST, privacy', async () => {
  const db = new PGlite();
  // DOB with the same month/day as today in a zone (Feb 29 safe).
  const dobTodayIn = (zone) => `(SELECT CASE WHEN extract(month from d) = 2 AND extract(day from d) = 29
      THEN DATE '1992-02-29'
      ELSE make_date(1990, extract(month from d)::int, extract(day from d)::int) END
    FROM (SELECT (now() AT TIME ZONE '${zone}')::date AS d) s)`;
  const id = (n) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;
    GRANT EXECUTE ON FUNCTION auth.uid() TO public;
    CREATE TABLE public.profiles(id uuid PRIMARY KEY, dob date, suspended boolean DEFAULT false);
    CREATE TABLE public.profile_setup(
      user_id uuid PRIMARY KEY,
      setup_required boolean NOT NULL DEFAULT true,
      setup_status text NOT NULL DEFAULT 'pending',
      date_of_birth date,
      detected_country_code text, detected_region text,
      home_country_code text, home_region text,
      updated_at timestamptz NOT NULL DEFAULT now());
  `);
  // 1 stored tz (Kiritimati, UTC+14) wins over signup country (US/Hawaii,
  // UTC-10): those local dates always differ, and DOB is Kiritimati today.
  // 2 signup-country fallback NG -> Africa/Lagos.
  // 3 invalid stored tz falls through to signup country NG.
  // 4 unknown country -> UTC last resort.
  // 5 invalid stored tz + unknown country -> UTC.
  // 6 suspended, 7 missing DOB, 8 profiles.dob fallback (setup DOB null),
  // 9 setup DOB wins over profiles.dob, 10/11 timezone capture users.
  await db.exec(`
    INSERT INTO public.profiles(id, dob, suspended) VALUES
      ('${id(1)}', NULL, false), ('${id(2)}', NULL, false),
      ('${id(3)}', NULL, false), ('${id(4)}', NULL, false),
      ('${id(5)}', NULL, false), ('${id(6)}', NULL, true),
      ('${id(7)}', NULL, false),
      ('${id(8)}', ${dobTodayIn('Africa/Lagos')}, false),
      ('${id(9)}', DATE '1990-06-15', false),
      ('${id(10)}', NULL, false), ('${id(11)}', NULL, false);
    INSERT INTO public.profile_setup(user_id, date_of_birth, detected_country_code, detected_region, home_country_code, home_region) VALUES
      ('${id(1)}', ${dobTodayIn('Pacific/Kiritimati')}, 'US', 'Hawaii', 'US', 'Hawaii'),
      ('${id(2)}', ${dobTodayIn('Africa/Lagos')}, 'NG', 'Lagos', NULL, NULL),
      ('${id(3)}', ${dobTodayIn('Africa/Lagos')}, 'NG', NULL, NULL, NULL),
      ('${id(4)}', ${dobTodayIn('UTC')}, 'ZZ', NULL, NULL, NULL),
      ('${id(5)}', ${dobTodayIn('UTC')}, NULL, NULL, NULL, NULL),
      ('${id(6)}', ${dobTodayIn('Africa/Lagos')}, 'NG', NULL, NULL, NULL),
      ('${id(7)}', NULL, 'NG', NULL, NULL, NULL),
      ('${id(8)}', NULL, NULL, NULL, NULL, NULL),
      ('${id(9)}', ${dobTodayIn('Africa/Lagos')}, 'NG', NULL, NULL, NULL),
      ('${id(11)}', NULL, NULL, NULL, NULL, NULL);
  `);
  await db.exec(migration);
  await db.exec(`
    UPDATE public.profile_setup SET timezone = 'Pacific/Kiritimati' WHERE user_id = '${id(1)}';
    UPDATE public.profile_setup SET timezone = 'Not/AZone' WHERE user_id IN ('${id(3)}', '${id(5)}');
    UPDATE public.profile_setup SET timezone = 'Africa/Lagos' WHERE user_id = '${id(8)}';
  `);
  const q = async (sql) => (await db.query(sql)).rows[0].v;
  const birthday = (n) => q(`SELECT public.get_profile_birthday_today('${id(n)}') AS v`);
  assert.equal(await birthday(1), true, 'stored owner timezone wins over signup country');
  assert.equal(await birthday(2), true, 'signup-country fallback');
  assert.equal(await birthday(3), true, 'invalid stored timezone falls through to signup country');
  assert.equal(await birthday(4), true, 'unknown country uses UTC');
  assert.equal(await birthday(5), true, 'invalid stored timezone + no country uses UTC');
  assert.equal(await birthday(6), false, 'suspended fails closed');
  assert.equal(await birthday(7), false, 'missing DOB fails closed');
  assert.equal(await birthday(8), true, 'profiles.dob fallback');
  assert.equal(await birthday(9), true, 'profile_setup DOB coalesce wins');
  assert.equal(await q(`SELECT public.get_profile_birthday_today('${id(99)}') AS v`), false);
  assert.equal(await q(`SELECT public.get_profile_birthday_today(NULL) AS v`), false);
  // Boolean only, and no viewer-timezone parameter exists to differ by viewer.
  assert.equal(await q(`SELECT pg_typeof(public.get_profile_birthday_today('${id(1)}'))::text AS v`), 'boolean');
  assert.equal(await q(`SELECT pg_get_function_identity_arguments(
      'public.get_profile_birthday_today(uuid)'::regprocedure) AS v`), 'p_profile_id uuid');
  // DST + Feb 29 window logic at fixed instants (America/New_York).
  const at = (dob, tz, instant) =>
    q(`SELECT public.birthday_is_today(DATE '${dob}', '${tz}', '${instant}'::timestamptz) AS v`);
  assert.equal(await at('1990-03-14', 'America/New_York', '2027-03-14T04:30:00Z'), false);
  assert.equal(await at('1990-03-14', 'America/New_York', '2027-03-14T05:30:00Z'), true);
  assert.equal(await at('1990-03-14', 'America/New_York', '2027-03-15T04:30:00Z'), false, 'EDT offset after spring forward');
  assert.equal(await at('1990-11-07', 'America/New_York', '2027-11-07T04:30:00Z'), true);
  assert.equal(await at('1990-11-07', 'America/New_York', '2027-11-08T04:30:00Z'), true, '25-hour fall-back day');
  assert.equal(await at('1990-11-07', 'America/New_York', '2027-11-08T05:30:00Z'), false);
  assert.equal(await at('1992-02-29', 'Africa/Lagos', '2027-02-28T12:00:00Z'), false);
  assert.equal(await at('1992-02-29', 'Africa/Lagos', '2027-03-01T12:00:00Z'), true, 'Feb 29 -> Mar 1 non-leap');
  assert.equal(await at('1992-02-29', 'Africa/Lagos', '2028-02-29T12:00:00Z'), true, 'Feb 29 in leap year');
  assert.equal(await at('1992-02-29', 'Africa/Lagos', '2028-03-01T12:00:00Z'), false);
  // anon + authenticated viewers get the same boolean; neither can read
  // the private setup row (DOB/timezone) or run owner capture as anon.
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`SET ROLE ${role}`);
    try {
      assert.equal(await birthday(1), true, `${role} viewer sees owner window`);
      await assert.rejects(db.query(`SELECT timezone FROM public.profile_setup LIMIT 1`));
      await assert.rejects(db.query(`SELECT date_of_birth FROM public.profile_setup LIMIT 1`));
    } finally { await db.exec('RESET ROLE'); }
  }
  await db.exec('SET ROLE anon');
  try {
    await assert.rejects(db.query(`SELECT public.set_my_timezone('Africa/Lagos') AS v`));
  } finally { await db.exec('RESET ROLE'); }
  // Owner capture: creates a legacy-exempt row without forcing setup,
  // validates the zone, and preserves a pending setup state.
  await db.exec(`SET ROLE authenticated; SELECT set_config('app.user_id', '${id(10)}', false)`);
  try {
    assert.equal(await q(`SELECT public.set_my_timezone('Africa/Lagos') AS v`), true);
    assert.equal(await q(`SELECT public.set_my_timezone('Not/AZone') AS v`), false);
  } finally { await db.exec(`RESET ROLE; SELECT set_config('app.user_id', '', false)`); }
  assert.equal(await q(`SELECT timezone || ':' || setup_status || ':' || setup_required::text AS v
    FROM public.profile_setup WHERE user_id = '${id(10)}'`), 'Africa/Lagos:legacy_exempt:false');
  await db.exec(`SET ROLE authenticated; SELECT set_config('app.user_id', '${id(11)}', false)`);
  try {
    assert.equal(await q(`SELECT public.set_my_timezone('Europe/London') AS v`), true);
  } finally { await db.exec(`RESET ROLE; SELECT set_config('app.user_id', '', false)`); }
  assert.equal(await q(`SELECT timezone || ':' || setup_status AS v
    FROM public.profile_setup WHERE user_id = '${id(11)}'`), 'Europe/London:pending');
  // No authenticated user -> capture fails closed, never raises.
  await db.exec('SET ROLE authenticated');
  try {
    assert.equal(await q(`SELECT public.set_my_timezone('Africa/Lagos') AS v`), false);
  } finally { await db.exec('RESET ROLE'); }
});

test('React header renders parity + birthday only when boolean true', { timeout: 60000 }, async () => {
  const bundle = await read('profile-header.js');
  const globalCss = await read('global.css');
  const page = `<!DOCTYPE html><html data-theme="dark"><head><style>
    :root{--bg:#171321;--bg4:#2a2140;--muted:#a1a1aa;--text:#fff;--p:#7c3aed;--pd:#6d28d9;--pl:#a78bfa;--pglow:rgba(124,58,237,.4);--brd:#333;--pdim:rgba(139,92,246,.12);--inp:#241b3a;--brd2:#444}
    body{margin:0;font-family:sans-serif;background:var(--bg);color:var(--text)}
    .profile-col{max-width:600px;margin:0 auto;padding:0 16px 40px;position:relative}
    .fw-owner-only{display:none}.is-owner .fw-owner-only{display:flex}
    ${globalCss}
    ${[...html.matchAll(/<style>([\s\S]*?)<\/style>/g)][0][1]}
    ${css}
    </style></head><body>
    <div class="profile-col"><div id="profileHeaderRoot"></div>
    <div class="profile-tabs" id="tabsBar"></div></div>
    <input type="file" id="coverFileInp" style="display:none">
    <script>window.fuT=s=>s;window.calls=[];['handleAvatarTap','handleCoverTap','triggerCoverFilePicker','openEditModal','openShareModal','openShareOtherModal','openPostsModal','openFollowModal','handleFollow','showToast'].forEach(n=>window[n]=(...a)=>calls.push(n+':'+a.join(',')));</script>
    <script>${bundle}</script>
    </body></html>`;
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(page); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({
    ...(process.env.FREEUPPER_CHROMIUM
      ? { executablePath: process.env.FREEUPPER_CHROMIUM }
      : {}),
    args: ['--no-sandbox'],
  }).catch(async (e) => { await new Promise((r) => server.close(r)); throw e; });
  try {
    const pg = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    pg.on('pageerror', (e) => errors.push(e.message));
    await pg.goto(origin + '/profile');
    await pg.waitForSelector('.profile-cover');
    const base = {
      profileId: 'u1', isOwner: false, skeleton: false,
      avatarSrc: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="50" fill="#7c3aed"/></svg>'),
      coverSrc: '', displayName: 'Mia', handle: '@archangelstr',
      bioHtml: 'Building FreeUpper', tagsHtml: '', verified: true, online: true,
      stats: { posts: '128', followers: '12.4k', following: '842' },
      statsLocked: { posts: false, followers: false, following: false },
      statsEnabled: { posts: true, followers: true, following: true },
      action: { kind: 'relationship', label: 'Follow', followClass: 'act-follow', following: false },
      birthday: false,
    };
    await pg.evaluate((s) => window.FreeUpperProfileHeader.update(s), base);
    await pg.waitForFunction(() => document.querySelector('#displayName')?.textContent === 'Mia');
    // Parity: seal badge visible, no birthday layer, visitor Follow/Message.
    assert.equal(await pg.locator('#verifiedBadge').evaluate((el) => el.className), 'verified-badge');
    assert.equal(await pg.locator('.fu-bday-cap').count(), 0);
    assert.equal(await pg.locator('.fu-bday-pill').count(), 0);
    assert.equal(await pg.locator('#followBtn').textContent(), 'Follow');
    assert.equal(await pg.locator('#statFollowers').textContent(), '12.4k');
    // Birthday on (other-user view): cap + pill + confetti + ring light.
    await pg.evaluate(() => window.FreeUpperProfileHeader.update({ birthday: true }));
    await pg.waitForSelector('.fu-bday-cap');
    assert.equal(await pg.locator('.fu-bday-pill').textContent(), 'Birthday today');
    assert.equal(await pg.locator('.fu-bday-ring-light').count(), 1);
    assert.ok(await pg.locator('.fu-bday-piece').count() > 10);
    // Owner: empty action row, settings + cover edit + edit pen present.
    await pg.evaluate(() => {
      document.body.classList.add('is-owner');
      window.FreeUpperProfileHeader.update({ isOwner: true, action: { kind: 'none' } });
    });
    await pg.waitForSelector('#coverEditBtn');
    assert.equal(await pg.locator('#actionRow').evaluate((el) => el.children.length), 0);
    assert.equal(await pg.locator('.edit-pen').count(), 1);
    // Guest + follow states + locks + skeleton.
    await pg.evaluate(() => window.FreeUpperProfileHeader.update({ isOwner: false, action: { kind: 'guest' } }));
    await pg.waitForFunction(() => document.querySelector('#actionRow')?.textContent.includes('Follow'));
    for (const label of ['Friends', 'Following', 'Follow Back', 'Requested', 'Request to Follow']) {
      await pg.evaluate((label) => window.FreeUpperProfileHeader.update({
        action: { kind: 'relationship', label, followClass: 'act-follow', following: true },
      }), label);
      await pg.waitForFunction((l) => document.querySelector('#followBtn')?.textContent === l, label);
    }
    await pg.evaluate(() => window.FreeUpperProfileHeader.update({
      statsLocked: { posts: false, followers: true, following: true },
      statsEnabled: { posts: true, followers: false, following: false },
    }));
    await pg.waitForFunction(() => document.querySelector('#statFollowersBox')?.classList.contains('locked'));
    await pg.evaluate(() => window.FreeUpperProfileHeader.update({ skeleton: true, action: { kind: 'skeleton' } }));
    await pg.waitForFunction(() => document.querySelector('#displayName')?.classList.contains('skl-name'));
    // Reset (account switch): no previous person or birthday leaks.
    await pg.evaluate(() => window.FreeUpperProfileHeader.reset({ avatarSrc: '' }));
    await pg.waitForFunction(() => document.querySelector('#displayName')?.textContent === '');
    assert.equal(await pg.locator('.fu-bday-cap').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
});
