import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

const read = path => readFile(path, 'utf8');

test('notifications redesign wiring is scoped and release-coupled', async () => {
  const [html, css, js, sw, settings, en] = await Promise.all([
    read('notification.html'), read('notifications.css'), read('notification.js'),
    read('service-worker.js'), read('settings.html'), read('locales/en.json')
  ]);
  assert.match(html, /<body class="notifications-page">/);
  assert.match(html, /href="\/notifications\.css\?v=floating-pill-nav-v1"/);
  assert.match(html, /src="notification\.js\?v=post-show-more-v1"/);
  assert.doesNotMatch(html, /<style>/);
  for (const id of ['bellBadge', 'tabBadge', 'filters', 'listRoot']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /bottom-nav\.css/);
  assert.match(html, /side-nav\.css\?v=theme-aware-pill-v1/);
  assert.match(html, /href="\/settings"/);

  // The supplied sheet's global reset/button/svg/token rules are scoped to
  // this page so shared navigation and auth surfaces keep their own styles.
  assert.doesNotMatch(css, /(^|\n)\s*(\*|button|svg|:root|html\s*,\s*body)\s*[,{]/);
  assert.match(css, /body\.notifications-page \.col :where\(button\)/);
  assert.match(css, /html\[data-theme="light"\] body\.notifications-page/);
  assert.match(css, /\.skeleton-row/);
  assert.match(css, /\.skl\.av/);
  assert.match(css, /\.t-follow \{ background: #22c55e; \}/);
  assert.match(css, /\.t-mention \{ background: #60a5fa; \}/);
  assert.match(css, /@media \(max-width: 370px\)/);

  assert.match(js, /let activeFilter = 'all';/);
  assert.match(js, /comments: r => r\.type === 'comment' \|\| r\.type === 'reply'/);
  assert.match(js, /data-ids="\$\{attr\(g\.ids\.join\(','\)\)\}"/);
  assert.match(js, /notificationTypeClass\(g\.type\)/);
  assert.match(js, /safeMediaUrl\(post\.media_url\)/);
  assert.match(js, /aria-haspopup="menu"/);
  assert.match(js, /e\.key !== 'Escape'/);
  assert.match(js, /Could not mark as read/);

  assert.match(sw, /APP_VERSION = '2\.5\.24'/);
  assert.match(sw, /CACHE_NAME = 'freeupper-pwa-v91-profile-header-birthday-v1'/);
  for (const asset of ['./notification.html', './notifications.css?v=floating-pill-nav-v1', './notification.js?v=post-show-more-v1']) {
    assert.ok(sw.includes(`'${asset}'`), asset);
  }
  assert.match(settings, /id="fuAppVersionBadge">v2\.5\.24</);
  const locale = JSON.parse(en);
  for (const key of [
    'Stay connected with what matters on FreeUpper 💜', 'Notification filters', 'All', 'Follows',
    'Your notifications are private and secure', 'View profile', 'Mark as read', 'Nothing here yet'
  ]) assert.equal(locale[key], key);
});

const mockScript = `
window.__profileOpens = [];
window.__updates = [];
window.__markError = false;
window.fuT = key => key;
window.Router = { openProfile: id => window.__profileOpens.push(id) };
const mockMode = localStorage.getItem('notificationMockMode') || 'ready';
window.AuthUser = {
  getCurrentUser: () => mockMode === 'auth' ? null : ({ id: 'me', isLoggedIn: true }),
  openModal: kind => { window.__authModal = kind; },
  onChange: () => {}
};
const now = Date.now();
const iso = ms => new Date(now - ms).toISOString();
const rows = [
  {id:'n-like-1',actor_id:'actor-a',type:'like',post_id:'post-1',comment_id:null,read:false,created_at:iso(60_000)},
  {id:'n-like-2',actor_id:'actor-b',type:'like',post_id:'post-1',comment_id:null,read:true,created_at:iso(120_000)},
  {id:'n-like-1-duplicate',actor_id:'actor-a',type:'like',post_id:'post-1',comment_id:null,read:false,created_at:iso(150_000)},
  {id:'n-like-3',actor_id:'actor-c',type:'like',post_id:'post-1',comment_id:null,read:true,created_at:iso(160_000)},
  {id:'n-like-4',actor_id:'actor-d',type:'like',post_id:'post-1',comment_id:null,read:true,created_at:iso(170_000)},
  {id:'n-like-same-name-1',actor_id:'actor-a',type:'like',post_id:'post-4',comment_id:null,read:true,created_at:iso(200_000)},
  {id:'n-like-same-name-2',actor_id:'actor-a2',type:'like',post_id:'post-4',comment_id:null,read:true,created_at:iso(210_000)},
  {id:'n-like-same-name-duplicate',actor_id:'actor-a',type:'like',post_id:'post-4',comment_id:null,read:true,created_at:iso(220_000)},
  {id:'n-like-missing-1',actor_id:'actor-missing-1',type:'like',post_id:'post-5',comment_id:null,read:true,created_at:iso(230_000)},
  {id:'n-like-missing-2',actor_id:'actor-missing-2',type:'like',post_id:'post-5',comment_id:null,read:true,created_at:iso(240_000)},
  {id:'n-like-missing-duplicate',actor_id:'actor-missing-1',type:'like',post_id:'post-5',comment_id:null,read:true,created_at:iso(250_000)},
  {id:'n-comment',actor_id:'actor-c',type:'comment',post_id:'post-2',comment_id:'comment-1',read:false,created_at:iso(180_000)},
  {id:'n-reply',actor_id:'actor-d',type:'reply',post_id:'post-2',comment_id:'comment-2',read:true,created_at:iso(86_400_000)},
  {id:'n-mention-comment',actor_id:'actor-e',type:'mention',post_id:'post-2',comment_id:'comment-3',read:false,created_at:iso(90_000_000)},
  {id:'n-mention-post',actor_id:'actor-f',type:'mention',post_id:'post-3',comment_id:null,read:true,created_at:iso(3*86_400_000)},
  {id:'n-follow',actor_id:'actor-g',type:'follow',post_id:null,comment_id:null,read:false,created_at:iso(4*86_400_000)},
  {id:'n-repost',actor_id:'actor-h',type:'repost',post_id:'deleted-post',comment_id:null,read:true,created_at:iso(10*86_400_000)},
  {id:'n-unknown',actor_id:'actor-x',type:'x"><svg onload=alert(1)>',post_id:null,comment_id:null,read:true,created_at:iso(11*86_400_000)},
  {id:'n-system',actor_id:null,type:'system',post_id:null,comment_id:null,read:false,created_at:iso(240_000)},
  {id:'n-verified',actor_id:null,type:'verified',post_id:null,comment_id:null,read:true,created_at:iso(300_000)}
];
const actors = [
  ['actor-a','Amina'],['actor-b','Bola'],['actor-c','Chidi'],['actor-d','Dara'],
  ['actor-e','Efe'],['actor-f','Funmi'],['actor-g','Grace'],['actor-h','Hassan']
].map(([id,name]) => ({id,username:id,display_name:name,avatar_url:'/freeupper.png',verified_status:null}));
actors.push({id:'actor-a2',username:'actor-a2',display_name:'Amina',avatar_url:'/freeupper.png',verified_status:null});
actors.push({id:'actor-x',username:'x',display_name:'<img src=x onerror=alert(1)>',avatar_url:'javascript:alert(1)',verified_status:null});
const posts = [
  {id:'post-1',title:'First post',content:'',media_url:'/freeupper.png',media_type:'image',user_id:'me'},
  {id:'post-2',title:'Video post',content:'',media_url:'/missing.mp4',media_type:'video/mp4',user_id:'me'},
  {id:'post-3',title:'Mention post',content:'',media_url:'javascript:alert(1)',media_type:'image',user_id:'me'},
  {id:'post-4',title:'Same-name post',content:'',media_url:null,media_type:'image',user_id:'me'},
  {id:'post-5',title:'Missing-profile post',content:'',media_url:null,media_type:'image',user_id:'me'}
];
const comments = [
  {id:'comment-1',message:'Beautiful work!',post_id:'post-2',user_id:'actor-c'},
  {id:'comment-2',message:'Reply preview',post_id:'post-2',user_id:'actor-d'},
  {id:'comment-3',message:'Mention preview',post_id:'post-2',user_id:'actor-e'}
];
const tables = {notifications:rows,profiles:actors,posts,comments};
class Query {
  constructor(table) { this.table = table; this.updating = false; }
  select() { return this; }
  order() { return this; }
  limit() {
    return Promise.resolve(mockMode === 'error'
      ? {data:null,error:{message:'offline'}}
      : {data:rows,error:null});
  }
  in(column, ids) {
    if (this.updating) {
      window.__updates.push({table:this.table,column,ids});
      return Promise.resolve({error:window.__markError ? {message:'denied'} : null});
    }
    return Promise.resolve({data:(tables[this.table] || []).filter(row => ids.includes(row.id)),error:null});
  }
  update(payload) { this.updating = true; this.payload = payload; return this; }
  eq(column, value) {
    if (this.updating) {
      window.__updates.push({table:this.table,column,value,payload:this.payload});
      return Promise.resolve({error:window.__markError ? {message:'denied'} : null});
    }
    return this;
  }
}
window.sb = {
  auth:{getSession:async () => ({data:{session:null}})},
  from:table => new Query(table),
  channel:() => {
    const channel = {on:(event,filter,callback) => { window.__realtimeCallback = callback; return channel; },subscribe:callback => { callback('SUBSCRIBED'); return channel; }};
    return channel;
  },
  removeChannel:() => {}
};
`;

test('notifications redesign filters, badges, menus, escaping and themes', { timeout: 120000 }, async t => {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://local').pathname;
    try {
      let body = await readFile('.' + path, 'utf8');
      if (path === '/notification.html') {
        body = body
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, script =>
            /src=["']\/?(?:js\/freeupper-routes|theme|js\/freeupper-time|nav-icons|bottom-nav|side-nav|notification)\.js(?:\?[^"']*)?["']/.test(script) ? script : '')
          .replace(/<link\b[^>]*https:[^>]*>/gi, '')
          .replace('<script src="notification.js?v=post-show-more-v1" defer></script>',
            `<script>${mockScript}</script><script src="notification.js?v=post-show-more-v1" defer></script>`);
      }
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html');
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({
    executablePath: process.env.FREEUPPER_CHROMIUM || '/usr/bin/chromium',
    args: ['--no-sandbox']
  });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.route('**/*', route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/notification.html');
    await page.waitForSelector('.notif-row');
    await page.waitForSelector('.bottom-nav');

    assert.equal(await page.locator('.notif-row').count(), 10, 'grouped likes plus other activity rows');
    assert.equal(await page.locator('#bellBadge').textContent(), '6');
    assert.equal(await page.locator('#tabBadge').textContent(), '5');
    const postOne = page.locator('.notif-row[data-post-id="post-1"]');
    assert.match(await postOne.textContent(), /Amina, Bola and 2 others liked your post/,
      'same actor twice in one group is named/counted once');
    assert.equal(await postOne.getAttribute('data-ids'),
      'n-like-1,n-like-2,n-like-1-duplicate,n-like-3,n-like-4',
      'duplicate rows retain every notification ID for mark-read');
    const sameName = page.locator('.notif-row[data-post-id="post-4"]');
    assert.match(await sameName.textContent(), /Amina and Amina liked your post/,
      'distinct actor IDs with the same display name both remain');
    assert.equal(await sameName.getAttribute('data-ids'),
      'n-like-same-name-1,n-like-same-name-2,n-like-same-name-duplicate');
    assert.equal(await page.locator('.notif-row[data-actor-id="actor-a"]').count(), 2,
      'same actor liking different posts remains on separate cards');
    const missingProfiles = page.locator('.notif-row[data-post-id="post-5"]');
    assert.match(await missingProfiles.textContent(), /Someone and Someone liked your post/,
      'distinct missing profiles are not collapsed; duplicate missing actor is');
    assert.equal(await missingProfiles.getAttribute('data-ids'),
      'n-like-missing-1,n-like-missing-2,n-like-missing-duplicate');
    assert.match(await page.locator('#listRoot').textContent(), /“Beautiful work!”/);
    assert.match(await page.locator('#listRoot').textContent(), /This post is no longer available/);
    assert.equal(await page.locator('.notif-thumb').count(), 4, 'image and video thumbnails; unsafe media omitted');
    assert.equal(await page.locator('.notif-row[data-type^="x"] .type-badge').getAttribute('class'), 'type-badge t-system');
    assert.equal(await page.locator('.notif-row img[src="x"]').count(), 0, 'actor name is text, not markup');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(Math.round((await page.locator('.bottom-nav').boundingBox()).height), 60);
    assert.equal(await page.locator('.header .icon-btn').first().evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(22, 13, 51)');
    assert.equal(await page.locator('.chip').nth(1).evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(22, 13, 51)');
    assert.equal(await page.locator('.view-btn').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(124, 16, 255)');
    assert.equal(await page.locator('.view-btn').evaluate(el => getComputedStyle(el).color), 'rgb(255, 255, 255)');

    await mkdir('/tmp/freeupper-notifications', { recursive: true });
    await page.screenshot({ path: '/tmp/freeupper-notifications/dark-390.png', fullPage: false });

    for (const [filter, expected] of [['likes', 3], ['comments', 3], ['follows', 1], ['all', 10]]) {
      await page.locator(`.chip[onclick*="'${filter}'"]`).click();
      assert.equal(await page.locator('.notif-row').count(), expected, filter);
      assert.equal(await page.locator(`.chip[onclick*="'${filter}'"]`).getAttribute('aria-pressed'), 'true');
    }

    await page.locator('.tab[data-tab="system"]').click();
    assert.equal(await page.locator('.notif-row').count(), 2);
    assert.equal(await page.locator('#filters').isHidden(), true);
    await page.locator('.tab[data-tab="activity"]').click();
    assert.equal(await page.locator('#filters').isVisible(), true);

    // A failed mark-read rolls the optimistic state back.
    await page.evaluate(() => { window.__markError = true; });
    await page.locator('.notif-row[data-ids="n-like-1,n-like-2,n-like-1-duplicate,n-like-3,n-like-4"] .more-btn').click();
    assert.equal(await page.locator('.notif-menu button').textContent(), 'Mark as read');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Mark as read');
    await page.locator('.notif-menu button').click();
    await page.waitForSelector('.toast');
    assert.equal(await page.locator('.notif-row[data-ids="n-like-1,n-like-2,n-like-1-duplicate,n-like-3,n-like-4"].unread').count(), 1);
    assert.equal(await page.locator('#bellBadge').textContent(), '6');

    await page.evaluate(() => { window.__markError = false; });
    await page.locator('.notif-row[data-ids="n-like-1,n-like-2,n-like-1-duplicate,n-like-3,n-like-4"] .more-btn').click();
    await page.locator('.notif-menu button').click();
    await page.waitForFunction(() => document.getElementById('bellBadge').textContent === '4');
    assert.deepEqual(await page.evaluate(() => window.__updates.at(-1).ids), ['n-like-1', 'n-like-1-duplicate'],
      'mark-read sends both duplicate unread notification IDs');
    assert.equal(await page.locator('.notif-row[data-ids="n-like-1,n-like-2,n-like-1-duplicate,n-like-3,n-like-4"].unread').count(), 0);

    await page.locator('.header .icon-btn[aria-haspopup="menu"]').click();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.notif-menu').count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-haspopup')), 'menu');
    await page.locator('.header .icon-btn[aria-haspopup="menu"]').click();
    assert.equal(await page.locator('.notif-menu button').textContent(), 'Mark all read');
    await page.locator('.notif-menu button').click();
    await page.waitForFunction(() => document.getElementById('bellBadge').hidden);
    assert.equal(await page.locator('#tabBadge').isHidden(), true);

    await page.locator('.view-btn').click();
    assert.deepEqual(await page.evaluate(() => window.__profileOpens), ['actor-g']);

    await page.evaluate(() => window.__realtimeCallback({ new: {
      id:'n-like-realtime-duplicate',actor_id:'actor-a',type:'like',post_id:'post-4',
      comment_id:null,read:false,created_at:new Date().toISOString()
    } }));
    await page.waitForFunction(() =>
      document.querySelector('.notif-row[data-post-id="post-4"]')?.dataset.ids.includes('n-like-realtime-duplicate'));
    assert.match(await page.locator('.notif-row[data-post-id="post-4"]').textContent(),
      /Amina and Amina liked your post/, 'realtime duplicate actor does not add a third Amina');
    assert.equal(await page.locator('#bellBadge').textContent(), '1');

    await page.evaluate(() => window.applyTheme('light'));
    await page.setViewportSize({ width: 360, height: 800 });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(241, 236, 255)');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.evaluate(() => { document.getElementById('mainScroll').scrollTop = 0; document.querySelectorAll('.toast').forEach(el => el.remove()); });
    await page.screenshot({ path: '/tmp/freeupper-notifications/light-360.png', fullPage: false });

    await page.setViewportSize({ width: 900, height: 800 });
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.side-nav').isVisible(), true);
    assert.equal(await page.locator('.bottom-nav').isHidden(), true);

    await page.evaluate(() => localStorage.setItem('notificationMockMode', 'error'));
    await page.goto(origin + '/notification.html');
    await page.waitForSelector('[data-empty-action="retry"]');
    assert.match(await page.locator('.empty-state').textContent(), /Could not load notifications/);

    await page.evaluate(() => localStorage.setItem('notificationMockMode', 'auth'));
    await page.goto(origin + '/notification.html');
    await page.waitForSelector('[data-empty-action="sign-in"]');
    assert.match(await page.locator('.empty-state').textContent(), /Sign in to view notifications/);

    assert.deepEqual(errors, []);
    t.diagnostic('Screenshots: /tmp/freeupper-notifications/dark-390.png and light-360.png');
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
