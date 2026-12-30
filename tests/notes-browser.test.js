import test from 'node:test';import assert from 'node:assert/strict';import {readFile,mkdir} from 'node:fs/promises';import {createServer} from 'node:http';import {chromium,webkit} from '@playwright/test';
// Notes direct consumer: Profile mounts the independent Post System;
// author/media parity with the canonical card, no Home boot/iframe.
const PAGE=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/post-card.css"><link rel="stylesheet" href="/post-viewer.css">
<style>body{margin:0}#mainScroll{height:100dvh;overflow-y:auto}</style></head><body>
<div id="mainScroll"><div id="panel-posts"></div></div><bottom-nav>nav</bottom-nav>
<script>
window.feedCalls=0;
window.AuthUser={getCurrentUser:()=>({id:'guest',isLoggedIn:false}),requireAuth:f=>f()};
window.PostsAPI={getFeedContext:()=>null,loadFeedWithReposts:async()=>{feedCalls++;return [];},loadPostById:async()=>null,loadComments:async()=>[],incrementView:async()=>({success:true,counted:false})};
window.Router={openProfile(){},openHashtag(){},getPostShareUrl:()=>'https://freeupper.com/p/x'};
window.GalleryAPI={notes:async()=>[{id:'note-1',user_id:'creator',title:'A FreeUpper Note',content:'Text and media belong in Notes.',profile:{id:'creator',display_name:'Original Creator',username:'original_creator',verified_status:'verified',avatar_url:'/freeupper.png'},created_at:'2026-11-01T12:00:00Z',timestamp:'2026-11-01T12:00:00Z',media:[],reactions:{like:7},likes:7,comments:0,commentsHidden:true}],profile:async()=>[]};
window.sb={auth:{onAuthStateChange(){}}};
</script>
<script src="/post-media.js"></script><script src="/post-card.js"></script><script src="/post-data.js"></script><script src="/post-engagement.js"></script><script src="/post-viewer.js"></script><script src="/post-runtime.js"></script>
<script src="/profile-content.js"></script>
<script>ProfileContent.render({container:document.getElementById('panel-posts'),tab:'posts',owner:'creator',openPost(){},cardHTML:()=>' <div></div>'});</script>
</body></html>`;
test('Profile Notes renders canonical cards directly and preserves author/media',{timeout:30000},async()=>{
 const server=createServer(async(req,res)=>{try{const path=new URL(req.url,'http://fixture').pathname;
 if(path==='/profile-test'){res.setHeader('Content-Type','text/html');res.end(PAGE);return;}
 const body=await readFile('.'+path);res.setHeader('Content-Type',path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'image/png');res.end(body);}catch(_){res.writeHead(404);res.end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;const browser=await (process.env.FREEUPPER_PROFILE_ENGINE==='webkit'?webkit:chromium).launch(process.env.FREEUPPER_PROFILE_ENGINE==='webkit'?{executablePath:process.env.FREEUPPER_WEBKIT_EXECUTABLE||undefined}:{executablePath:process.env.FREEUPPER_CHROMIUM||'/usr/bin/chromium',args:['--no-sandbox']});
 try{const page=await browser.newPage({viewport:{width:420,height:900}});const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.route(url=>url.origin!==origin,r=>r.abort());await page.goto(origin+'/profile-test',{waitUntil:'domcontentloaded'});
 await page.waitForSelector('#panel-posts fu-post-card');
 assert.equal(await page.locator('iframe').count(),0,'no Home iframe for Notes');
 assert.equal(await page.locator('.feed-post').count(),1);assert.equal(await page.locator('.grid-card').count(),0);
 assert.match(await page.locator('[data-author-name]').textContent(),/Original Creato/);
 assert.match(await page.locator('[data-author-handle]').textContent(),/@origi/);
 assert.equal(await page.evaluate(()=>feedCalls),0);assert.equal(await page.locator('.feed-post').getAttribute('data-author-id'),'creator');
 assert.equal(await page.locator('fu-post-card').count(),1);
 // Shim parity: unwrapping media/engagements wrappers reproduces
 // the canonical renderer markup for the same post.
 assert.equal(await page.evaluate(()=>{const a=document.querySelector('.feed-post').cloneNode(true);a.querySelectorAll('fu-post-media,fu-post-engagements').forEach(w=>w.replaceWith(...w.childNodes));a.querySelectorAll('.tag-badge,.follow-plus-btn').forEach(el=>el.removeAttribute('onclick'));return a.outerHTML;}),await page.evaluate(()=>{const post=FreeUpperPostSystem.getPost('note-1');const t=document.createElement('template');t.innerHTML=FreeUpperPostCard.render(post,0);const a=t.content.firstElementChild;a.querySelectorAll('.tag-badge,.follow-plus-btn').forEach(el=>el.removeAttribute('onclick'));return a.outerHTML;}));
 await mkdir('/tmp/freeupper-gallery',{recursive:true});await page.screenshot({path:'/tmp/freeupper-gallery/notes.png'});assert.deepEqual(errors,[]);
 }finally{await browser.close();await new Promise(r=>server.close(r));}
});
