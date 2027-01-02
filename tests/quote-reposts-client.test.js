import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from './helpers/read-page.js';
import {createHash} from 'node:crypto';
import {postsFixture,id,source} from './helpers/quote-posts-api-fixture.js';
const contracts=JSON.parse(await readFile(new URL('./fixtures/quote-legacy-contracts.json',import.meta.url),'utf8'));
const outer=(n=200)=>({id:id(n),user_id:id(6),title:'Quote',content:'Comment',is_quote:true,quoted_post_id:id(100),visibility:'public',is_hidden:false,publishing_state:'published',repost_count:2,like_count:3,comment_count:4,share_count:5,bookmark_count:6,views:7});
const original={id:id(100),user_id:id(1),title:'Original',content:'Original content',visibility:'public',profiles:{id:id(1),username:'author'},media:[{type:'video',url:'https://example.com/movie.mp4',thumbnailUrl:'https://example.com/poster.jpg'}]};

test('closed client gate blocks publishing even if server is enabled',async()=>{
 const f=postsFixture();assert.equal(await f.api.canPublishQuote(),false);
 await assert.rejects(f.api.createPost({quotedPostId:id(100),quotePostId:id(200)}),/not available/);
 assert(!f.calls.some(c=>c.rpc==='create_quote_post'));
});
test('reviewed client still requires the server publishing gate',async()=>{
 const f=postsFixture({approved:true,publishingEnabled:false});assert.equal(await f.api.canPublishQuote(),false);
 await assert.rejects(f.api.createPost({quotedPostId:id(100),quotePostId:id(200)}),/not available/);
 assert(!f.calls.some(c=>c.rpc==='create_quote_post'));
});
test('pre-migration normal creation and feeds do not reference nonexistent columns or RPCs',async()=>{
 const f=postsFixture({missing:true});const post=await f.api.createPost({title:'Normal',content:'Text',media:[]});assert.equal(post.title,'Normal');
 await f.api.loadAllPosts();assert.equal(f.calls.filter(c=>c.rpc).length,0);
 for(const call of f.calls.filter(c=>c.select))assert(!call.select.includes('quoted_post_id'));
 assert.equal(f.writes,1);
 assert.equal(await f.api.loadQuotablePost(id(100)),null);
});
test('quote feed hydration preserves outer IDs and all independent counters with one-level media normalization',async()=>{
 const f=postsFixture({rows:[outer()],originals:new Map([[id(100),original]])});const [post]=await f.api.loadAllPosts();
 assert.equal(post.id,id(200));assert.equal(post.quotedPost.id,id(100));assert.equal(post.repostCount,2);assert.equal(post.likes,3);assert.equal(post.comments,4);assert.equal(post.shareCount,5);assert.equal(post.bookmarkCount,6);assert.equal(post.views,7);
 assert.equal(post.quotedPost.media[0].thumbnailUrl,'https://example.com/poster.jpg');assert(!('quotedPost' in post.quotedPost));
 assert.equal(f.calls.filter(c=>c.rpc==='load_quote_references').length,1);
});
test('missing, forbidden, protected and hard-deleted originals render unavailable without losing quote posts',async()=>{
 for(const q of [null,{...original,visibility:'followers'},{...original,media:[{type:'image',asset_id:id(8)}]}]){
  const f=postsFixture({rows:[outer()],originals:new Map([[id(100),q]])});const [p]=await f.api.loadAllPosts();assert.equal(p.id,id(200));assert.equal(p.quotedPost.unavailable,true);
 }
 const f=postsFixture({rows:[{...outer(),quoted_post_id:null}]});const [post]=await f.api.loadAllPosts();assert.equal(post.isQuote,true);assert.equal(post.quotedPost.unavailable,true);assert(!f.calls.some(c=>c.rpc==='load_quote_references'));
 const network=postsFixture({rows:[outer()],referenceFailure:true});assert.equal((await network.api.loadAllPosts())[0].quotedPost.unavailable,true);
});
test('quote RPC batches are bounded and retries preserve the request ID',async()=>{
 const f=postsFixture({approved:true,rows:Array.from({length:150},(_,i)=>outer(300+i)),originals:new Map([[id(100),original]])});await f.api.loadAllPosts(0,150);assert.deepEqual(f.calls.filter(c=>c.rpc==='load_quote_references').map(c=>c.args.p_post_ids.length),[100,50]);
 f.retry(1);const p=await f.api.createPost({quotedPostId:id(100),quotePostId:id(800),content:'New quote',media:[]});assert.equal(p.id,id(800));assert.equal(f.writes,1);
 const calls=f.calls.filter(c=>c.rpc==='create_quote_post');assert.equal(calls.length,2);assert.equal(calls[0].args.p_post_id,calls[1].args.p_post_id);assert(!('user_id' in calls[0].args.p_fields));
 await f.api.createPost({quotedPostId:id(100),quotePostId:id(800),content:'New quote'});assert.equal(f.writes,1);
});
test('video and Explore legacy behavior remains unchanged apart from additive interaction feedback',async()=>{
 // Ignore only the additive sound hooks/loader and versioned consumer URLs.
 // The legacy player bytes and API contracts must otherwise remain identical.
 for(const name of ['video.html','explore.js']){
  const bytes=await readFile(new URL('../'+name,import.meta.url),'utf8');
  const soundNeutral=bytes
   .replace(/^[ \t]*window\.FUSound\?\.interaction\?\.\('[a-z]+'\);\n/gm,'')
   .replace('    <script src="/ui-sounds.js?v=5" data-fu-sounds></script>\n','')
   .replace('global.js?v=smart-updates-v1','global.js?v=clean-urls-v1')
   .replace('auth.js?v=profile-setup-v1','auth.js')
   .replace('auth.js?v=interaction-sounds-v4','auth.js')
   .replace('    <script src="nav-icons.js?v=floating-pill-nav-v1"></script>\n','')
   .replace('side-nav.js?v=floating-pill-nav-v1','side-nav.js?v=sidebar-v1')
   .replace('bottom-nav.js?v=floating-pill-nav-v1','bottom-nav.js?v=sidebar-v1')
   // v2.5.22 Phase 1a instant-switch nav asset pins: normalize back.
   .replace('side-nav.js?v=instant-switch-v1','side-nav.js?v=sidebar-v1')
   .replace('bottom-nav.js?v=instant-switch-v1','bottom-nav.js?v=sidebar-v1')
   .replace('side-nav.css?v=floating-pill-nav-v1','side-nav.css?v=sidebar-v1')
   .replace('bottom-nav.css?v=floating-pill-nav-v1','bottom-nav.css?v=clean-urls-v1')
   .replace('side-nav.css?v=theme-aware-pill-v1','side-nav.css?v=sidebar-v1')
   .replace('bottom-nav.css?v=theme-aware-pill-v1','bottom-nav.css?v=clean-urls-v1')
   .replace('js/screen-lifecycle.js?v=floating-pill-nav-v1','js/screen-lifecycle.js?v=sidebar-v1')
   .replace('js/screen-lifecycle.js?v=instant-switch-v1','js/screen-lifecycle.js?v=sidebar-v1')
   .replace('video-shell.js?v=floating-pill-nav-v1','video-shell.js?v=gallery-v1')
   .replace('video-player.js?v=engagement-sounds-v1','video-player.js?v=gallery-v1')
   // v2.5.23 engagement sounds in inlined player: normalize the
   // turning-on-only conditionals and quote hook back to legacy lines
   // for the whole-file hash gate (behavior covered by
   // tests/engagement-sounds.test.js).
   // Behavioural fix: auth-gated sounds + repost prepare/confirm
   // normalize back to the same legacy bytes (behaviour covered by
   // tests/engagement-sounds-behaviour.test.js).
   .replace(/^[ \t]*\/\/ Engagement-sound auth gate:[\s\S]*?\n        \}\n\n(?=        function goToProfile)/m,'')
   .replace(/^[ \t]*if \(!wasLiked && engagementSignedIn\(\)\) window\.FUSound\?\.interaction\?\.\('like'\);\n/m,'')
   .replace(/^[ \t]*if \(!v\.liked && engagementSignedIn\(\)\) window\.FUSound\?\.interaction\?\.\('like'\);\n/m,'')
   .replace(/^[ \t]*if \(!v\.saved\) window\.FUSound\?\.interaction\?\.\('save'\);\n/m,'')
   .replace(/(function toggleFollow(?:FromMore)?\(idx\) \{)\n(            const v = videoPosts\[idx\];\n            if \(!v\.authorId \|\| v\.isOwn\) return showToast\("You can't follow yourself"\);)\n            if \(engagementSignedIn\(\)\) window\.FUSound\?\.interaction\?\.\('follow'\);/g,
     "$1\n$2")
   .replace('async function toggleRepost(idx, comment, options = {}) {','async function toggleRepost(idx, comment) {')
   .replace(/^[ \t]*if \(!engagementSignedIn\(\)\) \{ showToast\(window\.fuT\('Please sign in to repost'\), 'o'\); return; \}\n/m,'')
   .replace(/^[ \t]*\/\/ Bubble Loop is prepared[\s\S]*?\? prepareRepostSound\(v\.id\) : null;\n/m,'')
   .replace(/^[ \t]*if \(result\.reposted\) \{ try \{ window\.FUSound\?\.confirmInteraction\?\.\(repostSound, v\.id\); \} catch \(_\) \{\} \}\n/m,'')
   .replace(/^[ \t]*else \{ try \{ window\.FUSound\?\.discardInteraction\?\.\(repostSound\); \} catch \(_\) \{\} \}\n/m,'')
   .replace(/^[ \t]*try \{ window\.FUSound\?\.discardInteraction\?\.\(repostSound\); \} catch \(_\) \{\}\n/m,'')
   .replace('toggleRepost(idx, comment, { silent: true });','toggleRepost(idx, comment);')
   .replace(/^[ \t]*if \(!engagementSignedIn\(\)\) \{ showToast\(window\.fuT\('Please sign in to quote'\), 'o'\); return; \}\n/m,'')
   .replace("                    window.FUSound?.interaction?.('quote');\n",'')
   // v2.5.21 silent comment success in inlined player: normalize back
   // to the legacy toast line for the whole-file hash gate.
   .replace('// Silent success (v2.5.21): comment in list is feedback.', "showToast(parentId ? 'Reply posted' : 'Comment posted');")
   .replace('<svg viewBox="0 0 24 24" data-fu-nav-icon="video"></svg>','<svg viewBox="0 0 24 24"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>');
  const legacy=soundNeutral.replaceAll('side-nav.css?v=sidebar-v1','side-nav.css').replaceAll('side-nav.js?v=sidebar-v1','side-nav.js?v=clean-urls-v1').replaceAll('js/screen-lifecycle.js?v=sidebar-v1','js/screen-lifecycle.js?v=native-tabs-v1').replaceAll('bottom-nav.js?v=sidebar-v1','bottom-nav.js?v=native-tabs-v1').replaceAll('js/screen-lifecycle.js?v=native-tabs-v1','js/screen-lifecycle.js?v=clean-urls-v1').replaceAll('bottom-nav.js?v=native-tabs-v1','bottom-nav.js?v=clean-urls-v1');
  // Approved fullscreen video author header: 17px display name, 14px handle,
  // 15/5 character UI limits, safe escaping and the existing verified badge.
  // Preserve the whole-file hash gate below for every other behavior.
  if(name==='video.html'){
   assert.match(bytes,/\.v-creator-name\s*\{[^}]*font-size:\s*17px;[^}]*font-weight:\s*700;/s);
   assert.match(bytes,/\.v-creator-handle\s*\{[^}]*font-size:\s*14px;/s);
   assert.match(bytes,/Array\.from\(displayName\)\.slice\(0, 15\)/);
   assert.match(bytes,/Array\.from\(username\)\.slice\(0, 5\)/);
   assert.match(bytes,/escapeHtml\(shortDisplayName\)/);
   assert.match(bytes,/escapeHtml\(shortUsername\)/);
   assert.match(bytes,/data-author-badge-wrapper/);
  }
  // Permit only the approved heavier video-action icon outline; keep all other legacy bytes protected.
  const videoStrokeRule=/(\.v-action-btn svg \{[^}]*?stroke-width: )2\.75(;)/s;
  if(name==='video.html') assert.match(legacy,videoStrokeRule,'expected approved 2.75px video icon stroke');
  const behaviorBaseline=name==='video.html'?legacy.replace(videoStrokeRule,(_match,before,after)=>before+'2'+after):legacy;
  // Extraction changes the document envelope. Keep a reviewed shared-document hash
  // and retain the latest author-header and legacy API checks above/below.
  assert.equal(createHash('sha256').update(behaviorBaseline).digest('hex'),contracts[name==='video.html'?'video.html_shared_sha256':name+'_sha256']);
 }
 const canonicalSource=source.replace(/^.*window\.GalleryAPI\?\.changed.*\n/gm,'').replace(/^.*reportEngaged\(postId, '[a-z]+'\).*\n/gm,'');
 for(const name of ['toggleRepostAPI','updateRepostComment','normalizeMedia','mapPost','incrementView'])assert(canonicalSource.includes(contracts[name]),name+' legacy contract changed');
 const f=postsFixture({enabled:false,rows:[outer()],originals:new Map([[id(100),original]])});const [p]=await f.api.loadAllPosts();assert(!('isQuote' in p));assert(!f.calls.some(c=>c.rpc==='load_quote_references'));
 const result=await f.api.toggleRepostAPI(id(200),'Existing video note');assert.equal(result.reposted,true);assert.equal(result.count,3);const call=f.calls.find(c=>c.rpc==='toggle_repost');assert.equal(call.args.p_post_id,id(200));assert.equal(call.args.p_comment,'Existing video note');
});
