import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';import {createHash} from 'node:crypto';import vm from 'node:vm';
// Immutable approved-main fingerprints work with Actions' shallow checkout.
const approved=JSON.parse(await readFile(new URL('./fixtures/gallery-main-baseline.json',import.meta.url),'utf8'));
const sha=value=>createHash('sha256').update(value).digest('hex');
test('approved authentication, identity, Chat, publishing and backend fingerprints remain intact',async()=>{
 // Fingerprints are refreshed only for reviewed changes: private-text E2EE
 // fail-closed guards (chatUpgrade), the three-step profile setup
 // onboarding (profileSetupUpgrade) and default E2EE phases 1-3 (1:1,
 // group text and media, defaultE2eeUpgrade), Smart Updates
 // (smartUpdatesUpgrade) and the standalone home header v2.4.1 badge
 // (standaloneHeaderUpgrade) and Recommendation Phase 1 v2.4.2 badge
 // (recommendationUpgrade) and D10 profiles-exposure v2.4.3 badge (d10Upgrade) and D3 data-minimization v2.4.4 badge (d3Upgrade) and Phase 2b serving v2.4.5 badge (servingUpgrade) and Notifications redesign v2.4.6 badge (notificationsUpgrade) and Seen-recycling v2.4.7 badge (seenRecyclingUpgrade) and Notifications actor-dedupe v2.4.8 badge (notificationsDedupeUpgrade) and Post system Phase 1 extraction v2.4.9 badge (postSystemUpgrade) and Phase 2 component v2.5.0 badge (postSystemPhase2Upgrade) and Phase 3 viewer/comments v2.5.1 badge (postSystemPhase3Upgrade) and Profile Notes viewer v2.5.2 badge (profileNotesViewerUpgrade) and Notes scroll-after-viewer v2.5.3 badge (notesScrollUpgrade) and Post system Phase 4a standalone runtime v2.5.4 badge (postSystemPhase4aUpgrade; renderer now resolves builders/context from the runtime instead of Home globals, output byte-identical, hash pin deliberately re-pinned) and Phase 4b Notifications in place v2.5.5 badge (postSystemPhase4bUpgrade) and Notifications engagement parity v2.5.6 badge (notificationsParityUpgrade; bookmark/repost icons standalone, counts normalized at first paint) and Post system Phase 4c Search consumer v2.5.7 badge (postSystemPhase4cUpgrade; Search duplicate viewer deleted, reviewed search.html/search.js fingerprints) and Search trending-post Home-card parity + scroll performance v2.5.8 badge (searchTrendingParityUpgrade) and Search full post-card attribute parity v2.5.9 badge (searchAttributesUpgrade; standalone Inter/Poppins + utilities in post-card.css, caption dedupe, Search scroll-stuck content-visibility removal, reviewed search.html fingerprint). and Post System completeness v2.5.10 badge (postCompletenessUpgrade; inline video autoplay, fullscreen post+comments, standalone share/repost sheets, unified asset pins, reviewed search/settings fingerprints) and Post modal parity v2.5.11 badge (postModalParityUpgrade; one identical Home fullscreen post modal standalone on Home/Search/Notifications/Notes/shared, reviewed search/settings fingerprints) and Post System independence v2.5.12 badge (postIndependenceUpgrade; mount/preview API, canonical Search cards, container scroll-lock, Notes back lifecycle, reviewed search/settings fingerprints). Gallery's original pins remain
 // immutable for every unrelated production surface.
 assert.deepEqual(Object.keys(approved.chatUpgrade.files).sort(),['.github/workflows/chat-ui-release-checks.yml','.github/workflows/cloudflare-tests.yml','chat.html','chat.js']);
 assert.deepEqual(Object.keys(approved.profileSetupUpgrade.files).sort(),['auth.js','chat.html','search.html','settings.html','settings.js']);
 assert.deepEqual(Object.keys(approved.defaultE2eeUpgrade.files).sort(),['chat.html','chat.js','settings.html','settings.js']);
 assert.match(approved.chatUpgrade.files['chat.js'],/^[a-f0-9]{64}$/,'reviewed chat.js fingerprint must be a full SHA-256');
 for(const [file,expected] of Object.entries(approved.files))assert.equal(sha(await readFile(file)),approved.postIndependenceUpgrade.files[file] || approved.postModalParityUpgrade.files[file] || approved.postCompletenessUpgrade.files[file] || approved.searchAttributesUpgrade.files[file] || approved.searchTrendingParityUpgrade.files[file] || approved.postSystemPhase4cUpgrade.files[file] || approved.notificationsParityUpgrade.files[file] || approved.postSystemPhase4bUpgrade.files[file] || approved.postSystemPhase4aUpgrade.files[file] || approved.notesScrollUpgrade.files[file] || approved.profileNotesViewerUpgrade.files[file] || approved.postSystemPhase3Upgrade.files[file] || approved.postSystemPhase2Upgrade.files[file] || approved.postSystemUpgrade.files[file] || approved.notificationsDedupeUpgrade.files[file] || approved.seenRecyclingUpgrade.files[file] || approved.notificationsUpgrade.files[file] || approved.servingUpgrade.files[file] || approved.d3Upgrade.files[file] || approved.d10Upgrade.files[file] || approved.recommendationUpgrade.files[file] || approved.standaloneHeaderUpgrade.files[file] || approved.smartUpdatesUpgrade.files[file] || approved.defaultE2eeUpgrade.files[file] || approved.profileSetupUpgrade.files[file] || approved.chatUpgrade.files[file] || expected,file);
});
test('shared Home renderer is extracted exactly from current main',async()=>{
 const actual={};vm.runInNewContext(await readFile('post-card.js','utf8'),{window:actual});
 assert.equal(sha(actual.FreeUpperPostCard.render.toString()),approved.homeRendererSha256);
});
test('shared Video uses latest main CSS and DOM; Gallery changes are a separate context',async()=>{
 assert.equal(sha((await readFile('video-player.css','utf8')).trim()),approved.videoCssSha256);
 let markup;vm.runInNewContext(await readFile('video-shell.js','utf8'),{document:{body:{insertAdjacentHTML:(at,s)=>markup=s,hasAttribute:()=>false}}});assert.equal(sha(markup),approved.videoDomSha256);
 const player=await readFile('video-player.js','utf8');assert(player.includes('shortDisplayName'));assert(player.includes('shortUsername'));assert(player.includes("if (!galleryMode) await authorizeVideoMedia(videoEntries)"));
});
test('cache manifest preserves unrelated main pins and uses the reviewed cache upgrades',async()=>{
 const source=await readFile('service-worker.js','utf8');
 const replacements={...approved.chatUpgrade.cacheReplacements,...approved.profileSetupUpgrade.cacheReplacements,...approved.defaultE2eeUpgrade.cacheReplacements,...approved.smartUpdatesUpgrade.cacheReplacements,...approved.postSystemPhase4cUpgrade.cacheReplacements,...approved.searchTrendingParityUpgrade.cacheReplacements,...approved.searchAttributesUpgrade.cacheReplacements,...approved.postCompletenessUpgrade.cacheReplacements,...approved.postModalParityUpgrade.cacheReplacements,...approved.postIndependenceUpgrade.cacheReplacements};
 const urls=s=>Array.from(s.matchAll(/  '(\.\/[^']+)'/g),m=>m[1]);for(const url of approved.cacheUrls)assert(urls(source).includes(replacements[url] || url),url);
 assert(!urls(source).includes('./chat.js?v=clean-urls-v1'));
 assert((await readFile('chat.html','utf8')).includes('chat.js?v=e2ee-default-v13'));
 assert(source.includes(approved.postIndependenceUpgrade.cacheName));
 for(const file of ['posts.js?v=notes-gallery-v1','foryou.js?v=post-independence-v1','post-card.js','inline-video.js','video-player.js','video-player.css','gallery-viewer.html'])assert(source.includes(file));
});
