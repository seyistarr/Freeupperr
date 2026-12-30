import test from 'node:test';import assert from 'node:assert/strict';import {readFile,mkdir} from 'node:fs/promises';import {createServer} from 'node:http';import {chromium} from '@playwright/test';
// Real Profile -> Notes integration (v2.5.12 independence): Notes is a
// DIRECT consumer of the independent Post System in the Profile
// document — no index.html iframe, no Home renderer/bridge. Open,
// back/close, exact scroll + tabs restoration, touch scrolling after
// close, own and other-profile owners.
const profileHtml=await readFile('profile.html','utf8');
const profileStyle=profileHtml.slice(profileHtml.indexOf('<style>')+7,profileHtml.indexOf('</style>'));
const posts=Array.from({length:6},(_,i)=>({id:'note-'+i,user_id:'creator',title:'Wallpaper post '+i,content:'Notes caption '+i,profile:{id:'creator',display_name:'Archangelstr',username:'archangelstr',verified_status:'verified',avatar_url:'/freeupper.png'},created_at:'2026-12-26T12:00:00Z',timestamp:'2026-12-26T12:00:00Z',media:[{type:'image',url:'/freeupper.png'},{type:'image',url:'/freeupper.png'}],reactions:{like:3},likes:3,comments:1,repostCount:0,shareCount:1,bookmarkCount:0,views:10}));
const parent=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${profileStyle}</style><link rel="stylesheet" href="/gallery.css"><link rel="stylesheet" href="/post-card.css"><link rel="stylesheet" href="/post-viewer.css">
<style>body{margin:0}.layout{display:flex;height:100dvh;overflow:hidden}</style></head><body>
<div class="layout"><div class="main" id="mainScroll"><div class="profile-col">
<div style="height:520px">profile header</div>
<div class="profile-tabs" id="tabsBar">${['Posts','Likes','Reposts','Saved','Market'].map((t,i)=>`<button class="tab${i?'':' active'}"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/></svg><span>${t}</span></button>`).join('')}</div>
<div class="panel active" id="panel-posts"></div>
</div></div></div><bottom-nav>bottom nav</bottom-nav>
<script>
window.__owners=[];
window.AuthUser={getCurrentUser:()=>({id:'me',isLoggedIn:true}),requireAuth:f=>f()};
window.PostsAPI={getFeedContext:()=>null,loadPostById:async id=>structuredClone(${JSON.stringify(posts)}).find(p=>p.id===id)||null,loadComments:async()=>[],incrementView:async()=>({success:true,counted:false}),toggleLike:async()=>({liked:true,count:4}),toggleBookmark:async()=>({bookmarked:true,count:1})};
window.Router={openProfile(){},openHashtag(){},getPostShareUrl:()=>'https://freeupper.com/p/x'};
window.GalleryAPI={notes:async(owner)=>{window.__owners.push(owner);return structuredClone(${JSON.stringify(posts)});},profile:async()=>[]};
window.sb={auth:{onAuthStateChange(){}}};
</script>
<script src="/post-media.js"></script><script src="/post-card.js"></script><script src="/post-data.js"></script><script src="/post-engagement.js"></script><script src="/post-viewer.js"></script><script src="/post-runtime.js"></script>
<script src="/profile-content.js"></script>
<script>ProfileContent.render({container:document.getElementById('panel-posts'),tab:'posts',owner:'creator',openPost(){},cardHTML:()=>' <div></div>'});</script>
</body></html>`;
test('Profile Notes direct mount: open/back restores exact scroll and tabs', {timeout:60000}, async()=>{
 const server=createServer(async(req,res)=>{try{const path=new URL(req.url,'http://fixture').pathname;
  if(path==='/profile-test'){res.setHeader('Content-Type','text/html');res.end(parent);return;}
  const body=await readFile('.'+path);res.setHeader('Content-Type',path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'image/png');res.end(body);
 }catch(_){res.writeHead(404);res.end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({executablePath:process.env.FREEUPPER_CHROMIUM||'/usr/bin/chromium',args:['--no-sandbox']});
 try{
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route(url=>url.origin!==origin,r=>r.abort());
  await page.goto(origin+'/profile-test',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.querySelectorAll('#panel-posts fu-post-card').length>=6);
  assert.equal(await page.locator('iframe').count(),0,'Notes must not boot index.html in an iframe');
  assert.equal(await page.evaluate(()=>typeof window.ProfileNotesRenderer), 'undefined');
  const sticky=await page.evaluate(async()=>{
    const main=document.getElementById('mainScroll');main.style.scrollBehavior='auto';main.scrollTop=1400;
    await new Promise(r=>setTimeout(r,250));
    const tabs=document.getElementById('tabsBar').getBoundingClientRect();
    const sub=document.querySelector('.profile-content-tabs').getBoundingClientRect();
    return {scrollTop:main.scrollTop,tabsTop:tabs.top,tabsBottom:tabs.bottom,subTop:sub.top};
  });
  assert.ok(sticky.scrollTop>800,'scrolled into notes '+JSON.stringify(sticky));
  assert.ok(Math.abs(sticky.tabsTop)<=1,'profile tabs stick at top '+JSON.stringify(sticky));
  assert.ok(Math.abs(sticky.subTop-sticky.tabsBottom)<=2,'Notes/Gallery sticks under profile tabs '+JSON.stringify(sticky));
  await page.evaluate(()=>document.querySelector('#panel-posts .comment-btn').click());
  await page.waitForSelector('#explore-fullscreen.open');
  const modal=await page.evaluate(()=>{
    const fs=document.getElementById('explore-fullscreen');const r=fs.getBoundingClientRect();
    const nav=document.querySelector('bottom-nav');
    return {x:r.x,y:r.y,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight,
      navHidden:nav.hidden,mainOverflow:document.getElementById('mainScroll').style.overflow};
  });
  assert.ok(Math.abs(modal.x)<=1&&Math.abs(modal.y)<=1,'modal at viewport origin '+JSON.stringify(modal));
  assert.ok(Math.abs(modal.width-modal.vw)<=1&&Math.abs(modal.height-modal.vh)<=2,'modal covers viewport '+JSON.stringify(modal));
  assert.equal(modal.navHidden,true);assert.equal(modal.mainOverflow,'hidden');
  await mkdir('/tmp/freeupper-gallery',{recursive:true});
  await page.screenshot({path:'/tmp/freeupper-gallery/profile-notes-viewer.png'});
  await page.locator('#explore-back-btn').click();
  await page.waitForFunction(()=>!document.querySelector('#explore-fullscreen.open'));
  await page.waitForTimeout(300);
  const restored=await page.evaluate(()=>{const m=document.getElementById('mainScroll'),nav=document.querySelector('bottom-nav');return{navHidden:nav.hidden,navInert:nav.inert,scrollTop:m.scrollTop,mainOverflow:m.style.overflow,bodyOverflow:document.body.style.overflow};});
  assert.equal(restored.navHidden,false);assert.equal(restored.navInert,false);
  assert.equal(restored.mainOverflow,'');assert.equal(restored.bodyOverflow,'');
  assert.ok(Math.abs(restored.scrollTop-sticky.scrollTop)<=2,'exact scroll restored '+JSON.stringify({sticky,restored}));
  await page.locator('.profile-content-tabs button').nth(1).click();
  await page.waitForFunction(()=>document.querySelector('.profile-content-tabs [aria-selected=true]')?.textContent==='Gallery');
  await page.locator('.profile-content-tabs button').nth(0).click();
  await page.waitForFunction(()=>document.querySelectorAll('#panel-posts fu-post-card').length>=6);
  await page.evaluate(()=>{document.getElementById('mainScroll').scrollTop=600;document.querySelector('#panel-posts [data-gallery-post]').click();});
  await page.waitForSelector('#lightbox.show');
  assert.match(await page.locator('#galleryLightboxCounter').textContent(),/1\s*\/\s*2/);
  await page.locator('#galleryLightboxClose').click();
  await page.waitForFunction(()=>!document.querySelector('#lightbox.show'));
  await page.waitForTimeout(300);
  const restored2=await page.evaluate(()=>({scrollTop:document.getElementById('mainScroll').scrollTop,mainOverflow:document.getElementById('mainScroll').style.overflow,navHidden:document.querySelector('bottom-nav').hidden}));
  assert.ok(Math.abs(restored2.scrollTop-600)<=2,'media close restores scroll '+JSON.stringify(restored2));
  assert.equal(restored2.mainOverflow,'');assert.equal(restored2.navHidden,false);
  const cdp=await page.context().newCDPSession(page);
  const swipe=async(y1,y2)=>{await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:195,y:y1,id:1}]});for(let i=1;i<=10;i++){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:195,y:y1+(y2-y1)*i/10,id:1}]});await page.waitForTimeout(16);}await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await page.waitForTimeout(500);return page.evaluate(()=>document.getElementById('mainScroll').scrollTop);};
  const scrolledDown=await swipe(650,250);
  assert.ok(scrolledDown>restored2.scrollTop+100,'touch swipe scrolls down after close '+JSON.stringify({restored2,scrolledDown}));
  const scrolledUp=await swipe(250,650);
  assert.ok(scrolledUp<scrolledDown-100,'touch swipe scrolls up after close '+JSON.stringify({scrolledDown,scrolledUp}));
  await page.evaluate(()=>ProfileContent.render({container:document.getElementById('panel-posts'),tab:'posts',owner:'someone-else',openPost(){},cardHTML:()=>' <div></div>'}));
  await page.waitForFunction(()=>window.__owners.includes('someone-else')&&document.querySelectorAll('#panel-posts fu-post-card').length>=6);
  assert.equal(await page.locator('iframe').count(),0);
  assert.deepEqual(errors,[]);
 }finally{await browser.close();await new Promise(r=>server.close(r));}
});
