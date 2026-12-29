import test from 'node:test';import assert from 'node:assert/strict';import {readFile,mkdir} from 'node:fs/promises';import {createServer} from 'node:http';import {chromium} from '@playwright/test';
// Regression (Mia iPhone v2.5.1): Profile Notes media tap opened the viewer
// clipped inside the Notes iframe area (tabs/bottom-nav visible), and the
// Notes/Gallery sub-tabs did not stick while scrolling.
const indexHtml=await readFile('index.html','utf8');
const profileHtml=await readFile('profile.html','utf8');
const main=indexHtml.slice(indexHtml.indexOf('        (function()',indexHtml.indexOf('<!-- Main application')),indexHtml.indexOf('</script>',indexHtml.indexOf('<!-- Main application')));
const profileStyle=profileHtml.slice(profileHtml.indexOf('<style>')+7,profileHtml.indexOf('</style>'));
const posts=Array.from({length:6},(_,i)=>({id:'note-'+i,user_id:'creator',title:'Wallpaper post '+i,content:'Notes caption '+i,profile:{id:'creator',display_name:'Archangelstr',username:'archangelstr',verified_status:'verified',avatar_url:'/freeupper.png'},created_at:'2026-12-26T12:00:00Z',media:[{type:'image',url:'/freeupper.png'},{type:'image',url:'/freeupper.png'}],reactions:{like:3},likes:3,comments:1,repostCount:0,shareCount:1,bookmarkCount:0,views:10}));
const parent=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${profileStyle}</style><link rel="stylesheet" href="/gallery.css">
<style>body{margin:0}.layout{display:flex;height:100dvh;overflow:hidden}</style></head><body>
<div class="layout"><div class="main" id="mainScroll"><div class="profile-col">
<div style="height:520px">profile header</div>
<div class="profile-tabs" id="tabsBar">${['Posts','Likes','Reposts','Saved','Market'].map((t,i)=>`<button class="tab${i?'':' active'}"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/></svg><span>${t}</span></button>`).join('')}</div>
<div class="panel active" id="panel-posts"></div>
</div></div></div><bottom-nav>bottom nav</bottom-nav>
<script>
window.AuthUser={getCurrentUser:()=>({id:'guest',isLoggedIn:false})};
window.GalleryAPI={notes:async()=>structuredClone(${JSON.stringify(posts)}),profile:async()=>[]};
window.sb={auth:{onAuthStateChange(){}}};
</script><script src="/profile-content.js"></script>
<script>ProfileContent.render({container:document.getElementById('panel-posts'),tab:'posts',owner:'creator',openPost(){},cardHTML:()=>' <div></div>'});</script>
</body></html>`;
test('Profile Notes viewer covers full viewport and tabs stick while scrolling',{timeout:60000},async()=>{
 const bootstrap=`window.AuthUser={getCurrentUser:()=>({id:'guest',isLoggedIn:false}),onChange(){}};window.updateNavAvatar=()=>{};window.fuT=s=>s;window.getAuthorFromProfile=p=>({id:p.id,name:p.display_name,username:p.username,avatar:p.avatar_url||'',verified_status:p.verified_status});window.getVerifiedBadgeHTML=s=>s==='verified'?'<span>Verified</span>':'';window.PostsAPI={getFeedContext:()=>null,loadFeedWithReposts:async()=>[],incrementView:async()=>({success:true,counted:false}),loadComments:async()=>[]};`;
 const server=createServer(async(req,res)=>{try{const path=new URL(req.url,'http://fixture').pathname;
  if(path==='/profile-test'){res.setHeader('Content-Type','text/html');res.end(parent);return;}
  if(path==='/index.html'){let body=indexHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<link\b[^>]*https:[^>]*>/gi,'');
   body=body.replace('</body>',`<script src="/js/freeupper-time.js"></script><script>${bootstrap}</script><script type="module">${main}</script><script src="/inline-video.js"></script><script src="/post-media.js"></script><script src="/post-card.js"></script><script src="/post-data.js"></script><script src="/post-engagement.js"></script><script src="/post-viewer.js"></script><script src="/post-runtime.js"></script><script src="/foryou.js"></script></body>`);
   res.setHeader('Content-Type','text/html');res.end(body);return;}
  const body=await readFile('.'+path);res.setHeader('Content-Type',path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'image/png');res.end(body);
 }catch(_){res.writeHead(404);res.end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({executablePath:process.env.FREEUPPER_CHROMIUM||'/usr/bin/chromium',args:['--no-sandbox']});
 try{
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route(url=>url.origin!==origin,r=>r.abort());
  await page.goto(origin+'/profile-test',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.querySelector('iframe.profile-notes-frame')?.contentWindow?.document.querySelectorAll('.feed-post').length>=6);
  await page.waitForFunction(()=>{const f=document.querySelector('iframe.profile-notes-frame');return f&&f.getBoundingClientRect().height>400;});
  // Sticky: scroll deep into Notes; profile tabs pin to top, Notes/Gallery under them.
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
  // Tap first Notes image inside the frame.
  const frame=page.frames().find(f=>f.url().includes('/index.html'));
  await frame.evaluate(()=>document.querySelector('[data-gallery-post]').click());
  await page.waitForFunction(()=>document.querySelector('iframe.profile-notes-frame')?.dataset.overlay==='true');
  await page.waitForFunction(()=>{const f=document.querySelector('iframe.profile-notes-frame');const r=f.getBoundingClientRect();return Math.abs(r.height-innerHeight)<=2;});
  const overlay=await page.evaluate(()=>{
    const f=document.querySelector('iframe.profile-notes-frame');const r=f.getBoundingClientRect();
    const nav=document.querySelector('bottom-nav');
    return {x:r.x,y:r.y,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight,navHidden:nav.hidden,mainOverflow:document.getElementById('mainScroll').style.overflow};
  });
  assert.ok(Math.abs(overlay.x)<=1&&Math.abs(overlay.y)<=1,'viewer starts at viewport origin '+JSON.stringify(overlay));
  assert.ok(Math.abs(overlay.width-overlay.vw)<=1&&Math.abs(overlay.height-overlay.vh)<=2,'viewer covers full viewport '+JSON.stringify(overlay));
  assert.equal(overlay.navHidden,true);assert.equal(overlay.mainOverflow,'hidden');
  assert.equal(await frame.locator('#lightbox.show').count(),1);
  assert.match(await frame.locator('#galleryLightboxCounter').textContent(),/1\s*\/\s*2/);
  await mkdir('/tmp/freeupper-gallery',{recursive:true});
  await page.screenshot({path:'/tmp/freeupper-gallery/profile-notes-viewer.png'});
  // Close restores frame, nav and scroll position.
  await frame.locator('#galleryLightboxClose').click();
  await page.waitForFunction(()=>document.querySelector('iframe.profile-notes-frame')?.dataset.overlay==='false');
  await page.waitForTimeout(400);
  const restored=await page.evaluate(()=>{const f=document.querySelector('iframe.profile-notes-frame'),m=document.getElementById('mainScroll'),nav=document.querySelector('bottom-nav');return{navHidden:nav.hidden,navInert:nav.inert,scrollTop:m.scrollTop,position:f.style.position,height:f.style.height,mainOverflow:m.style.overflow,bodyOverflow:document.body.style.overflow,childScrollY:f.contentWindow.scrollY};});
  assert.equal(restored.navHidden,false);assert.equal(restored.navInert,false);assert.equal(restored.position,'');
  assert.equal(restored.mainOverflow,'');assert.equal(restored.bodyOverflow,'');assert.equal(restored.childScrollY,0);
  assert.ok(Math.abs(restored.scrollTop-sticky.scrollTop)<=2,'scroll restored '+JSON.stringify(restored));
  // Regression (Mia iPhone v2.5.2): after exiting the modal, touch scroll was
  // trapped inside the Notes iframe document and the profile page would not
  // scroll either way. Real touch swipes over the Notes frame must move the
  // parent scroller down and back up.
  const cdp=await page.context().newCDPSession(page);
  const swipe=async(y1,y2)=>{await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:195,y:y1,id:1}]});for(let i=1;i<=10;i++){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:195,y:y1+(y2-y1)*i/10,id:1}]});await page.waitForTimeout(16);}await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await page.waitForTimeout(500);return page.evaluate(()=>document.getElementById('mainScroll').scrollTop);};
  const scrolledDown=await swipe(650,250);
  assert.ok(scrolledDown>restored.scrollTop+100,'touch swipe scrolls profile down after modal close '+JSON.stringify({restored,scrolledDown}));
  const scrolledUp=await swipe(250,650);
  assert.ok(scrolledUp<scrolledDown-100,'touch swipe scrolls profile up after modal close '+JSON.stringify({scrolledDown,scrolledUp}));
  assert.equal(await page.evaluate(()=>document.querySelector('iframe.profile-notes-frame').contentWindow.scrollY),0);
  assert.deepEqual(errors,[]);
 }finally{await browser.close();await new Promise(r=>server.close(r));}
});
