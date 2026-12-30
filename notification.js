// ============================================================
// notification.js — FreeUpper Notification Center (v1)
//
// Reads directly from the `notifications` table under the RLS +
// column-privilege model we validated: authenticated users can
// SELECT only their own rows (receiver_id = auth.uid()) and UPDATE
// only the `read` column on their own rows. No direct INSERT.
//
// KNOWN v1 LIMITATIONS (deliberate, not oversights):
//  - Grouping ("Daniel and 14 others liked your post") is done
//    client-side here, not by a write-time aggregation trigger.
//    It groups ALL matching like/repost rows for the same post,
//    not just consecutive ones — fine for now, may need revisiting
//    once volume is real.
//  - The "System" tab has no producer yet (no admin panel exists),
//    so it will always render empty. UI is ready for when it does.
//  - Phase 4b: post-related taps open the standalone Post System
//    viewer in place over Notifications (comment focused when the
//    notification carries one); close returns to the exact scroll
//    position. No routing through Home/Search/Profile.
// ============================================================

(function () {
    'use strict';

    const DEFAULT_AVATAR = 'data:image/svg+xml,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="50" fill="#E5E7EB"/><circle cx="50" cy="38" r="16" fill="#9CA3AF"/><ellipse cx="50" cy="75" rx="30" ry="22" fill="#9CA3AF"/></svg>'
    );
    const GROUPABLE_TYPES = new Set(['like', 'repost']);
    const SYSTEM_TYPES = new Set(['system', 'verified']);
    const PAGE_LIMIT = 60;

    let currentUser = null;
    let activeTab = 'activity';
    let activeFilter = 'all';
    const FILTERS = {
        all: () => true,
        likes: r => r.type === 'like',
        comments: r => r.type === 'comment' || r.type === 'reply' || (r.type === 'mention' && r.comment_id),
        follows: r => r.type === 'follow'
    };
    let rawNotifications = [];
    let realtimeChannel = null;
    let loadFailed = false;
    let authRequired = false;
    let closeActiveMenu = null;

    // ─── HELPERS ──────────────────────────────────────────────
    function escapeHtml(s) {
        const d = document.createElement('div');
        d.textContent = s || '';
        return d.innerHTML;
    }

    const attr = value => escapeHtml(value == null ? '' : String(value))
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    function safeMediaUrl(value, allowDataImage = false) {
        if (!value) return '';
        try {
            const url = new URL(String(value), window.location.href);
            if (['http:', 'https:', 'blob:'].includes(url.protocol)) return url.href;
            if (allowDataImage && url.protocol === 'data:' && /^data:image\//i.test(String(value))) return String(value);
        } catch (error) { /* fall through to the safe empty value */ }
        return '';
    }

    function notificationTypeClass(type) {
        return ['like', 'comment', 'reply', 'follow', 'mention', 'repost', 'system', 'verified'].includes(type)
            ? 't-' + type
            : 't-system';
    }

    function getCurrentUser() {
        if (window.AuthUser && window.AuthUser.getCurrentUser) return window.AuthUser.getCurrentUser();
        return null;
    }

    function truncateName(name, max) {
        name = name || 'Someone';
        return name.length > max ? name.slice(0, max) + '…' : name;
    }

    function formatRelativeTime(iso) {
        const parsed = window.FreeUpperTime.parseTimestamp(iso);
        if (!parsed) return '';
        const then = parsed.getTime();
        const diff = Math.floor((Date.now() - then) / 1000);
        if (diff < 60) return 'Just now';
        if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
        if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
        if (window.FreeUpperTime.localDayDifference(parsed) === 1) return 'Yesterday';
        if (diff < 604800) return Math.floor(diff / 86400) + 'd ago';
        return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }

    function dateBucket(iso) {
        const diffDays = window.FreeUpperTime.localDayDifference(iso);
        if (diffDays === null) return 'Earlier';
        if (diffDays === 0) return 'Today';
        if (diffDays === 1) return 'Yesterday';
        if (diffDays < 7) return 'This Week';
        return 'Earlier';
    }

    function showToast(msg) {
        const w = document.getElementById('tw');
        if (!w) return;
        const el = document.createElement('div');
        el.className = 'toast';
        el.textContent = msg;
        w.appendChild(el);
        setTimeout(() => el.remove(), 2400);
    }

    // ─── SVG ICONS PER TYPE ───────────────────────────────────
    const ICONS = {
        like: '<svg viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
        comment: '<svg viewBox="0 0 24 24"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>',
        reply: '<svg viewBox="0 0 24 24"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>',
        follow: '<svg viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="17" y1="11" x2="23" y2="11"/></svg>',
        mention: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-9 9"/></svg>',
        repost: '<svg viewBox="0 0 24 24"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
        system: '<svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
        verified: '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>'
    };

    function typeIcon(type) { return ICONS[type] || ICONS.system; }

    // ─── FETCH ────────────────────────────────────────────────
    async function fetchNotifications() {
        const { data, error } = await window.sb
            .from('notifications')
            .select('id, receiver_id, actor_id, type, post_id, comment_id, read, created_at')
            .order('created_at', { ascending: false })
            .limit(PAGE_LIMIT);

        if (error) {
            console.error('fetchNotifications error:', error);
            loadFailed = true;
            showToast(window.fuT('Could not load notifications'));
            return null;
        }
        loadFailed = false;
        return data || [];
    }

    async function hydrate(rows) {
        const actorIds = [...new Set(rows.map(r => r.actor_id).filter(Boolean))];
        const postIds = [...new Set(rows.map(r => r.post_id).filter(Boolean))];
        const commentIds = [...new Set(rows.map(r => r.comment_id).filter(Boolean))];

        const [actorsRes, postsRes, commentsRes] = await Promise.all([
            actorIds.length
                ? window.sb.from('profiles').select('id, username, display_name, avatar_url, verified_status').in('id', actorIds)
                : Promise.resolve({ data: [] }),
            postIds.length
                ? window.sb.from('posts').select('id, title, content, media_url, media_type, user_id').in('id', postIds)
                : Promise.resolve({ data: [] }),
            commentIds.length
                ? window.sb.from('comments').select('id, message, post_id, user_id').in('id', commentIds)
                : Promise.resolve({ data: [] })
        ]);

        [actorsRes, postsRes, commentsRes].forEach(result => {
            if (result && result.error) console.error('notification hydration error:', result.error);
        });
        const actorMap = new Map((actorsRes.data || []).map(a => [a.id, a]));
        const postMap = new Map((postsRes.data || []).map(p => [p.id, p]));
        const commentMap = new Map((commentsRes.data || []).map(c => [c.id, c]));

        return rows.map(r => ({
            ...r,
            actor: actorMap.get(r.actor_id) || null,
            post: r.post_id ? (postMap.get(r.post_id) || null) : null,
            comment: r.comment_id ? (commentMap.get(r.comment_id) || null) : null
        }));
    }

    // ─── GROUPING (client-side stopgap — see file header) ─────
    function actorIdentity(row) {
        return row.actor_id || (row.actor && row.actor.id) || null;
    }

    function groupActor(row, identity) {
        if (row.actor) {
            return identity && !row.actor.id ? { ...row.actor, id: identity } : row.actor;
        }
        // Keep a placeholder per distinct actor ID so a missing/deleted
        // profile still counts as one person in the grouped label. Rows with
        // no actor ID cannot be proven to be the same person, so each keeps
        // its own placeholder instead of being collapsed into another actor.
        return identity ? { id: identity } : {};
    }

    function groupNotifications(rows) {
        const groups = [];
        const indexByKey = new Map();
        const actorIdsByGroup = new Map();

        rows.forEach(row => {
            const identity = actorIdentity(row);
            if (GROUPABLE_TYPES.has(row.type)) {
                const key = row.type + ':' + (row.post_id || '') + ':' + (row.comment_id || '');
                if (indexByKey.has(key)) {
                    const g = groups[indexByKey.get(key)];
                    const seenActorIds = actorIdsByGroup.get(key);
                    // Deduplicate people by actor ID, never by display name:
                    // distinct accounts may legitimately share a name. Every
                    // notification ID is retained below for mark-read.
                    if (!identity || !seenActorIds.has(identity)) {
                        g.actors.push(groupActor(row, identity));
                        if (identity) seenActorIds.add(identity);
                    }
                    g.ids.push(row.id);
                    g.read = g.read && row.read;
                    if (new Date(row.created_at) > new Date(g.created_at)) g.created_at = row.created_at;
                    return;
                }
                indexByKey.set(key, groups.length);
                actorIdsByGroup.set(key, new Set(identity ? [identity] : []));
                groups.push({ ...row, actors: [groupActor(row, identity)], ids: [row.id] });
                return;
            }
            groups.push({ ...row, actors: [groupActor(row, identity)], ids: [row.id] });
        });

        groups.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        return groups;
    }

    function actorsLabel(actors) {
        const seenActorIds = new Set();
        const uniqueActors = actors.filter(Boolean).filter(actor => {
            if (!actor.id) return true;
            if (seenActorIds.has(actor.id)) return false;
            seenActorIds.add(actor.id);
            return true;
        });
        const names = uniqueActors.map(a => truncateName(a.display_name || a.username || 'Someone', 18));
        if (names.length === 0) return 'Someone';
        if (names.length === 1) return names[0];
        if (names.length === 2) return `${names[0]} and ${names[1]}`;
        return `${names[0]}, ${names[1]} and ${names.length - 2} other${names.length - 2 === 1 ? '' : 's'}`;
    }

    // ─── TEXT PER TYPE ────────────────────────────────────────
    function notifText(g) {
        const who = `<b>${escapeHtml(actorsLabel(g.actors))}</b>`;
        switch (g.type) {
            case 'like':
                return g.comment_id ? `${who} liked your comment` : `${who} liked your post`;
            case 'comment':
                return `${who} commented on your post`;
            case 'reply':
                return `${who} replied to your comment`;
            case 'follow':
                return `${who} started following you`;
            case 'mention':
                return g.comment_id ? `${who} mentioned you in a comment` : `${who} mentioned you in a post`;
            case 'repost':
                return `${who} reposted your post`;
            case 'verified':
                return `Your account has been verified`;
            case 'system':
            default:
                return escapeHtml(g.text || 'FreeUpper notification');
        }
    }

    function previewText(g) {
        if (g.comment && g.comment.message) return g.comment.message;
        if (g.post) return g.post.title || g.post.content || '';
        return '';
    }

    // ─── RENDER ───────────────────────────────────────────────
    function renderSkeleton() {
        let html = '';
        for (let i = 0; i < 5; i++) {
            html += `<div class="skeleton-row">
                <div class="skl av"></div>
                <div style="flex:1;">
                    <div class="skl line" style="width:70%;"></div>
                    <div class="skl line" style="width:45%;height:10px;"></div>
                </div>
            </div>`;
        }
        const root = document.getElementById('listRoot');
        if (!root) return;
        root.setAttribute('aria-busy', 'true');
        root.innerHTML = html;
    }

    function buildRow(g) {
        const actor = g.actors.find(Boolean) || {};
        const post = g.post;
        let preview = '';
        if (g.post_id && !post) {
            preview = '<div class="notif-unavailable" data-i18n="This post is no longer available">This post is no longer available</div>';
        } else if (['comment', 'reply', 'mention'].includes(g.type) && previewText(g)) {
            const quote = g.type === 'comment';
            const text = escapeHtml(previewText(g));
            preview = `<div><div class="notif-preview ${quote ? 'quote' : ''}">${quote ? '“' + text + '”' : text}</div></div>`;
        }

        const parsed = window.FreeUpperTime.parseTimestamp(g.created_at);
        const date = parsed ? parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
        const relative = formatRelativeTime(g.created_at);
        const time = !relative || relative === date ? date : (date ? `${relative} • ${date}` : relative);
        const text = notifText(g);
        const plainText = text.replace(/<[^>]*>/g, '');

        let side = '';
        const mediaUrl = post ? safeMediaUrl(post.media_url) : '';
        if (mediaUrl) {
            const src = attr(mediaUrl);
            side = String(post.media_type || '').startsWith('video')
                ? `<video class="notif-thumb" src="${src}#t=0.1" muted playsinline preload="metadata" aria-hidden="true" tabindex="-1"></video>`
                : `<img class="notif-thumb" src="${src}" alt="" loading="lazy" decoding="async" onerror="this.style.display='none'">`;
        }
        side += g.type === 'follow' && actor.id
            ? '<button type="button" class="view-btn" data-action="view-profile" data-i18n="View profile">View profile</button>'
            : '<button type="button" class="more-btn" aria-label="Options" data-i18n="Options" data-i18n-attr="aria-label" aria-haspopup="menu" aria-expanded="false">•••</button>';

        const avatar = safeMediaUrl(actor.avatar_url, true) || DEFAULT_AVATAR;
        return `<div class="notif-row ${g.read ? '' : 'unread'}" role="article" tabindex="0" aria-label="${attr(plainText + (time ? '. ' + time : ''))}" data-ids="${attr(g.ids.join(','))}" data-type="${attr(g.type)}" data-post-id="${attr(g.post_id || '')}" data-comment-id="${attr(g.comment_id || '')}" data-actor-id="${attr(actor.id || '')}">
            ${g.read ? '' : '<span class="unread-dot" aria-hidden="true"></span>'}
            <div class="avatar">
                <img src="${attr(avatar)}" alt="" onerror="this.onerror=null;this.src=this.dataset.f" data-f="${attr(DEFAULT_AVATAR)}">
                <span class="type-badge ${notificationTypeClass(g.type)}" aria-hidden="true">${typeIcon(g.type)}</span>
            </div>
            <div class="notif-body">
                <div class="notif-text">${text}</div>
                ${preview}
                <div class="notif-time">${escapeHtml(time)}</div>
            </div>
            ${side}
        </div>`;
    }

    function emptyStateHtml() {
        if (authRequired) {
            return `<div class="empty-state">
                <div class="icon">${ICONS.system}</div>
                <h3 data-i18n="Sign in to view notifications">Sign in to view notifications</h3>
                <p data-i18n="Your notifications are private and secure">Your notifications are private and secure</p>
                <button type="button" class="empty-action" data-empty-action="sign-in" data-i18n="Sign In">Sign In</button>
            </div>`;
        }
        if (loadFailed) {
            return `<div class="empty-state">
                <div class="icon">${ICONS.system}</div>
                <h3 data-i18n="Could not load notifications">Could not load notifications</h3>
                <p data-i18n="Check your connection and try again.">Check your connection and try again.</p>
                <button type="button" class="empty-action" data-empty-action="retry" data-i18n="Try again">Try again</button>
            </div>`;
        }
        if (activeTab === 'system') {
            return `<div class="empty-state">
                <div class="icon">${ICONS.system}</div>
                <h3 data-i18n="No system notifications">No system notifications</h3>
                <p data-i18n="Announcements, security alerts and account updates will show up here.">Announcements, security alerts and account updates will show up here.</p>
            </div>`;
        }
        if (activeFilter !== 'all') {
            return `<div class="empty-state">
                <div class="icon">${ICONS.like}</div>
                <h3 data-i18n="Nothing here yet">Nothing here yet</h3>
                <p data-i18n="New notifications will show up here.">New notifications will show up here.</p>
            </div>`;
        }
        return `<div class="empty-state">
            <div class="icon">${ICONS.like}</div>
            <h3 data-i18n="Nothing yet">Nothing yet</h3>
            <p data-i18n="Likes, comments, follows and mentions will show up here as they happen.">Likes, comments, follows and mentions will show up here as they happen.</p>
        </div>`;
    }

    function renderList() {
        const system = activeTab === 'system';
        const filters = document.getElementById('filters');
        if (filters) filters.hidden = system;
        const rows = rawNotifications.filter(r =>
            system ? SYSTEM_TYPES.has(r.type) : !SYSTEM_TYPES.has(r.type) && FILTERS[activeFilter](r));
        const groups = groupNotifications(rows);
        const root = document.getElementById('listRoot');
        if (!root) return;
        root.setAttribute('aria-busy', 'false');

        if (!groups.length) {
            root.innerHTML = emptyStateHtml();
            const action = root.querySelector('[data-empty-action]');
            if (action) action.addEventListener('click', () => {
                if (action.dataset.emptyAction === 'sign-in') {
                    if (window.AuthUser && window.AuthUser.openModal) window.AuthUser.openModal('signin');
                } else {
                    init();
                }
            });
            updateUnreadSub();
            return;
        }

        let html = '';
        let lastBucket = null;
        groups.forEach(g => {
            const bucket = dateBucket(g.created_at);
            if (bucket !== lastBucket) {
                html += `<div class="date-heading" data-i18n="${attr(bucket)}">${escapeHtml(bucket)}</div>`;
                lastBucket = bucket;
            }
            html += buildRow(g);
        });
        html += `<div class="caught-up"><span data-i18n="You're all caught up">You're all caught up</span> 🎉</div>`;
        root.innerHTML = html;

        root.querySelectorAll('.notif-row').forEach(el => {
            el.addEventListener('click', e => {
                const viewProfile = e.target.closest('[data-action="view-profile"]');
                if (viewProfile) {
                    handleRowClick(el);
                    return;
                }
                const more = e.target.closest('.more-btn');
                if (more) {
                    openMenu(more, window.fuT('Mark as read'), !el.classList.contains('unread'), async () => {
                        await markRead(el.dataset.ids.split(',').filter(Boolean));
                        renderList();
                    });
                    return;
                }
                handleRowClick(el);
            });
            el.addEventListener('keydown', e => {
                if (e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return;
                e.preventDefault();
                handleRowClick(el);
            });
        });
        updateUnreadSub();
    }

    function updateUnreadSub() {
        const unread = rawNotifications.filter(r => !r.read);
        const activity = unread.filter(r => !SYSTEM_TYPES.has(r.type)).length;
        [['bellBadge', unread.length], ['tabBadge', activity]].forEach(([id, count]) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.textContent = count > 99 ? '99+' : String(count);
            el.hidden = !count;
        });
    }

    function openMenu(anchor, label, disabled, action) {
        if (closeActiveMenu) closeActiveMenu(false);
        const menu = document.createElement('div');
        menu.className = 'menu notif-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', label);
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'menuitem');
        button.textContent = label;
        button.disabled = disabled;
        menu.appendChild(button);
        document.body.appendChild(menu);

        let closed = false;
        const onDocumentClick = e => {
            if (!menu.contains(e.target) && e.target !== anchor) close(false);
        };
        const onKeyDown = e => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            close(true);
        };
        const onViewportChange = () => close(false);
        function close(returnFocus) {
            if (closed) return;
            closed = true;
            document.removeEventListener('click', onDocumentClick);
            document.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('resize', onViewportChange);
            window.removeEventListener('scroll', onViewportChange, true);
            anchor.setAttribute('aria-expanded', 'false');
            menu.remove();
            if (closeActiveMenu === close) closeActiveMenu = null;
            if (returnFocus && anchor.isConnected) anchor.focus();
        }
        closeActiveMenu = close;
        button.addEventListener('click', async () => {
            close(false);
            await action();
        });

        const rect = anchor.getBoundingClientRect();
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        menu.style.top = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - height - 8)) + 'px';
        menu.style.right = Math.max(8, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 8)) + 'px';
        anchor.setAttribute('aria-expanded', 'true');
        document.addEventListener('keydown', onKeyDown);
        window.addEventListener('resize', onViewportChange);
        setTimeout(() => {
            if (closed) return;
            document.addEventListener('click', onDocumentClick);
            window.addEventListener('scroll', onViewportChange, true);
        }, 0);
        if (disabled) {
            menu.tabIndex = -1;
            menu.focus();
        } else {
            button.focus();
        }
    }

    window.openHeaderMenu = e =>
        openMenu(e.currentTarget, window.fuT('Mark all read'), !rawNotifications.some(r => !r.read), markAllRead);

    window.setFilter = (el, filter) => {
        if (!Object.prototype.hasOwnProperty.call(FILTERS, filter)) return;
        activeFilter = filter;
        document.querySelectorAll('.chip').forEach(chip => {
            const selected = chip === el;
            chip.classList.toggle('active', selected);
            chip.setAttribute('aria-pressed', selected ? 'true' : 'false');
        });
        renderList();
    };

    // ─── INTERACTIONS ─────────────────────────────────────────
    function openProfile(actorId) {
        if (window.Router && window.Router.openProfile) {
            window.Router.openProfile(actorId);
        } else if (window.ProfileNavigation && window.ProfileNavigation.open) {
            window.ProfileNavigation.open(actorId);
        } else {
            window.location.href = '/profile?uid=' + encodeURIComponent(actorId);
        }
    }

    async function handleRowClick(el) {
        const ids = (el.dataset.ids || '').split(',').filter(Boolean);
        const type = el.dataset.type;
        const postId = el.dataset.postId;
        const commentId = el.dataset.commentId || null;
        const actorId = el.dataset.actorId;

        if (ids.length) {
            // Optimistic local mark + persisted update; the viewer
            // opens immediately without waiting on the network, and
            // the list is not re-rendered (scroll stays exact).
            markRead(ids);
            el.classList.remove('unread');
            const dot = el.querySelector('.unread-dot');
            if (dot) dot.remove();
        }

        if (type === 'follow' && actorId) {
            openProfile(actorId);
            return;
        }
        if (postId) {
            // Standalone Post System in place over Notifications —
            // never route through Home/Search/Profile/tabs.
            if (!window.FreeUpperPostSystem) {
                showToast(window.fuT('Post not available'));
                return;
            }
            const opened = await window.FreeUpperPostSystem.open(postId, {
                commentId,
                comments: !!commentId || ['comment', 'reply', 'mention'].includes(type),
                context: 'notifications',
                returnFocus: el
            });
            if (!opened) showToast(window.fuT('This post is no longer available'));
            return;
        }
        if (actorId) openProfile(actorId);
    }

    async function markRead(ids) {
        const unreadIds = ids.filter(id => {
            const row = rawNotifications.find(r => r.id === id);
            return row && !row.read;
        });
        if (!unreadIds.length) return true;

        unreadIds.forEach(id => {
            const row = rawNotifications.find(r => r.id === id);
            if (row) row.read = true;
        });
        updateUnreadSub();

        try {
            const { error } = await window.sb
                .from('notifications')
                .update({ read: true })
                .in('id', unreadIds);
            if (error) throw error;
            return true;
        } catch (error) {
            console.error('markRead error:', error);
            unreadIds.forEach(id => {
                const row = rawNotifications.find(r => r.id === id);
                if (row) row.read = false;
            });
            updateUnreadSub();
            showToast(window.fuT('Could not mark as read'));
            return false;
        }
    }

    async function markAllRead() {
        const unread = rawNotifications.filter(r => !r.read);
        if (!unread.length) return;

        unread.forEach(r => { r.read = true; });
        renderList();

        try {
            const { error } = await window.sb
                .from('notifications')
                .update({ read: true })
                .eq('read', false);
            if (error) throw error;
            showToast(window.fuT('All caught up'));
        } catch (error) {
            console.error('markAllRead error:', error);
            unread.forEach(r => { r.read = false; });
            renderList();
            showToast(window.fuT('Could not mark all as read'));
        }
    }
    window.markAllRead = markAllRead;

    // ─── TABS ─────────────────────────────────────────────────
    window.switchTab = function (el, tab) {
        if (closeActiveMenu) closeActiveMenu(false);
        activeTab = tab;
        document.querySelectorAll('.tab').forEach(t => {
            const selected = t === el;
            t.classList.toggle('active', selected);
            t.setAttribute('aria-pressed', selected ? 'true' : 'false');
        });
        renderList();
    };

    // ─── REALTIME ─────────────────────────────────────────────
    function setupRealtime() {
        if (!currentUser || realtimeChannel) return;
        const recipient = currentUser.id;
        realtimeChannel = window.sb
            .channel('notifications-' + currentUser.id)
            .on('postgres_changes', {
                event: 'INSERT',
                schema: 'public',
                table: 'notifications',
                filter: `receiver_id=eq.${currentUser.id}`
            }, async (payload) => {
                if (!payload.new || rawNotifications.some(r => r.id === payload.new.id)) return;
                window.FreeUpperSounds?.notification(payload.new, recipient, 'notification-center');
                try {
                    const [hydrated] = await hydrate([payload.new]);
                    if (!hydrated || rawNotifications.some(r => r.id === hydrated.id)) return;
                    rawNotifications.unshift(hydrated);
                    renderList();
                    showToast(window.fuT('New notification'));
                } catch (error) {
                    console.error('realtime notification error:', error);
                }
            })
            .subscribe(status => window.FreeUpperSounds?.channel('notification-center', status));
    }

    // ─── INIT ─────────────────────────────────────────────────
    async function init() {
        if (window.FreeUpperPostSystem) {
            window.FreeUpperPostSystem.init({
                surface: 'notifications',
                notify: showToast,
                navigation: { openProfile }
            });
        }
        renderSkeleton();
        updateUnreadSub();
        if (!window.AuthUser) await new Promise(r => setTimeout(r, 300));
        currentUser = getCurrentUser();

        if (!currentUser || !currentUser.isLoggedIn) {
            authRequired = true;
            loadFailed = false;
            rawNotifications = [];
            renderList();
            showToast(window.fuT('Please sign in to view notifications'));
            if (window.AuthUser && window.AuthUser.openModal) window.AuthUser.openModal('signin');
            return;
        }

        authRequired = false;
        renderSkeleton();
        try {
            const rows = await fetchNotifications();
            if (rows === null) {
                rawNotifications = [];
                renderList();
                return;
            }
            rawNotifications = await hydrate(rows);
            loadFailed = false;
            renderList();
            setupRealtime();
        } catch (error) {
            console.error('notification init error:', error);
            loadFailed = true;
            rawNotifications = [];
            renderList();
            showToast(window.fuT('Could not load notifications'));
        }
    }

    window.addEventListener('beforeunload', () => {
        if (realtimeChannel) window.sb.removeChannel(realtimeChannel);
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
