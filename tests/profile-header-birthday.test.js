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

test('birthday client: boolean RPC only, fail-closed, scope-guarded', () => {
  assert.match(html, /rpc\('get_profile_birthday_today'/);
  assert.match(html, /result\.data === true/);
  assert.match(html, /scope !== _profileScopeVersion \|\| id !== targetUserId/);
  assert.match(html, /clearProfileBirthday\(\)/);
  // DOB is never selected by the profile page.
  assert.doesNotMatch(html, /select\([^)]*\bdob\b/);
  assert.doesNotMatch(html, /date_of_birth/);
});

test('migration: boolean only, definer, search_path, anon+authenticated', () => {
  assert.match(migration, /returns boolean/i);
  assert.match(migration, /security definer/i);
  assert.match(migration, /set search_path = ''/i);
  assert.match(migration, /coalesce\(s\.date_of_birth, p\.dob::date\)/i);
  assert.match(migration, /revoke all on function public\.get_profile_birthday_today\(uuid, text\)\s+from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.get_profile_birthday_today\(uuid, text\)\s+to anon, authenticated/i);
  assert.doesNotMatch(migration, /grant select[^;]*dob/i);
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

test('RPC behaviour in PGlite: today, coalesce, suspended, invalid tz, grants', async () => {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE TABLE public.profiles(id uuid PRIMARY KEY, dob date, suspended boolean DEFAULT false);
    CREATE TABLE public.profile_setup(user_id uuid PRIMARY KEY, date_of_birth date);
    INSERT INTO public.profiles(id, dob, suspended) VALUES
      ('00000000-0000-4000-8000-000000000001', NULL, false),
      ('00000000-0000-4000-8000-000000000002', '1990-06-15', false),
      ('00000000-0000-4000-8000-000000000003', NULL, true),
      ('00000000-0000-4000-8000-000000000004', NULL, false);
    INSERT INTO public.profile_setup(user_id, date_of_birth) VALUES
      ('00000000-0000-4000-8000-000000000001', (now() AT TIME ZONE 'Africa/Lagos')::date - interval '30 years'),
      ('00000000-0000-4000-8000-000000000003', (now() AT TIME ZONE 'Africa/Lagos')::date - interval '30 years');
  `);
  await db.exec(migration);
  const q = async (sql) => (await db.query(sql)).rows[0].v;
  // Birthday today via profile_setup coalesce.
  assert.equal(await q(`SELECT public.get_profile_birthday_today('00000000-0000-4000-8000-000000000001','Africa/Lagos') AS v`), true);
  // Not birthday (June 15 unless today is June 15 in Lagos — guard).
  const june15 = await q(`SELECT (extract(month from (now() AT TIME ZONE 'Africa/Lagos'))=6 AND extract(day from (now() AT TIME ZONE 'Africa/Lagos'))=15) AS v`);
  assert.equal(await q(`SELECT public.get_profile_birthday_today('00000000-0000-4000-8000-000000000002','Africa/Lagos') AS v`), june15);
  // Suspended and missing DOB and unknown profile fail closed.
  assert.equal(await q(`SELECT public.get_profile_birthday_today('00000000-0000-4000-8000-000000000003','Africa/Lagos') AS v`), false);
  assert.equal(await q(`SELECT public.get_profile_birthday_today('00000000-0000-4000-8000-000000000004','Africa/Lagos') AS v`), false);
  assert.equal(await q(`SELECT public.get_profile_birthday_today('00000000-0000-4000-8000-000000000099','Africa/Lagos') AS v`), false);
  // Invalid timezone fails closed, never errors.
  assert.equal(await q(`SELECT public.get_profile_birthday_today('00000000-0000-4000-8000-000000000001','Not/AZone') AS v`), false);
  assert.equal(await q(`SELECT public.get_profile_birthday_today(NULL,'Africa/Lagos') AS v`), false);
  // anon + authenticated can execute; result type is boolean only.
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`SET ROLE ${role}`);
    try {
      assert.equal(await q(`SELECT public.get_profile_birthday_today('00000000-0000-4000-8000-000000000001','Africa/Lagos') AS v`), true);
    } finally { await db.exec('RESET ROLE'); }
  }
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
