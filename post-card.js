// Actual current Home card renderer; shared with Profile Notes.
(function(){
    function buildPostHTML(p, index) {
        const ctx = window.FreeUpperPostContext || {};
        const _builders = window.FreeUpperPostBuilders || {};
        const B = new Proxy(_builders, { get: (t, k) => t[k] || window[k] });
        const escapeHtml = ctx.escapeHtml || window.escapeHtml;
        const truncateName = ctx.truncateName || window.truncateName;
        const getAuthor = ctx.getAuthorFromProfile || window.getAuthorFromProfile;
        const author = getAuthor(p.profile);
        const da = truncateName(author.name, 15);
        const handle = truncateName(author.username || '', 5);
        const aa = author.avatar;
        const verifiedStatus = author.verified_status;

        const repostBanner = B.buildRepostBanner(p);

        const hd = p.description && p.description.trim().length > 0;
        // Title and content are the same text on many posts (composer
        // mirrors the caption into both): render it once, as the
        // title, instead of duplicated title + content blocks.
        const rawContent = (p.content || '').trim() &&
            (p.content || '').trim() === (p.title || '').trim() ? '' : (p.content || '');
        const hasMedia = B.getMediaItems(p).length > 0;
        const th = p.tags && p.tags.length > 0 ?
            `<div class="flex flex-wrap gap-1 mt-2">${p.tags.map(t =>
                `<span class="tag-badge" style="display:inline-block;padding:3px 9px;border-radius:20px;font-size:.7rem;font-weight:600;background:rgba(124,58,237,.08);color:#7C3AED;cursor:pointer;" onclick="event.stopPropagation();window.Router.openHashtag('${escapeHtml(t)}')">#${escapeHtml(t)}</span>`
            ).join('')}</div>` :
            '';
        const mh = B.buildMediaHTML(p, index);
        B.buildFollowButton(p.user_id, da);
        const badgeFn = ctx.getVerifiedBadgeHTML || window.getVerifiedBadgeHTML;
        const badgeHtml = badgeFn ? badgeFn(verifiedStatus) : '';

        const cuForLock = (ctx.getCurrentUser || window.getCurrentUser)();
        const lockPill = (p.is_hidden && p.user_id === cuForLock.id)
            ? '<span style="display:inline-flex;align-items:center;gap:3px;font-size:.68rem;font-weight:700;color:#7C3AED;background:rgba(124,58,237,.1);padding:2px 8px;border-radius:20px;margin-left:4px"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>Only you</span>'
            : '';

        const isRepostClass = repostBanner ? 'is-repost' : '';

        return `<article class="feed-post ${isRepostClass}" data-post-id="${p.id}" data-author-id="${author.id}">
                ${repostBanner}
                <div class="flex items-start gap-3" style="padding:0 16px;">
                  <div class="avatar-plus-wrap">
                    <img data-author-avatar src="${aa}" class="user-mini-avatar" alt="" style="width:40px;height:40px;border-radius:50%;object-fit:cover;cursor:pointer;flex-shrink:0;">
                    ${B.buildFollowPlusButton(p.user_id)}
                  </div>
                  <div style="min-width:0;flex:1;">
                    <div class="flex items-center gap-1.5" style="min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;">
                      <span data-author-name class="font-bold cursor-pointer hover:underline" style="color:var(--text);font-size:17px;line-height:1.3;min-width:0;overflow:hidden;text-overflow:ellipsis;flex-shrink:1;" title="${escapeHtml(author.name)}">${escapeHtml(da)}</span>
                      <span data-author-badge-wrapper style="flex-shrink:0;display:inline-flex;align-items:center;">${badgeHtml}</span>
                      ${handle ? `<span data-author-handle style="font-size:14px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;flex-shrink:1;min-width:0;" title="@${escapeHtml(author.username)}">@${escapeHtml(handle)}</span>` : ''}
                      <span class="text-xs" style="color:var(--muted);flex-shrink:0;">· ${(ctx.formatRelativeTime || window.formatRelativeTime)(p.timestamp || p.date)}</span>
                      ${lockPill}
                    </div>
                    <div class="cursor-pointer mt-0.5">${B.renderPostTitle(p.title, { hasMedia, mentions: p.mentions })}</div>
                    ${hd ? `<p class="text-sm mt-1 leading-relaxed" style="white-space:pre-wrap;color:var(--muted);">${escapeHtml(p.description)}</p>` : ''}
                    <div class="mt-1" id="post-content-${p.id}">
                      ${B.buildContentBlockHTML(p.id, rawContent, hasMedia, { mentions: p.mentions })}
                    </div>
                  </div>
                </div>
                ${mh}
                ${B.buildQuotedPostCard ? B.buildQuotedPostCard(p) : ''}
                ${B.buildPublishedLinkCard ? B.buildPublishedLinkCard(p) : ''}
                <div style="padding:0 16px;">
                  ${th}
                  <div class="post-actions-row" style="position:relative;">
                    ${B.buildActionsRow(p)}
                  </div>
                </div>
              </article>`;
    }
window.FreeUpperPostCard={render:buildPostHTML};
})();

// ─── Post-card builders extracted from index.html (post system Phase 1) ───
// Logic is unchanged from the inline originals; page state (current user,
// following/bookmark/share sets, feed posts, current tab) arrives via
// window.FreeUpperPostContext, owned by post-runtime.js (Phase 4a). The card renderer
// above is untouched.
(function(){
    const ctx = () => window.FreeUpperPostContext || {};
    function escapeHtml(s){ return ctx().escapeHtml ? ctx().escapeHtml(s)
        : String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
    function truncateName(s, m){ return ctx().truncateName ? ctx().truncateName(s, m) : (s || ''); }
    function formatCount(n){ return ctx().formatCount ? ctx().formatCount(n) : String(Number(n) || 0); }
    function getCurrentUser(){ return ctx().getCurrentUser ? ctx().getCurrentUser() : { id: 'guest', isLoggedIn: false }; }
    function getRelationshipState(id){ return ctx().getRelationshipState ? ctx().getRelationshipState(id) : 'follow'; }
    function isBookmarked(id){ return ctx().isBookmarked ? ctx().isBookmarked(id) : false; }
    function isShared(id){ return ctx().isShared ? ctx().isShared(id) : false; }
    function getFeedContext(id){ return window.PostsAPI && window.PostsAPI.getFeedContext ? window.PostsAPI.getFeedContext(id) : null; }
            // ─── TITLE RENDER SYSTEM ────────────────────────────────────────
            const EMOJI_REGEX = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;

            function getTitleType(title, hasMedia) {
                const text = (title || '').trim();
                if (!text) return 'none';
                const withoutEmoji = text.replace(EMOJI_REGEX, '').trim();
                if (!withoutEmoji) return hasMedia ? 'short' : 'emoji';
                const words = text.split(/\s+/).filter(Boolean);
                if (words.length <= 6) return 'short';
                return 'normal';
            }

            function getEmojiSizeClass(title) {
                const count = Array.from((title || '').trim()).length;
                if (count <= 2) return 'fu-emoji-lg';
                if (count <= 5) return 'fu-emoji-md';
                return 'fu-emoji-sm';
            }

            function linkifyContent(text, mentions) {
                let html = escapeHtml(text);
                html = html.replace(/(https?:\/\/[^\s<>"{}|\\^`\[\]]+)/g, u =>
                    `<a href="javascript:void(0)" class="text-primary underline font-medium break-all" data-extlink="${encodeURIComponent(u)}">${u}</a>`
                );
                if (window.Mentions && typeof window.Mentions.renderMentions === 'function' && mentions && mentions.length) {
                    html = window.Mentions.renderMentions(html, mentions);
                }
                if (window.Hashtags && typeof window.Hashtags.hashifyHtml === 'function') {
                    html = window.Hashtags.hashifyHtml(html);
                }
                return html;
            }

            function renderPostTitle(title, opts = {}) {
                const text = title || '';
                const type = getTitleType(text, opts.hasMedia);
                const clampClass = (opts.noClamp || opts.hasMedia === false) ? ' fu-title-noclamp' : '';
                if (type === 'none') return '';
                if (type === 'emoji') {
                    const sizeClass = getEmojiSizeClass(text);
                    return `<div class="fu-emoji-title ${sizeClass}"><span class="fu-emoji-inner">${escapeHtml(text)}</span></div>`;
                }
                if (type === 'short') {
                    return `<div class="fu-short-title${clampClass}">${linkifyContent(text, opts.mentions)}</div>`;
                }
                return `<div class="fu-normal-title${clampClass}">${linkifyContent(text, opts.mentions)}</div>`;
            }

            function getContentType(text, hasMedia) {
                const t = (text || '').trim();
                if (!t) return 'none';
                if (hasMedia) return 'normal';
                const withoutEmoji = t.replace(EMOJI_REGEX, '').trim();
                if (!withoutEmoji) return 'emoji';
                const words = t.split(/\s+/).filter(Boolean);
                if (words.length <= 25) return 'short';
                return 'normal';
            }

            function getContentEmojiSizeClass(text) {
                const count = Array.from((text || '').trim()).length;
                if (count <= 2) return 'fu-c-emoji-lg';
                if (count <= 5) return 'fu-c-emoji-md';
                return 'fu-c-emoji-sm';
            }

            function buildContentBlockHTML(postId, rawContent, hasMedia, opts = {}) {
                const text = rawContent || '';
                const mentions = opts.mentions || [];
                const type = getContentType(text, hasMedia);
                if (type === 'none') return '';
                if (type === 'emoji') {
                    const sizeClass = getContentEmojiSizeClass(text);
                    return `<div class="fu-content-emoji ${sizeClass}"><span class="fu-content-emoji-inner">${escapeHtml(text)}</span></div>`;
                }
                if (type === 'short') {
                    return `<div class="fu-content-bold">${linkifyContent(text, mentions)}</div>`;
                }
                if (opts.noPreview) {
                    return `<div class="content-text">${linkifyContent(text, mentions)}</div>`;
                }

                if (!hasMedia) {
                    // Actual rendered lines determine expansion, not words or characters.
                    const rendered = linkifyContent(text, mentions);
                    return `<div class="content-preview no-media-preview preview-text-${postId}" data-fu-ten-line-preview>${rendered}</div>
                        <div class="content-text full-text-${postId} hidden">${rendered}</div>
                        <button type="button" class="read-more-btn mt-1 text-primary font-semibold text-sm" style="display:none" data-i18n=&#83;&#104;&#111;&#119;&#32;&#109;&#111;&#114;&#101;>Show more</button>`;
                }

                const isLong = text.length > 250;
                if (!isLong) {
                    return `<div class="content-text full-text-${postId}">${linkifyContent(text, mentions)}</div>`;
                }
                const pt = text.substring(0, 250);
                const renderedContent = linkifyContent(text, mentions);
                const renderedPreview = linkifyContent(pt, mentions);
                return `<div class="content-preview preview-text-${postId}">${renderedPreview}</div>
                    <div class="content-text full-text-${postId} hidden">${renderedContent}</div>
                    <button type="button" class="read-more-btn mt-1 text-primary font-semibold text-sm" data-i18n=&#83;&#104;&#111;&#119;&#32;&#109;&#111;&#114;&#101;>Show more</button>`;
            }


            // FreeUpper text-only posts: reveal controls only when content exceeds ten visible lines.
            (function initTenLinePostExpansion() {
                const observed = new WeakSet();
                const resizeObserver = typeof ResizeObserver === 'function'
                    ? new ResizeObserver(entries => entries.forEach(entry => update(entry.target)))
                    : null;
                function update(preview) {
                    if (!preview.isConnected) return;
                    const full = preview.nextElementSibling;
                    const button = full && full.nextElementSibling;
                    if (!full || !button || !button.classList.contains('read-more-btn')) return;
                    // Measure natural text height independently of WebKit line-clamp,
                    // which can report misleading scrollHeight on iOS Safari.
                    const probe = preview.cloneNode(true);
                    probe.removeAttribute('data-fu-ten-line-preview');
                    probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;display:block;overflow:visible;-webkit-line-clamp:unset;height:auto;max-height:none;width:' + preview.getBoundingClientRect().width + 'px;';
                    preview.parentElement.appendChild(probe);
                    const lineHeight = parseFloat(getComputedStyle(preview).lineHeight) || 24;
                    const overflowing = probe.getBoundingClientRect().height > lineHeight * 10 + 2;
                    probe.remove();
                    if (!overflowing) {
                        preview.classList.remove('hidden');
                        full.classList.add('hidden');
                        button.style.display = 'none';
                    } else {
                        button.style.display = '';
                    }
                }
                function scan(root) {
                    if (root.nodeType !== 1) return;
                    const previews = [];
                    if (root.matches?.('[data-fu-ten-line-preview]')) previews.push(root);
                    root.querySelectorAll?.('[data-fu-ten-line-preview]').forEach(el => previews.push(el));
                    previews.forEach(preview => {
                        if (observed.has(preview)) return;
                        observed.add(preview);
                        resizeObserver?.observe(preview);
                        requestAnimationFrame(() => update(preview));
                    });
                }
                // Phase 2 lifecycle: cards release their previews on destroy.
                window.__fuTenLineUnobserve = el => {
                    observed.delete(el);
                    if (resizeObserver) resizeObserver.unobserve(el);
                };
                if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
                    const observer = new MutationObserver(records => {
                        records.forEach(record => record.addedNodes.forEach(scan));
                    });
                    observer.observe(document.documentElement, { childList: true, subtree: true });
                    if (document.readyState === 'loading') {
                        document.addEventListener('DOMContentLoaded', () => scan(document.body), { once: true });
                    } else scan(document.body);
                    if (!resizeObserver) window.addEventListener('resize', () => {
                        document.querySelectorAll('[data-fu-ten-line-preview]').forEach(update);
                    });
                }
            })();


            // Link cards share the Create Post composer's compact visual language.
            const postLinkMetaCache = new Map();
            function buildPublishedLinkCard(post) {
                const source = [post.content, post.title, post.description].filter(Boolean).join(' ');
                const match = source.match(/https?:\/\/[^\s<>"']+/i);
                if (!match) return '';
                let url;
                try { url = new URL(match[0].replace(/[.,!?;:]+$/, '')); if (!['http:', 'https:'].includes(url.protocol)) return ''; }
                catch (_) { return ''; }
                const host = url.hostname.replace(/^www\./, '');
                const safe = s => escapeHtml(String(s)).replace(/"/g, '&quot;');
                const favicon = 'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(host) + '&sz=64';
                return '<a class="published-link-card" data-link-url="' + safe(url.href) + '" href="' + safe(url.href) + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">' +
                    '<img class="plc-logo" src="' + safe(favicon) + '" alt="" loading="lazy" onerror="this.style.visibility=\'hidden\'">' +
                    '<span class="plc-text"><span class="plc-host">' + safe(host) + '</span><span class="plc-title"></span><span class="plc-desc">' + safe(url.href) + '</span></span></a>';
            }
            function hydratePublishedLinkCards(root = document) {
                root.querySelectorAll('.published-link-card:not([data-hydrated])').forEach(card => {
                    card.dataset.hydrated = '1';
                    const url = card.dataset.linkUrl;
                    const apply = meta => {
                        if (!card.isConnected) return;
                        const title = card.querySelector('.plc-title');
                        const desc = card.querySelector('.plc-desc');
                        if (title) { title.textContent = meta.title || ''; title.style.display = meta.title ? '' : 'none'; }
                        if (desc) desc.textContent = meta.description || url;
                        if (meta.logo) {
                            try { const logo = new URL(meta.logo); if (logo.protocol === 'https:') card.querySelector('.plc-logo').src = logo.href; } catch (_) {}
                        }
                    };
                    if (!postLinkMetaCache.has(url)) {
                        postLinkMetaCache.set(url, fetch('https://api.microlink.io/?url=' + encodeURIComponent(url))
                            .then(r => { if (!r.ok) throw new Error('Metadata unavailable'); return r.json(); })
                            .then(j => ({ title: j.data?.title || '', description: j.data?.description || '', logo: j.data?.logo?.url || j.data?.image?.url || '' }))
                            .catch(() => ({})));
                    }
                    postLinkMetaCache.get(url).then(apply);
                });
            }
            window.buildPublishedLinkCard = buildPublishedLinkCard;
            window.hydratePublishedLinkCards = hydratePublishedLinkCards;
            if (typeof MutationObserver === 'function' && typeof document !== 'undefined') new MutationObserver(() => hydratePublishedLinkCards()).observe(document.documentElement, { childList: true, subtree: true });

            function svgComment() {
                return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>';
            }

            function svgCommentOff() {
                return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/><line x1="3" y1="21" x2="21" y2="3" stroke="var(--danger,#DC2626)"/></svg>';
            }

            function svgShare() {
                return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2L15 22l-4-9-9-4z"/></svg>';
            }

            function svgChevronDown() { return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>'; }

            function svgChevronUp() { return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="18 15 12 9 6 15"/></svg>'; }

            function svgHeart(reacted) {
                return reacted ?
                    '<svg class="heart-icon" viewBox="0 0 24 24" fill="#DC2626" stroke="#DC2626" stroke-width="1.5"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>' :
                    '<svg class="heart-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';
            }

            function bookmarkIcon(filled) { const color = filled ? '#FFD700' : 'none'; return `<svg width="19" height="19" viewBox="0 0 24 24" fill="${color}" stroke="#FFD700" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`; }

            function bookmarkIconWithCount(id, filled, count) {
                return `<span class="bookmark-badge ${filled?'bookmarked':''}" data-bookmark="${id}"><span class="bookmark-icon-wrap">${bookmarkIcon(filled)}</span><span class="bookmark-count">${formatCount(count||0)}</span></span>`;
            }

            // ─── REPOST BADGE ─────────────────────────────────────────────
            function repostCountBadge(post) {
                const ctx = window.PostsAPI && window.PostsAPI.getFeedContext ? window.PostsAPI.getFeedContext(post.id) : null;
                const cu = getCurrentUser();
                const reposted = !!(ctx && ctx.repost && ctx.repost.items && ctx.repost.items.some(r => r.user.id === cu
                    .id));
                return `<span class="repost-count-badge repost-btn ${reposted?'reposted':''}" data-repost-btn="${post.id}">
                        <svg class="repost-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m17 1 4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="m7 23-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>
                        <span class="repost-count-num">${formatCount(post.repostCount ?? post.reposts ?? 0)}</span>
                    </span>`;
            }


            function buildFollowPlusButton(authorId) {
                const cu = getCurrentUser();
                if (!authorId || authorId === cu.id) return '';
                const state = getRelationshipState(authorId);
                if (state === 'friends' || state === 'following') return '';
                return `<button class="follow-plus-btn" data-user-id="${authorId}" onclick="toggleFollowPlusHandler(event, '${authorId}')" aria-label="Follow">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                </button>`;
            }


            function buildRepostBanner(p) {
                const ctx = getFeedContext(p.id);
                if (!ctx || !ctx.repost || ctx.repost.items.length === 0) return '';
                const rs = ctx.repost.items;
                const firstUser = rs[0].user;
                const avatarsHtml = rs.slice(0, 3).map(r =>
                    `<img src="${r.user.avatar_url || ''}" class="repost-stack-avatar" alt="${escapeHtml(r.user.display_name)}" onerror="this.src='https://api.dicebear.com/7.x/avataaars/svg?seed=${r.user.display_name}'">`
                ).join('');
                let label;
                if (rs.length === 1) label = escapeHtml(firstUser.display_name || firstUser.username);
                else if (rs.length === 2) label = `${escapeHtml(rs[0].user.display_name)} and ${escapeHtml(rs[1].user.display_name)}`;
                else label = `${escapeHtml(rs[0].user.display_name)} +${rs.length - 1} others`;
                const quoteHtml = ((ctx().getUiPage ? ctx().getUiPage() : 'home') !== 'home' && rs.length === 1 && rs[0].comment && rs[0].comment.trim())
                    ? `<div class="repost-quote">${escapeHtml(rs[0].comment)}</div>` : '';
                return `
                    <div class="repost-banner" data-post-id="${p.id}">
                        <span class="repost-avatar-zone" data-repost-avatar data-user-id="${firstUser.id}">${avatarsHtml}</span>
                        <span class="repost-author" data-repost-name data-post-id="${p.id}">${label}</span>
                        <span class="repost-tag-pill" data-repost-tag data-post-id="${p.id}">
                            <i class="ri-repeat-2-line"></i>
                            Reposted
                        </span>
                        ${quoteHtml}
                    </div>
                `;
            }


            function buildReactionButton(postId) {
                const post = ctx().findPost ? ctx().findPost(postId) : null;
                const count = post ? (post.reactions?.like ?? post.likes ?? post.likeCount ?? 0) : 0;
                const reacted = post ? !!post.likedByMe : false;
                return `<button type="button" class="reaction-btn ${reacted?'reacted':''}" data-reaction="like">
                        <span class="heart-icon-wrap">${svgHeart(reacted)}</span>
                        <span class="reaction-count">${formatCount(count)}</span>
                    </button>`;
            }

            // ─── FOLLOW BUTTON ──────────────────────────────────────────────
            function relLabel(state) {
                if (state === 'friends') return 'Friends';
                if (state === 'following') return 'Following';
                if (state === 'follow-back') return 'Follow Back';
                return 'Follow';
            }

            function buildFollowButton(authorId, authorName) {
                const cu = getCurrentUser();
                if (!authorId || authorId === cu.id) return `<span class="follow-btn hidden-follow"></span>`;
                const state = getRelationshipState(authorId);
                if (state === 'friends' || state === 'following') return `<span class="follow-btn hidden-follow"></span>`;
                return `<button class="follow-btn rel-${state}" data-user-id="${authorId}" data-rel-state="${state}" onclick="toggleFollowHandler(event, '${authorId}')">${relLabel(state)}</button>`;
            }


            function buildQuotedPostCard(post) {
                if (!post || !(post.isQuote || post.quotedPostId || post.quoted_post_id)) return '';
                const q = post.quotedPost;
                if (!q || q.unavailable || q.is_hidden || q.is_deleted || q.visibility !== 'public' || q.protectedMedia) {
                    return '<div class="fu-quote-card fu-quote-status">This post is unavailable</div>';
                }
                const p = q.profile || {};
                const safeUrl = value => { try { const u = new URL(value); return /^https?:$/.test(u.protocol) ? escapeHtml(u.href) : ''; } catch (_) { return ''; } };
                const media = (q.media || []).find(m => !m.protected && !m.assetId && (m.type === 'image' || m.type === 'video'));
                const thumb = media ? safeUrl(media.type === 'video' ? media.thumbnailUrl : media.url) : '';
                const avatar = safeUrl(p.avatar_url);
                const verifiedStatus = p.verified_status && p.verified_status !== 'none' ? p.verified_status : (p.verified ? 'verified' : 'none');
                const badgeHtml = window.getVerifiedBadgeHTML ? window.getVerifiedBadgeHTML(verifiedStatus) : '';
                const displayName = p.display_name || p.username || 'Anonymous';
                const handle = p.username ? '@' + truncateName(p.username, 5) : '';
                return `<button type="button" class="fu-quote-card" data-fu-quote data-fu-quote-id="${escapeHtml(q.id)}" aria-label="Open quoted post">
                    <div class="fu-quote-head">${avatar ? `<img src="${avatar}" alt="">` : ''}<strong title="${escapeHtml(displayName)}">${escapeHtml(truncateName(displayName, 15))}</strong>${badgeHtml}${handle ? `<span class="fu-quote-meta" title="@${escapeHtml(p.username)}">${escapeHtml(handle)}</span>` : ''}</div>
                    <div class="fu-quote-text">${escapeHtml([q.title, q.content].filter(Boolean).join('\n'))}</div>
                    ${thumb ? `<img class="fu-quote-media" src="${thumb}" alt="Quoted post media" loading="lazy">` : ''}
                </button>`;
            }

            // ─── ACTIONS ROW ──────────────────────────────────────────────────
            function buildActionsRow(p) {
                const bm = isBookmarked(p.id),
                    shared = isShared(p.id),
                    off = !!p.commentsHidden,
                    cc = Array.isArray(p.comments) ? p.comments.filter(c => c.approved !== false).length : (p
                        .comments || 0);
                return `<div class="post-actions-row" data-post-reactions="${p.id}">
                        ${buildReactionButton(p.id)}
                        <span class="comment-btn ${off?'comments-off':''}">${off?svgCommentOff():svgComment()}<span class="comment-count">${formatCount(cc)}</span></span>
                        ${repostCountBadge(p)}
                        <span class="share-btn ${shared?'shared':''}" data-share-post="${p.id}">${svgShare()}<span class="share-count">${formatCount(p.shareCount ?? p.shares ?? 0)}</span></span>
                        ${bookmarkIconWithCount(p.id, bm, p.bookmarkCount ?? p.bookmarks ?? 0)}
                    </div>`;
            }


    window.FreeUpperPostBuilders = Object.assign(window.FreeUpperPostBuilders || {}, {
        linkifyContent, renderPostTitle, buildContentBlockHTML,
        buildPublishedLinkCard, hydratePublishedLinkCards,
        svgComment, svgCommentOff, svgShare, svgChevronDown, svgChevronUp, svgHeart,
        bookmarkIcon, bookmarkIconWithCount, repostCountBadge,
        buildFollowPlusButton, buildRepostBanner, buildReactionButton, relLabel,
        buildFollowButton, buildQuotedPostCard, buildActionsRow
    });
    for (const [name, fn] of Object.entries({ buildPublishedLinkCard, hydratePublishedLinkCards,
        renderPostTitle, buildContentBlockHTML, buildRepostBanner, buildFollowButton,
        buildFollowPlusButton, buildQuotedPostCard, buildActionsRow })) if (typeof window[name] !== 'function') window[name] = fn;
})();

// ─── fu-post-card / fu-post-engagements elements (post system Phase 2) ──
// Light DOM: the element renders the exact existing card markup through
// the FreeUpperPostCard.render shim (byte-identical, fixture-pinned), then
// wraps the media block in <fu-post-media> and the actions row in
// <fu-post-engagements>. Appearance, classes, data-post-id seen-tracking
// and protected-media placeholders are unchanged. The component emits
// bubbling fu:* intent events; the page wires them to the existing
// handlers/PostsAPI (optimistic UI stays where it is). It never calls
// Supabase itself.
(function(){
    const registry = new Set();
    const ctx = () => window.FreeUpperPostContext || {};
    const formatCount = n => ctx().formatCount ? ctx().formatCount(n) : String(Number(n) || 0);

    function wrapMedia(article, postId) {
        const blocks = Array.from(article.children);
        const headerBlock = blocks.find(block => block.querySelector('.avatar-plus-wrap')) || null;
        const finalBlock = blocks.find(block => block.querySelector('[data-post-reactions]')) || null;
        if (!headerBlock || !finalBlock) return null;
        const mediaNodes = [];
        let node = headerBlock.nextElementSibling;
        while (node && node !== finalBlock) {
            const next = node.nextElementSibling;
            if (!node.classList.contains('fu-quote-card') && !node.classList.contains('published-link-card')) {
                mediaNodes.push(node);
            }
            node = next;
        }
        if (!mediaNodes.length) return null;
        const media = document.createElement('fu-post-media');
        media.dataset.fuPostId = postId;
        mediaNodes[0].before(media);
        mediaNodes.forEach(n => media.appendChild(n));
        return media;
    }

    function wrapEngagements(article, postId) {
        const actions = article.querySelector('[data-post-reactions]');
        if (!actions) return null;
        const engagements = document.createElement('fu-post-engagements');
        engagements.dataset.fuPostId = postId;
        actions.before(engagements);
        engagements.appendChild(actions);
        return engagements;
    }

    const INTENT_RULES = [
        ['[data-fu-quote]', 'fu:quote-open'],
        ['.reaction-btn', 'fu:like'],
        ['.bookmark-badge', 'fu:bookmark'],
        ['.share-btn', 'fu:share'],
        ['[data-repost-btn]', 'fu:repost'],
        ['.comment-btn', 'fu:comment-open'],
        ['.follow-plus-btn', 'fu:follow'],
        ['.mention-link', 'fu:author-open'],
        ['.user-mini-avatar', 'fu:author-open'],
        ['[data-repost-avatar]', 'fu:author-open'],
        ['[data-repost-name]', 'fu:repost-open'],
        ['[data-repost-tag]', 'fu:repost-open'],
        ['[data-gallery-post]', 'fu:media-open'],
        ['[data-extlink]', 'fu:link-open'],
        ['.tag-badge', 'fu:hashtag-open'],
        ['.read-more-btn', 'fu:content-toggle'],
    ];

    function defineElements() {
        if (typeof HTMLElement === 'undefined' || !window.customElements) return false;

        if (!customElements.get('fu-post-engagements')) {
            customElements.define('fu-post-engagements', class extends HTMLElement {
                destroy() {}
            });
        }
        if (customElements.get('fu-post-card')) return true;

        customElements.define('fu-post-card', class extends HTMLElement {
            constructor() {
                super();
                this._post = null;
                this._index = 0;
                this.mode = 'full';
                this.context = null;
                this._rendered = false;
                this._onClick = event => this._emitIntent(event);
            }
            set post(value) { this._post = value; if (value && this.isConnected && !this._rendered) this.renderCard(); }
            get post() { return this._post; }
            set index(value) { this._index = value; }
            get index() { return this._index; }
            get postId() { return this._post ? this._post.id : this.dataset.postId; }

            connectedCallback() {
                if (this.getAttribute('mode')) this.mode = this.getAttribute('mode');
                registry.add(this);
                this.addEventListener('click', this._onClick);
                if (this._post && !this._rendered) this.renderCard();
            }
            disconnectedCallback() {
                registry.delete(this);
                this.removeEventListener('click', this._onClick);
                this._releaseMedia();
            }
            destroy() {
                this._releaseMedia();
                registry.delete(this);
            }
            _releaseMedia() {
                const media = this.querySelector('fu-post-media');
                if (media && typeof media.destroy === 'function') media.destroy();
                else if (window.FreeUpperPostBuilders && window.FreeUpperPostBuilders.releasePostMedia) {
                    window.FreeUpperPostBuilders.releasePostMedia(this);
                }
                this.querySelectorAll('[data-fu-ten-line-preview]').forEach(el => {
                    if (window.__fuTenLineUnobserve) window.__fuTenLineUnobserve(el);
                });
            }

            renderCard() {
                if (!this._post) return;
                if (this._rendered) this._releaseMedia();
                this.dataset.mode = this.mode || 'full';
                this.innerHTML = window.FreeUpperPostCard.render(this._post, this._index);
                const article = this.querySelector('article.feed-post');
                if (article) {
                    wrapMedia(article, this._post.id);
                    wrapEngagements(article, this._post.id);
                    // Inline handlers the component now owns via fu:* events.
                    article.querySelectorAll('.tag-badge[onclick], .follow-plus-btn[onclick]')
                        .forEach(el => el.removeAttribute('onclick'));
                }
                this._rendered = true;
                // Standalone inline video: Plyr + autoplay observer are
                // owned by the Post System, identical on every surface.
                if (window.FreeUpperPostMedia) window.FreeUpperPostMedia.initInline(this, {
                    scrollRoot: this._fuSurface ? this._fuSurface.scrollRoot : undefined,
                });
            }

            // Patch counts/state in place; media elements are never
            // recreated, so playing video and gallery position survive.
            update(post, opts = {}) {
                if (!post) return;
                this._post = Object.assign({}, this._post, post);
                const p = this._post;
                const animate = typeof opts.animateCount === 'function'
                    ? opts.animateCount
                    : (el, text) => { el.textContent = text; };
                const setCount = (selector, value) => {
                    const el = this.querySelector(selector);
                    if (el) animate(el, formatCount(value || 0));
                };
                setCount('.reaction-count', p.reactions ? p.reactions.like : p.likes);
                setCount('.comment-count', Array.isArray(p.comments)
                    ? p.comments.filter(c => c.approved !== false).length : p.comments);
                setCount('.repost-count-num', p.repostCount);
                setCount('.share-count', p.shareCount);
                setCount('.bookmark-count', p.bookmarkCount);
                setCount('.views-count span', p.views);

                const reactionBtn = this.querySelector('.reaction-btn');
                if (reactionBtn && typeof p.likedByMe === 'boolean') {
                    reactionBtn.classList.toggle('reacted', p.likedByMe);
                    const wrap = reactionBtn.querySelector('.heart-icon-wrap');
                    const builders = window.FreeUpperPostBuilders || {};
                    if (wrap && builders.svgHeart) wrap.innerHTML = builders.svgHeart(p.likedByMe);
                }
                const bookmark = this.querySelector('.bookmark-badge');
                if (bookmark && typeof p.bookmarkedByMe === 'boolean') {
                    bookmark.classList.toggle('bookmarked', p.bookmarkedByMe);
                    const wrap = bookmark.querySelector('.bookmark-icon-wrap');
                    const builders = window.FreeUpperPostBuilders || {};
                    if (wrap && builders.bookmarkIcon) wrap.innerHTML = builders.bookmarkIcon(p.bookmarkedByMe);
                }
                const share = this.querySelector('.share-btn');
                if (share && typeof p.sharedByMe === 'boolean') share.classList.toggle('shared', p.sharedByMe);
                const repost = this.querySelector('[data-repost-btn]');
                if (repost && typeof p.myRepost === 'boolean') repost.classList.toggle('reposted', p.myRepost);
                const comment = this.querySelector('.comment-btn');
                if (comment && typeof p.commentsHidden === 'boolean') {
                    comment.classList.toggle('comments-off', p.commentsHidden);
                }
            }

            _emitIntent(event) {
                const target = event.target;
                if (!target || !target.closest) return;
                if (target.closest('.plyr__controls') || target.closest('.plyr__control--overlaid')) return;
                for (const [selector, type] of INTENT_RULES) {
                    const source = target.closest(selector);
                    if (!source || !this.contains(source)) continue;
                    const detail = {
                        postId: this.postId,
                        authorId: (this._post && this._post.user_id) || null,
                        card: this,
                        surface: this._fuSurface || null,
                        source,
                        article: this.querySelector('article.feed-post'),
                    };
                    if (type === 'fu:media-open') {
                        detail.postId = source.dataset.galleryPost || detail.postId;
                        detail.mediaIndex = Number(source.dataset.galleryIndex || 0);
                    }
                    if (type === 'fu:author-open') {
                        detail.authorId = source.dataset.userid || source.dataset.userId || detail.authorId;
                    }
                    if (type === 'fu:follow') detail.authorId = source.dataset.userId || detail.authorId;
                    if (type === 'fu:hashtag-open') detail.hashtag = source.textContent.replace('#', '').trim();
                    if (type === 'fu:link-open') {
                        try { detail.url = decodeURIComponent(source.dataset.extlink || ''); } catch (_) { detail.url = ''; }
                    }
                    if (type === 'fu:share') detail.postId = source.dataset.sharePost || detail.postId;
                    if (type === 'fu:quote-open') {
                        detail.quotedPostId = source.dataset.fuQuoteId || null;
                        detail.quotedPost = (this._post && this._post.quotedPost) || null;
                        event.preventDefault();
                    }
                    if (type === 'fu:repost') detail.postId = source.dataset.repostBtn || detail.postId;
                    event._fuHandled = true;
                    this.dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
                    return;
                }
            }
        });
        return true;
    }

    const defined = defineElements();
    window.FreeUpperPostCard = Object.assign(window.FreeUpperPostCard || {}, {
        create(post, index = 0, opts = {}) {
            if (!defined) return null;
            const card = document.createElement('fu-post-card');
            card.post = post;
            card.index = index;
            card.mode = opts.mode || 'full';
            card.context = opts.context || null;
            card.renderCard();
            return card;
        },
        cardsFor(postId) {
            return Array.from(registry).filter(card => card.postId === postId);
        },
        updateById(postId, post, opts) {
            const cards = this.cardsFor(postId);
            cards.forEach(card => card.update(post, opts));
            return cards.length;
        },
        registered: defined,
    });
})();
