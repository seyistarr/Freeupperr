(function() {
    'use strict';

    // iOS keyboard fix: size the app to the visible area and pin it
    (function fixIosKeyboard() {
        const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        const vv = window.visualViewport;
        if (!isIos || !vv) return;
        const fit = () => {
            document.documentElement.style.setProperty('--app-h', vv.height + 'px');
            document.body.style.transform = vv.offsetTop ? 'translateY(' + vv.offsetTop + 'px)' : '';
            window.scrollTo(0, 0);
        };
        vv.addEventListener('resize', fit);
        vv.addEventListener('scroll', fit);
        fit();
    })();

    // ============================================================
    // CONFIG
    // ============================================================
    const CLOUDINARY_CLOUD_NAME = 'duzyf1kda';
    const CLOUDINARY_IMAGE_PRESET = 'image_upload';
    const CLOUDINARY_VIDEO_PRESET = 'video_upload';
    const CLOUDINARY_DOC_PRESET = 'market_upload';
    const CLOUDINARY_VIEWONCE_PRESET = CLOUDINARY_IMAGE_PRESET;
    const MAX_FILE_SIZE = 25 * 1024 * 1024;
    const DEFAULT_AVATAR = 'data:image/svg+xml,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="50" fill="#E5E7EB"/><circle cx="50" cy="38" r="16" fill="#9CA3AF"/><ellipse cx="50" cy="75" rx="30" ry="22" fill="#9CA3AF"/></svg>'
    );
    // ═══ CHANGE 1A ═══
    const DEFAULT_GROUP_AVATAR = 'data:image/svg+xml,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#a78bfa"/><stop offset="1" stop-color="#6d28d9"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/><circle cx="38" cy="40" r="11" fill="#fff"/><circle cx="64" cy="44" r="9" fill="#fff" opacity=".8"/><path d="M18 76c0-12 9-20 20-20s20 8 20 20z" fill="#fff"/><path d="M58 76c0-9 5-15 13-15s12 6 12 15z" fill="#fff" opacity=".8"/></svg>');
    const LOCK_SVG = '<svg viewBox="0 0 24 24"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
    const USERS_SVG = '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.5c2.2.7 3.5 2.6 3.5 5.5"/></svg>';
    // ═══ end CHANGE 1A ═══

    // ============================================================
    // GLOBAL STATE
    // ============================================================
    let currentUserId = null;
    let currentUserProfile = null;
    let conversations = [];
    let selectedConversationId = null;
    let selectedPartnerId = null;
    let isBlockedConversation = false;
    let messages = [];
    let friendProfiles = [];
    let mutualFollowers = new Set();
    let blockedByMeIds = new Set();
    let messageSubscription = null;
    let conversationSubscription = null;
    let presenceSubscription = null;
    let typingTimeout = null;
    let replyTargetMessage = null;
    let userSearchDebounce = null;
    let userSearchToken = 0;

    let selectedGroupMembers = new Set();
    let addMembersSelected = new Set();
    let addMembersFriendsPool = [];

    let sb;

    // Encryption is on by default for private 1:1 and group chats: the
    // predicate is the conversation shape, not an opt-in flag. It gates
    // text, media, voice, document and poll sends; notes stay plaintext.
    // (Name kept from phase 1: test pins and isolated harnesses reference it.)
    function isPrivateTextConversation(conversationId) {
        return conversations.some(conversation => conversation.id === conversationId &&
            !conversation.is_note &&
            (conversation.is_group ||
                (conversation.user1_id && conversation.user2_id &&
                    conversation.user1_id !== conversation.user2_id)));
    }

    function privateTextMessageId() {
        if (!window.crypto || typeof window.crypto.randomUUID !== 'function') {
            throw new Error('Secure message identifiers are unavailable on this device');
        }
        return window.crypto.randomUUID();
    }

    function privateTextApi() {
        const ready = () => {
            const api = window.FreeUpperPrivateText;
            return api && typeof api.encrypt === 'function' &&
                typeof api.decrypt === 'function' ? api : null;
        };
        if (ready()) return Promise.resolve(ready());
        // Never hang forever waiting for the bridge: a stale/mixed-version
        // module graph fails to link silently, which used to strand chats
        // on 'Loading…'. Time out, retry via a fresh versioned import, and
        // surface the real module error if that also fails.
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
            const onReady = () => { if (ready()) finish(resolve, ready()); };
            window.addEventListener('freeupper-private-text-ready', onReady);
            setTimeout(async () => {
                if (ready()) return finish(resolve, ready());
                try {
                    await import('/chat-private-text-bridge.js?v=e2ee-default-v12');
                } catch (error) {
                    console.error('Encryption module failed to load:', error);
                    return finish(reject, new Error(
                        'Encryption module failed to load: ' + (error?.message || error)));
                }
                if (ready()) finish(resolve, ready());
                else finish(reject, new Error(
                    'Private messaging security module failed to initialize'));
            }, 8000);
            if (window.FreeUpperPrivateText) onReady();
        });
    }

    // History sync on send: a device that can decrypt wraps old 1:1
    // content keys for current devices missing them (reinstall/new
    // device). Fire-and-forget; conversation open runs the same sync.
    function kickHistorySync(convId) {
        const conv = conversations.find(c => c.id === convId);
        if (!conv || conv.is_group || conv.is_note || !conv.otherUserId) return;
        void (async () => {
            try {
                const security = await privateTextApi();
                if (typeof security.syncHistory !== 'function') return;
                let result = await security.syncHistory({
                    sb, userId: currentUserId, conversationId: convId,
                    peerId: conv.otherUserId
                });
                for (let page = 0; result?.remaining && page < 50; page++) {
                    result = await security.syncHistory({
                        sb, userId: currentUserId, conversationId: convId,
                        peerId: conv.otherUserId
                    });
                }
            } catch (error) { console.warn('History sync failed, retried on next open/send:', error); }
        })();
    }

    // ── Phase 3: encrypted media / voice / document / poll ──────────────────
    // File bytes are encrypted on-device before upload; only ciphertext
    // reaches Cloudinary (raw, generic name, no thumbnail/poster/metadata).
    // The per-file key and all descriptors ride inside the v1/v2 message
    // ciphertext. Decrypted bytes live only as in-memory object URLs.
    const encryptedMediaObjectUrls = new Map(); // assetId -> object URL
    const encryptedMediaHydrating = new Map();  // assetId -> Promise
    const ENC_PLACEHOLDER = 'data:image/svg+xml;utf8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="100%" height="100%" fill="#241b3a"/><text x="50%" y="52%" fill="#a78bfa" font-family="sans-serif" font-size="15" text-anchor="middle">🔒 Encrypted media</text></svg>');

    async function uploadEncryptedFile(file, kind, onProgress, signal) {
        const security = await privateTextApi();
        if (typeof security.encryptFile !== 'function')
            throw new Error('Encrypted media module failed to initialize');
        const assetId = privateTextMessageId();
        const { ciphertext, descriptor } = await security.encryptFile(file, { assetId });
        const generic = new File([ciphertext], assetId + '.bin',
            { type: 'application/octet-stream' });
        const result = await uploadToCloudinary(generic, 'raw', onProgress, signal);
        return {
            ...descriptor, url: result.url, type: kind,
            name: file.name || '', size: file.size || descriptor.size
        };
    }

    function encryptedItemObjectUrl(item) {
        return item?.encrypted ? encryptedMediaObjectUrls.get(item.encrypted.assetId) || null : null;
    }

    async function hydrateEncryptedItem(item) {
        const descriptor = item?.encrypted;
        if (!descriptor) return item?.url || null;
        const cached = encryptedMediaObjectUrls.get(descriptor.assetId);
        if (cached) { item.url = cached; return cached; }
        if (!encryptedMediaHydrating.has(descriptor.assetId)) {
            encryptedMediaHydrating.set(descriptor.assetId, (async () => {
                const security = await privateTextApi();
                const response = await fetch(descriptor.url);
                if (!response.ok) throw new Error('Encrypted media download failed');
                const { assetId, key, noncePrefix, chunkSize, size, mime } = descriptor;
                const plain = await security.decryptFile(await response.blob(),
                    { assetId, key, noncePrefix, chunkSize, size, mime });
                const objectUrl = URL.createObjectURL(plain);
                encryptedMediaObjectUrls.set(descriptor.assetId, objectUrl);
                return objectUrl;
            })().finally(() => encryptedMediaHydrating.delete(descriptor.assetId)));
        }
        const objectUrl = await encryptedMediaHydrating.get(descriptor.assetId);
        item.url = objectUrl;
        if (item.type === 'image') item.thumb = objectUrl;
        return objectUrl;
    }

    // After decryption, point the legacy render fields at placeholders and
    // hydrate visible media lazily; object URLs then drive the existing
    // gallery / lightbox / voice / document renderers unchanged.
    function prepareEncryptedMediaRow(msg) {
        const items = msg?.metadata?.media_items;
        if (!Array.isArray(items) || !items.some(item => item.encrypted)) return msg;
        if (msg.metadata.view_once) return msg; // decrypt only on open
        for (const item of items) {
            const ready = encryptedItemObjectUrl(item);
            item.url = ready || ENC_PLACEHOLDER;
            if (item.type === 'image' || item.type === 'video')
                item.thumb = ready || ENC_PLACEHOLDER;
        }
        msg.media_url = items[0].url;
        msg.media_urls = items.map(item => item.url);
        if (msg.message_type === 'document' && items[0]) {
            msg.metadata = { ...msg.metadata, name: items[0].name,
                size: items[0].size, ext: docExt(items[0].name || '') };
        }
        return msg;
    }

    async function hydrateEncryptedMediaInView() {
        const pending = [];
        for (const msg of messages) {
            const items = msg?.metadata?.media_items;
            if (!Array.isArray(items) || msg.metadata.view_once) continue;
            for (const item of items) {
                if (item.encrypted && !encryptedItemObjectUrl(item) &&
                    (item.type === 'image' || item.type === 'video'))
                    pending.push(hydrateEncryptedItem(item).catch(() => null));
            }
        }
        if (!pending.length) return;
        await Promise.allSettled(pending);
        for (const msg of messages) prepareEncryptedMediaRow(msg);
        if (selectedConversationId) renderMessages();
    }

    async function sendEncryptedContent(convId, content, localRow = {}) {
        const messageId = privateTextMessageId();
        const security = await privateTextApi();
        const encrypted = await security.encryptContent({
            sb, userId: currentUserId, conversationId: convId, messageId, content
        });
        const { peerHasDevice, ...encryptedRow } = encrypted;
        const payload = {
            id: messageId, conversation_id: convId, sender_id: currentUserId,
            text: null, message_type: content.kind, media_url: null,
            media_urls: null, thumbnail_url: null, file_name: null,
            reply_to: null, poll_data: null, link_previews: null,
            voice_duration: null, duration: null, metadata: {},
            ...encryptedRow
        };
        const { data, error } = await sb.from('messages').insert(payload).select().single();
        if (error) throw error;
        const [decoded] = await security.decrypt({
            sb, userId: currentUserId, conversationId: convId, rows: [data]
        });
        decoded.waitingForPeer = peerHasDevice === false;
        if (typeof kickHistorySync === 'function') kickHistorySync(convId);
        Object.assign(decoded, localRow);
        prepareEncryptedMediaRow(decoded);
        return decoded;
    }

    function applyEncryptedPollVotes() {
        const latest = new Map(); // pollId|sender -> {optionIndex, at}
        for (const msg of messages) {
            if (msg.message_type !== 'poll_vote' || !msg._pollVote || msg.decryption_error) continue;
            const key = msg._pollVote.pollId + '|' + msg.sender_id;
            const prev = latest.get(key);
            if (!prev || new Date(msg.created_at) >= new Date(prev.at))
                latest.set(key, { optionIndex: msg._pollVote.optionIndex, at: msg.created_at });
        }
        for (const msg of messages) {
            if (msg.message_type !== 'poll' || !msg.poll_data?._encrypted) continue;
            const counts = msg.poll_data.options.map(() => 0);
            let total = 0;
            for (const [key, vote] of latest) {
                if (!key.startsWith(msg.id + '|')) continue;
                if (Number.isInteger(vote.optionIndex) && counts[vote.optionIndex] !== undefined) {
                    counts[vote.optionIndex]++; total++;
                }
            }
            msg.poll_data = { ...msg.poll_data,
                options: msg.poll_data.options.map((option, i) => ({ ...option, votes: counts[i] })),
                totalVotes: total };
            const mine = latest.get(msg.id + '|' + currentUserId);
            if (mine && Number.isInteger(mine.optionIndex))
                pollVotesByMessage.set(msg.id, mine.optionIndex);
            else pollVotesByMessage.delete(msg.id);
        }
    }

    let cpIsAdmin = false;
    let groupMembersCache = [];
    let groupSenderNameCache = {};
    const SENDER_NAME_COLORS = ['#e17076', '#7bc862', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774', '#a6a6a6'];

    let presenceHeartbeatInterval = null;

    let amSelectedIds = new Set();
    let amFriendsCache = [];
    let amAllUsersProfileCache = {};
    let amAllUsersSearchDebounce = null;
    let amAllUsersSearchToken = 0;
    let currentInviteLink = '';
    let amAddAsAdmin = false;

    let canSendMessages = true;
    let chatSearch = { open: false, term: '', matchIds: [], idx: -1 };
    let composerItems = [];
    let composerIdx = 0;
    let composerViewOnce = false;
    const linkPreviewCache = {};

    let typingChannel = null;
    let typingUsersMap = new Map();
    let typingExpiryTimers = new Map();
    let myTypingActive = false;

    // ═══ FIX 7: live activity (recording / sending media) ═══
    const ACTIVITY_KINDS = ['recording', 'photo', 'video', 'media'];
    const ACTIVITY_STAGES = ['preparing', 'uploading'];
    const ACTIVITY_HEARTBEAT_MS = 3000;
    const ACTIVITY_TTL_MS = 7000;
    const activityMap = new Map();
    const activityProfileCache = new Map();
    const activityEventVersions = new Map();
    let activityAllowedIds = null;
    let activitySession = 0;
    let activityConnected = false;
    let activityChannelConvId = null;
    let myActivity = null;
    const activitySourceId = ([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g, c =>
        (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));
    let activitySequence = 0;
    let activitySendQueue = Promise.resolve();
    let activityRecheckTimer = null;
    const activitySources = new Map();
    const activityRowSequences = new Map();

    function sendActivityEvent(channel, event, payload, convId = activityChannelConvId) {
        if (!channel || !convId || !sb || typeof sb.rpc !== 'function') return Promise.resolve();
        // Identity is assigned by the authenticated RPC, never from payload.userId.
        const args = { p_conversation_id: convId, p_source_id: activitySourceId,
            p_sequence: ++activitySequence, p_event: event,
            p_kind: event === 'activity' ? payload.kind || null : null,
            p_stage: event === 'activity' ? payload.stage || null : null,
            p_plural: event === 'activity' && !!payload.plural,
            p_active: event === 'typing' ? !!payload.isTyping : !!payload.kind };
        const senderId = currentUserId;
        const queuedAt = Date.now();
        // Keep start/stop order even when requests take different amounts of time.
        activitySendQueue = activitySendQueue.catch(() => {}).then(async () => {
            if (currentUserId !== senderId || (args.p_active && Date.now() - queuedAt > ACTIVITY_TTL_MS)) return;
            const { error } = await sb.rpc('publish_chat_activity', args);
            if (error) throw error;
        }).catch(() => { /* cosmetic activity fails closed; messaging is independent */ });
        return activitySendQueue;
    }
    function broadcastActivity(kind, stage, plural, operation = myActivity) {
        if (!operation || !currentUserId || operation.session !== activitySession ||
            operation.channel !== typingChannel || !activityConnected) return;
        sendActivityEvent(operation.channel, 'activity', {
            kind: kind || null, stage: stage || null, plural: !!plural
        }, operation.convId);
    }
    function startActivity(kind, stage, plural, convId = selectedConversationId) {
        const conv = conversations.find(c => c.id === convId);
        if (!ACTIVITY_KINDS.includes(kind) || !typingChannel || !conv || conv.is_note ||
            convId !== selectedConversationId || convId !== activityChannelConvId) return null;
        stopActivity();
        const operation = { kind, stage: stage || null, plural: !!plural,
            channel: typingChannel, session: activitySession, convId, timer: null };
        myActivity = operation;
        broadcastActivity(kind, operation.stage, operation.plural, operation);
        operation.timer = setInterval(() => {
            broadcastActivity(operation.kind, operation.stage, operation.plural, operation);
        }, ACTIVITY_HEARTBEAT_MS);
        return operation;
    }
    function setActivityStage(stage, operation = myActivity) {
        if (!operation || operation !== myActivity || operation.session !== activitySession ||
            !ACTIVITY_STAGES.includes(stage) || operation.stage === stage) return;
        operation.stage = stage;
        broadcastActivity(operation.kind, stage, operation.plural, operation);
    }
    function stopActivity(operation = myActivity) {
        if (!operation) return;
        clearInterval(operation.timer);
        operation.timer = null;
        if (operation !== myActivity) return;
        broadcastActivity(null, null, false, operation);
        myActivity = null;
    }
    function activityPeerAllowed(uid) {
        const conv = currentConv();
        if (!conv || conv.is_note || conv.id !== activityChannelConvId) return false;
        if (conv.is_group) return !!activityAllowedIds && activityAllowedIds.has(uid);
        return uid === conv.otherUserId;
    }
    async function activityProfile(uid) {
        const conv = currentConv();
        if (conv && !conv.is_group && conv.otherUser && conv.otherUserId === uid) return conv.otherUser;
        if (activityProfileCache.has(uid)) return activityProfileCache.get(uid);
        const { data } = await sb.from('profiles').select('id, display_name, username, avatar_url').eq('id', uid).maybeSingle();
        if (data) activityProfileCache.set(uid, data);
        return data || null;
    }
    function refreshActivityUI() {
        renderTypingIndicator();
        const c = currentConv();
        if (c && !c.is_note) renderPartnerStatus(c);
    }
    function dropActivity(uid) {
        const a = activityMap.get(uid);
        if (a) { clearTimeout(a.timer); activityMap.delete(uid); }
        refreshActivityUI();
    }
    function clearActivityFor(uid) {
        activitySources.forEach((state, key) => {
            if (state.user_id === uid) { clearTimeout(state.timer); activitySources.delete(key); }
        });
        // Invalidate pending profile fetches as well as rendered state.
        for (const event of ['typing', 'activity']) {
            const key = event + ':' + uid;
            activityEventVersions.set(key, (activityEventVersions.get(key) || 0) + 1);
        }
        const a = activityMap.get(uid);
        if (a) { clearTimeout(a.timer); activityMap.delete(uid); }
        typingUsersMap.delete(uid);
        clearTimeout(typingExpiryTimers.get(uid)); typingExpiryTimers.delete(uid);
        refreshActivityUI();
    }
    function clearAllActivity() {
        clearInterval(activityRecheckTimer); activityRecheckTimer = null;
        activitySources.forEach(state => clearTimeout(state.timer)); activitySources.clear();
        activityRowSequences.clear();
        activityMap.forEach(a => clearTimeout(a.timer)); activityMap.clear();
        typingExpiryTimers.forEach(t => clearTimeout(t)); typingExpiryTimers.clear();
        typingUsersMap.clear();
        activityEventVersions.forEach((v, k) => activityEventVersions.set(k, v + 1));
        refreshActivityUI();
    }
    async function applyActivityEvent(payload, session) {
        if (session !== activitySession || !activityConnected || !payload || typeof payload.userId !== 'string' || payload.userId === currentUserId) return;
        const uid = payload.userId;
        if (!activityPeerAllowed(uid)) return;
        const key = 'activity:' + uid, version = (activityEventVersions.get(key) || 0) + 1;
        activityEventVersions.set(key, version);
        if (!payload.kind) { dropActivity(uid); return; }
        if (!ACTIVITY_KINDS.includes(payload.kind) || (payload.stage && !ACTIVITY_STAGES.includes(payload.stage))) return;
        const receivedAt = Date.now();
        let profile = activityMap.get(uid)?.profile || await activityProfile(uid);
        if (session !== activitySession || !activityConnected || !activityPeerAllowed(uid) ||
            activityEventVersions.get(key) !== version || !profile) return;
        const remaining = Math.min(ACTIVITY_TTL_MS, payload.ttlMs ?? ACTIVITY_TTL_MS) - (Date.now() - receivedAt);
        if (remaining <= 0) return;
        const prev = activityMap.get(uid);
        if (prev) clearTimeout(prev.timer);
        activityMap.set(uid, {
            profile, kind: payload.kind, stage: payload.stage || null, plural: !!payload.plural,
            timer: setTimeout(() => { if (session === activitySession) dropActivity(uid); }, remaining)
        });
        refreshActivityUI();
    }
    async function onRemoteTyping(payload, session) {
        if (session !== activitySession || !activityConnected || !payload || typeof payload.userId !== 'string' || payload.userId === currentUserId) return;
        const uid = payload.userId;
        if (!activityPeerAllowed(uid)) return;
        const key = 'typing:' + uid, version = (activityEventVersions.get(key) || 0) + 1;
        activityEventVersions.set(key, version);
        if (payload.isTyping === true) {
            const receivedAt = Date.now();
            const profile = typingUsersMap.get(uid) || await activityProfile(uid);
            if (session !== activitySession || !activityConnected || !activityPeerAllowed(uid) || activityEventVersions.get(key) !== version) return;
            const remaining = Math.min(4000, payload.ttlMs ?? 4000) - (Date.now() - receivedAt);
            if (remaining <= 0) return;
            typingUsersMap.set(uid, profile || { id: uid, display_name: 'Member' });
            clearTimeout(typingExpiryTimers.get(uid));
            typingExpiryTimers.set(uid, setTimeout(() => {
                if (session !== activitySession) return;
                typingUsersMap.delete(uid); typingExpiryTimers.delete(uid); refreshActivityUI();
            }, remaining));
        } else {
            typingUsersMap.delete(uid);
            clearTimeout(typingExpiryTimers.get(uid)); typingExpiryTimers.delete(uid);
        }
        refreshActivityUI();
    }
    function renderActivitySources(uid, session) {
        if (session !== activitySession || !activityConnected) return;
        const states = [...activitySources.values()].filter(s => s.user_id === uid && s.active && s.deadline > Date.now());
        const activity = states.filter(s => s.event === 'activity').sort((a,b) => b.timestamp - a.timestamp)[0];
        applyActivityEvent({ userId: uid, kind: activity?.kind || null, stage: activity?.stage || null,
            plural: !!activity?.plural, ttlMs: activity ? activity.deadline - Date.now() : 0 }, session).catch(() => {});
        const typing = states.filter(s => s.event === 'typing').sort((a,b) => b.deadline - a.deadline)[0];
        onRemoteTyping({ userId: uid, isTyping: !!typing, ttlMs: typing ? typing.deadline - Date.now() : 0 }, session).catch(() => {});
    }
    function receiveActivityRow(row, session) {
        if (session !== activitySession || !activityConnected || !row || row.conversation_id !== selectedConversationId ||
            row.user_id === currentUserId || typeof row.user_id !== 'string' || typeof row.source_id !== 'string' ||
            !activityPeerAllowed(row.user_id) || !['typing','activity'].includes(row.event) ||
            !Number.isSafeInteger(row.sequence) || row.sequence < 1) return;
        const key = row.user_id + ':' + row.source_id + ':' + row.event;
        if ((activityRowSequences.get(key) || 0) >= row.sequence) return;
        activityRowSequences.set(key, row.sequence);
        const previous = activitySources.get(key);
        if (previous) clearTimeout(previous.timer);
        const expires = Date.parse(row.expires_at), timestamp = Date.parse(row.updated_at);
        const ttl = Math.min(row.event === 'typing' ? 4000 : ACTIVITY_TTL_MS, expires - Date.now());
        const state = { ...row, active: row.active === true && ttl > 0, timestamp,
            deadline: Date.now() + Math.max(0, ttl), receivedAt: Date.now(), timer: null };
        activitySources.set(key, state);
        if (state.active) state.timer = setTimeout(() => {
            state.active = false; renderActivitySources(row.user_id, session);
        }, ttl);
        renderActivitySources(row.user_id, session);
    }
    async function readActivitySnapshot(convId, session) {
        const started = Date.now();
        const { data, error } = await sb.rpc('get_chat_activity', { p_conversation_id: convId });
        if (session !== activitySession || convId !== selectedConversationId) return false;
        if (error || !Array.isArray(data)) {
            // Authorization failures terminate our subscription; transient errors clear display only.
            clearAllActivity();
            if (error?.code === '42501') {
                const old = typingChannel;
                stopActivity(); myTypingActive = false; activityConnected = false;
                typingChannel = null; activityChannelConvId = null;
                if (old) Promise.resolve(sb.removeChannel(old)).catch(() => {});
            }
            return false;
        }
        const present = new Set(data.map(row => row.user_id + ':' + row.source_id + ':' + row.event));
        activitySources.forEach((state,key) => {
            if (state.receivedAt <= started && !present.has(key)) {
                clearTimeout(state.timer); state.active = false; renderActivitySources(state.user_id,session);
            }
        });
        data.forEach(row => receiveActivityRow(row, session));
        return true;
    }

    function activityEntries() {
        const out = [];
        activityMap.forEach((a, uid) => out.push({ uid, name: getDisplayName(a.profile), avatar: getAvatar(a.profile),
            kind: a.kind, stage: a.stage, plural: a.plural }));
        typingUsersMap.forEach((p, uid) => { if (!activityMap.has(uid))
            out.push({ uid, name: getDisplayName(p), avatar: getAvatar(p), kind: 'typing', stage: null, plural: false }); });
        return out;
    }
    function activityPhrase(e) {
        switch (e.kind) {
            case 'recording': return 'is recording a voice note';
            case 'photo': return (e.stage === 'preparing' ? 'is preparing ' : 'is sending ') + (e.plural ? 'photos' : 'a photo');
            case 'video': return e.plural ? 'is sending videos' : 'is sending a video';
            case 'media': return e.stage === 'preparing' ? 'is preparing media' : 'is sending media';
            default: return 'is typing';
        }
    }
    const ACTIVITY_PLURAL = { recording: 'are recording voice notes', photo: 'are sending photos',
        video: 'are sending videos', media: 'are sending media', typing: 'are typing' };
    function activitySummary(es) {
        if (es.length === 1) return es[0].name + ' ' + activityPhrase(es[0]) + '…';
        const kinds = [...new Set(es.map(e => e.kind))];
        const who = es.length === 2 ? es[0].name + ' and ' + es[1].name
            : es.length === 3 ? es[0].name + ', ' + es[1].name + ' and ' + es[2].name
            : es[0].name + ', ' + es[1].name + ' and ' + (es.length - 2) + ' others';
        if (kinds.length === 1) return who + ' ' + ACTIVITY_PLURAL[kinds[0]] + '…';
        if (es.length === 2) return es[0].name + ' ' + activityPhrase(es[0]) + ', ' + es[1].name + ' ' + activityPhrase(es[1]) + '…';
        return who + ' are active…';
    }
    function headerActivityText(es) {
        const conv = currentConv();
        if (conv && conv.is_group) return activitySummary(es);
        const k = es[0].kind;
        return window.fuT(k === 'recording' ? 'Recording voice note…'
            : k === 'video' ? 'Sending video…' : k === 'media' ? 'Sending media…' : k === 'photo' ? 'Sending photo…' : 'Typing…');
    }
    const ACTIVITY_ICONS = {
        recording: '<span class="act-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>',
        photo: '<span class="act-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg></span>',
        video: '<span class="act-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg></span>',
        typing: '<span class="dots" aria-hidden="true"><span></span><span></span><span></span></span>'
    };
    ACTIVITY_ICONS.media = ACTIVITY_ICONS.photo;
    function ensureActivityBar() {
        let bar = document.getElementById('fuActivityBar');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'fuActivityBar'; bar.className = 'act-bar'; bar.hidden = true;
            bar.setAttribute('role', 'status'); bar.setAttribute('aria-live', 'polite');
            messagesArea.insertAdjacentElement('afterend', bar);
        }
        return bar;
    }



    function renderTypingIndicator() {
        const bar = ensureActivityBar();
        const es = activityEntries();
        if (!es.length) { bar.hidden = true; bar.innerHTML = ''; bar.dataset.key = ''; return; }
        const text = activitySummary(es);
        const kinds = [...new Set(es.map(e => e.kind))];
        const iconKind = kinds.length === 1 ? kinds[0] : 'typing';
        const key = text + '|' + iconKind + '|' + es.map(e => e.uid).join(',');
        if (!bar.hidden && bar.dataset.key === key) return;
        const nearBottom = messagesArea.scrollHeight - messagesArea.scrollTop - messagesArea.clientHeight < 90;
        bar.dataset.key = key;
        bar.innerHTML =
            '<div class="act-avatars">' + es.slice(0, 3).map(e => '<img src="' + escapeChatAttribute(e.avatar) + '" alt="" ' + avatarErrAttr() + '>').join('') + '</div>' +
            '<div class="act-pill">' + ACTIVITY_ICONS[iconKind] + '<span class="act-text">' + escapeHtml(text) + '</span></div>';
        bar.hidden = false;
        if (nearBottom) scrollToBottom();
    }

    const viewOnceStateByMsg = new Map();

    function senderColorFor(userId) {
        let x = 0;
        for (let i = 0; i < userId.length; i++) x = (x * 31 + userId.charCodeAt(i)) >>> 0;
        return SENDER_NAME_COLORS[x % SENDER_NAME_COLORS.length];
    }

    async function canSendInConversation(conv) {
        if (!conv.is_group || conv.is_note) return true;
        if (conv.permissions?.send_messages === 'everyone') return true;
        const { data: member } = await sb
            .from('conversation_members')
            .select('role')
            .eq('conversation_id', conv.id)
            .eq('user_id', currentUserId)
            .single();
        return member && (member.role === 'owner' || member.role === 'admin');
    }

    // ═══ CHANGE B: include avatar in cache ═══
    async function ensureGroupSenderNames(convId, senderIds) {
        const missing = senderIds.filter(id => !groupSenderNameCache[id]);
        if (!missing.length) return;
        const { data } = await sb.from('profiles').select('id, display_name, username, avatar_url, verified_status').in('id', missing);
        (data || []).forEach(p => {
            groupSenderNameCache[p.id] = { name: getDisplayName(p), color: senderColorFor(p.id), badge: getVerifiedBadge(p.verified_status), avatar: getAvatar(p) };
        });
    }
    // ═══ end CHANGE B ═══

    let archivedRowShown = false;
    let ignoredRowShown = false;
    let chatTab = 'all';
    let groupMemberCounts = {};
    // ═══ CHANGE 1a ═══
    let returnToArchivedAfterChat = false;
    let returnToIgnoredAfterChat = false;
    const CL_PULL_THRESHOLD = 170;
    let clPullStartY = null;
    let clPullActive = false;

    function waitForSupabase(cb) {
        if (window.sb) { cb(window.sb); return; }
        let tries = 0;
        const iv = setInterval(() => {
            tries++;
            if (window.sb) { clearInterval(iv);
                cb(window.sb); } else if (tries > 100) { clearInterval(iv);
                console.error('Supabase client failed to load'); }
        }, 50);
    }

    const convList = document.getElementById('conversationList');
    const messagesArea = document.getElementById('messagesArea');
    let messageInput = document.getElementById('messageInput');
    let sendBtn = document.getElementById('sendBtn');
    function refreshComposerElements() {
        // Composer HTML is replaced when blocked states are entered/exited. Never
        // retain references to detached controls after those replacements.
        const input = document.getElementById('messageInput');
        const button = document.getElementById('sendBtn');
        messageInput = input || null;
        sendBtn = button || null;
        return { input: messageInput, button: sendBtn };
    }
    const chatPartnerName = document.getElementById('chatPartnerName');
    const chatPartnerAvatar = document.getElementById('chatPartnerAvatar');
    const chatPartnerStatus = document.getElementById('chatPartnerStatus');
    const convSearch = document.getElementById('convSearch');
    const fileInput = document.getElementById('fileInput');
    const messageInputArea = document.getElementById('messageInputArea');

    function showToast(msg, type, onClick) {
        const w = document.getElementById('tw');
        if (!w) return;
        const el = document.createElement('div');
        el.className = 'toast';
        if (onClick) { el.style.cursor = 'pointer'; el.onclick = onClick; }
        const colorMap = { p: 'tp', g: 'tg', r: 'tr', o: 'to' };
        el.innerHTML = '<div class="td ' + (colorMap[type] || 'tp') + '"></div>' + msg;
        w.appendChild(el);
        setTimeout(function() {
            el.classList.add('out');
            setTimeout(function() { if (el.parentNode) el.parentNode.removeChild(el); }, 260);
        }, 2600);
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    function escapeChatAttribute(value) {
        return escapeHtml(String(value ?? '')).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function formatTime(iso) {
        if (window.FreeUpperTime) {
            return window.FreeUpperTime.formatLocalTime(iso, { hour: '2-digit', minute: '2-digit' });
        }
        const d = new Date(iso);
        return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }

    function formatDate(iso) {
        const d = window.FreeUpperTime.parseTimestamp(iso);
        if (!d) return '';
        const now = new Date();
        const diff = (now - d) / 1000;
        if (diff < 60) return 'Just now';
        if (diff < 3600) return Math.floor(diff / 60) + 'm';
        if (diff < 86400) return Math.floor(diff / 3600) + 'h';
        if (diff < 604800) return Math.floor(diff / 86400) + 'd';
        return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    }

    function formatLastSeen(ts) {
        const parsed = window.FreeUpperTime.parseTimestamp(ts);
        if (!parsed) return 'Last seen recently';
        const diffMin = Math.floor((Date.now() - parsed.getTime()) / 60000);
        if (diffMin < 1) return 'Last seen just now';
        if (diffMin < 60) return `Last seen ${diffMin}m ago`;
        if (diffMin < 1440) return `Last seen ${Math.floor(diffMin / 60)}h ago`;
        return `Last seen ${parsed.toLocaleDateString()}`;
    }

    function getCurrentUser() {
        if (window.AuthUser && window.AuthUser.getCurrentUser) return window.AuthUser.getCurrentUser();
        if (typeof window.getCurrentUser === 'function') return window.getCurrentUser();
        return null;
    }

    function getAvatar(profile) {
        return profile?.avatar_url || profile?.avatar || DEFAULT_AVATAR;
    }

    function getDisplayName(profile) {
        return profile?.display_name || profile?.username || 'User';
    }

    // ═══ CHANGE 1C ═══
    function setChatHeaderName(name, badgeHtml) {
        chatPartnerName.innerHTML =
            '<span class="cpn-text">' + escapeHtml(name || 'User') + '</span>' + (badgeHtml || '');
    }
    // ═══ end CHANGE 1C ═══

    function mediaLabel(type) {
        return type === 'image' ? '📷 Photo' : type === 'video' ? '🎬 Video' :
            type === 'media' ? '🖼️ Media' :
            type === 'voice' ? '🎤 Voice note' : type === 'poll' ? '📊 Poll' :
            type === 'document' ? '📄 Document' : 'Media';
    }

    function getVerifiedBadge(status) { return window.getVerifiedBadgeHTML(status, 'sm'); }

    // ═══════════════════════════════════════════════════════════════════
    // ═══ CHANGE A: chat-space helpers (online + receipts + emoji run) ═══
    // ═══════════════════════════════════════════════════════════════════
    function isUserOnline(p) {
        if (!p || !p.is_online) return false;
        const t = window.FreeUpperTime.parseTimestamp(p.last_seen_at);
        return !t || (Date.now() - t.getTime()) < 75000; // heartbeat is 25s
    }

    function receiptHtml(msg) {
        if (msg.failed) return '';
        if (String(msg.id).startsWith('temp-')) {
            return '<span class="read-receipt pending" title="Sending"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg></span>';
        }
        const seen = (msg.message_reads || []).some(r => r.user_id !== currentUserId);
        return seen
            ? '<span class="read-receipt read" title="Seen by a recipient"><svg viewBox="0 0 24 24"><path d="M2 12.5l4.5 4.5L17 7"/><path d="M11.5 16.5l1 1L23 7"/></svg></span>'
            : '<span class="read-receipt" title="Sent"><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg></span>';
    }

    function isShortEmojiRun(text) {
        const t = (text || '').replace(/\s+/g, '');
        return /^(?:\p{Extended_Pictographic}\uFE0F?(?:\u200D\p{Extended_Pictographic}\uFE0F?)*){2,3}$/u.test(t);
    }

    function wrapReceivedRow(inner, msg) {
        const conv = currentConv();
        if (!conv || conv.is_note) return inner;
        let src, online = false;
        if (conv.is_group) {
            const info = groupSenderNameCache[msg.sender_id];
            src = (info && info.avatar) || DEFAULT_AVATAR;
        } else {
            const o = conv.otherUser || {};
            src = getAvatar(o);
            online = isUserOnline(o);
        }
        return `<div class="msg-row received"><div class="msg-av"><img src="${src}" alt="" ${avatarErrAttr()}><span class="ring-dot${online ? ' on' : ''}"></span></div>${inner}</div>`;
    }
    // ═══ end CHANGE A ═══

    function scrollToBottom() {
        messagesArea.scrollTop = messagesArea.scrollHeight;
    }

    function avatarErrAttr() {
        return `onerror="this.onerror=null;this.src='${DEFAULT_AVATAR}'"`;
    }

    function emptyChatIllustration() {
        return '<img class="empty-illustration-img" src="illustration.png" alt="">';
    }

    let convSwipeBlocked = false;
    window.handleConvTap = function(convId) {
        if (convSwipeBlocked) { convSwipeBlocked = false; return; }
        selectConversation(convId);
    };

    function resolveMsgSenderName(senderId) {
        if (senderId === currentUserId) return 'You';
        const conv = currentConv();
        if (conv && conv.is_group) {
            return (groupSenderNameCache[senderId] && groupSenderNameCache[senderId].name) || 'Member';
        }
        if (conv && !conv.is_group && conv.otherUser) {
            return getDisplayName(conv.otherUser);
        }
        return 'User';
    }

    const MESSAGE_COLLAPSE_LIMIT = 1000;

    function findTruncationPoint(text, limit) {
        if (text.length <= limit) return text.length;
        const paraBreak = text.lastIndexOf('\n\n', limit);
        if (paraBreak > limit * 0.5) return paraBreak;
        const sentenceEnd = Math.max(text.lastIndexOf('. ', limit), text.lastIndexOf('! ', limit), text.lastIndexOf(
            '? ', limit));
        if (sentenceEnd > limit * 0.5) return sentenceEnd + 1;
        const spaceIdx = text.lastIndexOf(' ', limit);
        return spaceIdx > limit * 0.5 ? spaceIdx : limit;
    }

    function renderMessageText(text) {
        if (!text) return '';
        const safe = decorateText(text);
        if (text.length <= MESSAGE_COLLAPSE_LIMIT) return safe;

        const cutPoint = findTruncationPoint(text, MESSAGE_COLLAPSE_LIMIT);
        const shortSafe = decorateText(text.slice(0, cutPoint));
        const uid = 'msgtxt_' + Math.random().toString(36).slice(2, 9);

        return `
            <span class="msg-collapsed" id="${uid}_short">${shortSafe}…</span>
            <span class="msg-expanded hidden" id="${uid}_full">${safe}</span>
            <button class="see-more-btn" id="${uid}_btn" onclick="toggleMessageExpand('${uid}')" data-i18n=&#83;&#101;&#101;&#32;&#109;&#111;&#114;&#101;>See more</button>
        `;
    }

    window.toggleMessageExpand = function(uid) {
        const shortEl = document.getElementById(uid + '_short');
        const fullEl = document.getElementById(uid + '_full');
        const btn = document.getElementById(uid + '_btn');
        const isExpanded = !fullEl.classList.contains('hidden');
        shortEl.classList.toggle('hidden', !isExpanded);
        fullEl.classList.toggle('hidden', isExpanded);
        btn.textContent = isExpanded ? 'See more' : 'See less';
    };

    // ═══ CHANGE C: single receiptHtml path ═══
    function mediaTimeOverlayHtml(msg, isSent) {
        const receipt = isSent ? receiptHtml(msg) : '';
        return `<div class="media-time-overlay">${formatTime(msg.created_at)}${receipt}</div>`;
    }
    // ═══ end CHANGE C ═══

    const SINGLE_EMOJI_ANIMATIONS = {
        '😘': 'anim-kiss', '❤️': 'anim-heartbeat', '😂': 'anim-laugh',
        '😭': 'anim-cry', '😍': 'anim-heart-eyes', '😡': 'anim-angry',
        '👋': 'anim-wave', '🎉': 'anim-party', '👍': 'anim-thumbsup',
        '🙏': 'anim-pray', '🔥': 'anim-fire', '😢': 'anim-cry'
    };

    function isSingleEmojiMessage(text) {
        if (!text) return null;
        const trimmed = text.trim();
        if (trimmed.length > 4) return null;
        const emojiOnly = /^(\p{Extended_Pictographic}\uFE0F?)$/u.test(trimmed);
        if (!emojiOnly) return null;
        return trimmed;
    }

    // ═══ CHANGE C: single receiptHtml path ═══
    function renderSingleEmojiBubble(emoji, msg, isSent) {
        const animClass = SINGLE_EMOJI_ANIMATIONS[emoji] || 'anim-pop';
        const receipt = isSent ? receiptHtml(msg) : '';
        return `
            <div class="emoji-msg-wrap ${isSent ? 'sent' : 'received'}">
                <div class="emoji-msg-face ${animClass}">${emoji}${animClass === 'anim-kiss' ? '<span class="kiss-particle">💋</span>' : ''}</div>
                <div class="emoji-msg-time">${formatTime(msg.created_at)}${receipt}</div>
            </div>
        `;
    }
    // ═══ end CHANGE C ═══

    function renderReactionSlate(reactionList, msgId, mediaIndex) {
        if (!reactionList.length) return '';
        const emojiCounts = {};
        reactionList.forEach(r => { emojiCounts[r.emoji] = (emojiCounts[r.emoji] || 0) + 1; });
        const myReaction = reactionList.find(r => r.user_id === currentUserId);
        const entries = Object.entries(emojiCounts).sort((a, b) => b[1] - a[1]);
        const shown = entries.slice(0, 3);
        const overflowCount = entries.slice(3).reduce((s, [, c]) => s + c, 0);
        const idxAttr = mediaIndex === null || mediaIndex === undefined ? 'null' : mediaIndex;
        const pills = shown.map(([emoji, count]) => {
            const mine = myReaction && myReaction.emoji === emoji;
            return `<span class="msg-reaction-pill ${mine ? 'mine' : ''}">${emoji}${count > 1 ? `<span class="reaction-count">${count}</span>` : ''}</span>`;
        }).join('');
        const plus = overflowCount > 0 ? `<span class="msg-reaction-pill plus">+${overflowCount}</span>` : '';
        return `<div class="reaction-slate" onclick="event.stopPropagation();openReactionDetails('${msgId}', ${idxAttr})">${pills}${plus}</div>`;
    }

    window.openReactionDetails = function(msgId, mediaIndex) {
        const msg = messages.find(m => m.id === msgId);
        if (!msg) return;
        const list = (msg.message_reactions || []).filter(r => (r.media_index ?? null) === (mediaIndex ?? null));
        if (!list.length) return;
        const groups = {};
        list.forEach(r => { (groups[r.emoji] = groups[r.emoji] || []).push(r); });
        let sheet = document.getElementById('fuReactionDetailsSheet');
        if (!sheet) {
            sheet = document.createElement('div');
            sheet.id = 'fuReactionDetailsSheet';
            sheet.className = 'fu-action-sheet-backdrop';
            document.body.appendChild(sheet);
        }
        sheet.innerHTML = `
            <div class="fu-action-sheet-backdrop-inner" onclick="closeReactionDetails()"></div>
            <div class="fu-action-sheet">
                <div class="fu-action-sheet-list">
                    ${Object.entries(groups).map(([emoji, rs]) => `
                        <div style="padding:6px 12px 10px;border-bottom:1px solid var(--brd);">
                            <div style="font-weight:700;margin-bottom:6px;">${emoji} ${rs.length}</div>
                        </div>
                    `).join('')}
                </div>
            </div>
        `;
        requestAnimationFrame(() => sheet.classList.add('open'));
    };
    window.closeReactionDetails = function() {
        const sheet = document.getElementById('fuReactionDetailsSheet');
        if (sheet) sheet.classList.remove('open');
    };

    function renderImageGallery(urls, msgId) {
        const msg = messages.find(m => m.id === msgId);
        const n = urls.length;
        const displayLimit = n >= 5 ? 4 : n;
        const cls = n > 4 ? 'count-more' : 'count-' + n;
        let tiles = '';
        for (let i = 0; i < displayLimit; i++) {
            const isLastOverflow = n >= 5 && i === 3;
            const tileReactions = msg ? (msg.message_reactions || []).filter(r => r.media_index === i) : [];
            const slate = renderReactionSlate(tileReactions, msgId, i);
            tiles += `
                <div class="fu-tile" onclick="openImage('${urls[i]}','${msgId}')" oncontextmenu="event.preventDefault();event.stopPropagation();openMediaReactionSheet('${msgId}', ${i})" style="position:relative;">
                    <img src="${urls[i]}" loading="lazy">
                    ${isLastOverflow ? `<div class="fu-tile-more">+${n - 4}</div>` : ''}
                    ${slate}
                </div>`;
        }
        return `<div class="fu-media-grid-wrap ${cls}">${tiles}</div>`;
    }

    // ═══════════════ MIXED-MEDIA GALLERY (with view-once privacy cover) ═══════════════
    function renderMixedMediaGallery(msg) {
        const items = (msg.metadata && msg.metadata.media_items) || [];
        if (!items.length) return '';
        const isViewOnce = !!(msg.metadata && msg.metadata.view_once);
        const isSender = msg.sender_id === currentUserId;
        const consumed = isViewOnce ? getConsumedIndicesForMsg(msg.id) : new Set();
        const n = items.length;
        const displayLimit = n >= 5 ? 4 : n;
        const cls = n > 4 ? 'count-more' : 'count-' + n;
        const msgReactions = messages.find(m => m.id === msg.id)?.message_reactions || [];

        const tiles = items.slice(0, displayLimit).map((item, i) => {
            const isConsumed = consumed.has(i);
            const thumb = item.type === 'video'
                ? (item.thumb || videoThumbUrl(item.url))
                : item.url;
            const more = n >= 5 && i === 3
                ? `<div class="fu-tile-more">+${n - 4}</div>`
                : '';
            const click = isViewOnce
                ? (isSender
                    ? `onclick="event.stopPropagation();showToast(window.fuT('You sent this view-once media.'),'o')"`
                    : (isConsumed
                        ? `onclick="event.stopPropagation();showToast(window.fuT('This media has already been opened'),'o')"`
                        : `onclick="event.stopPropagation();openViewOnceConfirm('${msg.id}', ${i})"`))
                : `onclick="openMixedMedia('${msg.id}', ${i})"`;
            const cover = isViewOnce
                ? `<div class="fu-vo-cover">
                       <span class="fu-vo-lock">${isConsumed ? '✓' : '◉'}</span>
                       <strong>${isConsumed ? 'OPENED' : (isSender ? 'SENT' : 'VIEW ONCE')}</strong>
                       <small>${isConsumed ? 'No longer available' : (isSender ? 'Recipient can open once' : 'Tap to open')}</small>
                   </div>`
                : '';
            const preview = (!isViewOnce)
                ? `<img src="${thumb}" loading="lazy" alt="${item.type}">`
                : (isConsumed
                    ? `<div class="fu-vo-opened" style="position:absolute;inset:0;background:#171321;"></div>`
                    : `<img src="${isSender ? '' : thumb}" loading="lazy" alt="" style="${isSender ? 'visibility:hidden;' : 'filter:blur(22px) brightness(.35);transform:scale(1.12);'}">`);
            const play = (!isViewOnce && item.type === 'video')
                ? `<div class="vid-play-overlay"><div class="vid-play-btn"><svg viewBox="0 0 24 24"><polygon points="6 3 20 12 6 21 6 3"/></svg></div></div>`
                : '';
            const slate = renderReactionSlate(msgReactions.filter(r => r.media_index === i), msg.id, i);
            return `
                <div class="fu-tile" ${click}
                     oncontextmenu="event.preventDefault();event.stopPropagation();openMediaReactionSheet('${msg.id}', ${i})"
                     style="position:relative;overflow:hidden;">
                    ${preview}
                    ${play}
                    ${more}
                    ${cover}
                    ${slate}
                </div>`;
        }).join('');
        return `<div class="fu-media-grid-wrap ${cls}">${tiles}</div>`;
    }

    // Off by default. Production must never enable before backend/RLS canary approval.
    function privateViewOnceEnabled() {
        return window.FREEUPPER_PRIVATE_VIEWONCE_ENABLED === true;
    }
    async function verifyPrivateViewOnceCapability() {
        if (!privateViewOnceEnabled() || !sb || typeof sb.rpc !== 'function') return false;
        try {
            const { data, error } = await sb.rpc('chat_private_view_once_capabilities');
            return !error && data?.enabled === true && data.protocol_version === 1 &&
                data.encrypted_storage === true && data.atomic_claim === true &&
                data.atomic_reply === true && data.server_expiry === true;
        } catch (e) { return false; }
    }
    function markViewOnceConsumed(id, index = 0) {
        if (!viewOnceStateByMsg.has(id)) viewOnceStateByMsg.set(id, new Set());
        viewOnceStateByMsg.get(id).add(index);
        renderMessages();
    }
    function renderViewOnceChip(msg) {
        const items = msg.metadata?.media_items || [];
        const consumed = getConsumedIndicesForMsg(msg.id);
        const sentByMe = msg.sender_id === currentUserId;
        const privatePending = msg.metadata?.private_asset === true && !privateViewOnceEnabled();
        const chips = items.map((item, index) => {
            const opened = consumed.has(index);
            const kind = item.type === 'video' ? 'Video' : 'Photo';
            const label = msg.uploading ? 'Sending…' : opened && !sentByMe ? 'Opened'
                : kind + (msg.metadata?.view_seconds ? ' · ' + msg.metadata.view_seconds + 's' : '');
            const inert = privatePending || msg.uploading || opened && !sentByMe;
            const action = inert ? ''
                : sentByMe
                    ? `onclick="event.stopPropagation();showToast(window.fuT('You cannot reopen your view-once media'), 'o')"`
                    : `onclick="event.stopPropagation();openViewOnceConfirm('${msg.id}',${index})"`;
            return `<div class="vo-chip ${opened ? 'opened' : ''}" ${action} role="button"
                aria-label="View once ${label} ${index + 1} of ${items.length}">
                <span class="vo-ring">1</span><span class="vo-label">${label}</span>
            </div>`;
        });
        return chips.join('') + (msg.text ? captionHtml(msg.text) : '');
    }

    window.openMixedMedia = async function(messageId, index) {
        const msg = messages.find(m => m.id === messageId);
        const items = (msg && msg.metadata && msg.metadata.media_items) || [];
        if (!msg || !items[index]) return;
        try { await Promise.all(items.map(item => hydrateEncryptedItem(item))); }
        catch (e) { showToast(window.fuT('Unable to decrypt this media'), 'r'); return; }
        prepareEncryptedMediaRow(msg);
        const authorName = msg.sender_id === currentUserId ? 'You' : chatPartnerName.textContent;
        openMediaLightbox(
            items.map(item => ({ url: item.url, type: item.type })),
            index,
            messageId,
            authorName,
            msg.created_at
        );
    };

    function getConsumedIndicesForMsg(msgId) {
        return viewOnceStateByMsg.get(msgId) || new Set();
    }

    async function loadViewOnceConsumptions(convId) {
        const session = activitySession;
        viewOnceStateByMsg.clear();
        if (!currentUserId) return;
        const voMsgIds = messages
            .filter(m => m.metadata && m.metadata.view_once)
            .map(m => m.id);
        if (!voMsgIds.length) return;
        const { data, error } = await sb
            .from('view_once_consumptions')
            .select('message_id, media_index')
            .eq('viewer_id', currentUserId)
            .in('message_id', voMsgIds);
        if (session !== activitySession || convId !== selectedConversationId) return;
        if (error) { console.warn('view-once consumption load failed:', error); return; }
        (data || []).forEach(row => {
            if (!viewOnceStateByMsg.has(row.message_id)) viewOnceStateByMsg.set(row.message_id, new Set());
            viewOnceStateByMsg.get(row.message_id).add(row.media_index);
        });
    }

    window.openViewOnceConfirm = function(messageId, index) {
        let modal = document.getElementById('fuViewOnceConfirm');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'fuViewOnceConfirm';
            modal.className = 'fu-confirm-modal';
            document.body.appendChild(modal);
        }
        modal.innerHTML = `
            <div class="fu-confirm-card">
                <h3>View once?</h3>
                <p>This media can only be opened once. After you view it, you won't be able to see it again.</p>
                <div class="fu-confirm-actions">
                    <button onclick="document.getElementById('fuViewOnceConfirm').classList.remove('open')" data-i18n=&#67;&#97;&#110;&#99;&#101;&#108;>Cancel</button>
                    <button class="fu-confirm-danger" onclick="confirmViewOnce('${messageId}', ${index})">Open</button>
                </div>
            </div>`;
        modal.classList.add('open');
    };

    // Private delivery uses Supabase SDK's Blob response path. Errors are JSON.
    // Legacy view-once messages remain on the old path until a separate migration.
    window.confirmViewOnce = async function(messageId, index) {
        document.getElementById('fuViewOnceConfirm')?.classList.remove('open');
        const msg = messages.find(m => m.id === messageId);
        if (!msg) return;
        const openSession = activitySession;
        const openConversationId = selectedConversationId;
        const item = msg.metadata?.media_items?.[index];
        if (!item) { showToast(window.fuT('Media unavailable'), 'r'); return; }
        if (msg.sender_id === currentUserId) {
            showToast(window.fuT('You cannot reopen your view-once media'), 'o');
            return;
        }
        if (item.encrypted) {
            try {
                const objectUrl = await hydrateEncryptedItem(item);
                if (openSession !== activitySession || openConversationId !== selectedConversationId) return;
                markViewOnceConsumed(messageId, index);
                // Best-effort durable consumption record; enforcement on an
                // E2EE recipient device is inherently client-side.
                try { await sb.from('view_once_consumptions').insert({
                    message_id: messageId, media_index: index, viewer_id: currentUserId }); } catch (e) {}
                const expiresAt = new Date(Date.now() +
                    (msg.metadata.view_seconds ? msg.metadata.view_seconds * 1000 : 300000)).toISOString();
                openMediaLightbox([{ url: objectUrl, type: item.type }], 0, messageId,
                    resolveMsgSenderName(msg.sender_id), msg.created_at,
                    { viewOnce: true, expiresAt, blobUrl: objectUrl });
            } catch (err) {
                showToast(window.fuT('Unable to open this private media'), 'r');
            }
            return;
        }
        if (msg.metadata?.private_asset === true) {
            if (!await verifyPrivateViewOnceCapability()) {
                showToast(window.fuT('Private media is temporarily unavailable'), 'o');
                return;
            }
            if (index !== 0 || openSession !== activitySession || openConversationId !== selectedConversationId) return;
            try {
                const { data, error, response } = await sb.functions.invoke('view-once-open', {
                    body: { message_id: messageId, media_index: 0 }
                });
                if (error) {
                    // Invocation errors carry the HTTP response separately.
                    const status = error.context?.status;
                    if (status === 409) {
                        markViewOnceConsumed(messageId);
                        showToast(window.fuT('This media has already been opened'), 'o');
                        return;
                    }
                    throw error;
                }
                if (!(data instanceof Blob) || !data.size ||
                    !/^(image\/(jpeg|png|webp)|video\/(mp4|quicktime|webm))$/.test(data.type)) {
                    throw new Error('Invalid private-media response');
                }
                if (openSession !== activitySession || openConversationId !== selectedConversationId) return;
                const expiresAt = response?.headers?.get('x-freeupper-view-once-expires-at');
                const expiry = Date.parse(expiresAt || '');
                if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + 30000) {
                    throw new Error('Missing or invalid private-media expiry');
                }
                const localUrl = URL.createObjectURL(data);
                markViewOnceConsumed(messageId);
                try {
                    openMediaLightbox([{ url: localUrl, type: item.type }], 0, messageId,
                        resolveMsgSenderName(msg.sender_id), msg.created_at,
                        { viewOnce: true, expiresAt, blobUrl: localUrl });
                } catch (e) {
                    URL.revokeObjectURL(localUrl);
                    throw e;
                }
                return;
            } catch (err) {
                console.warn('Private view-once open failed:', err);
                showToast(window.fuT('Unable to open this private media'), 'r');
                return;
            }
        }
        // Historical messages only; this path still uses the legacy URL.
        try {
            const { data, error } = await sb.rpc('claim_view_once', {
                p_message_id: messageId, p_media_index: index
            });
            if (error) throw error;
            if (openSession !== activitySession || openConversationId !== selectedConversationId) return;
            if (!data || data.status !== 'opened') {
                markViewOnceConsumed(messageId, index);
                showToast(window.fuT('This media has already been opened'), 'o');
                return;
            }
            markViewOnceConsumed(messageId, index);
            const serverExpiry = Date.parse(data.expires_at || '');
            const expiresAt = Number.isFinite(serverExpiry) && serverExpiry > Date.now()
                ? new Date(serverExpiry).toISOString()
                : new Date(Date.now() + (msg.metadata.view_seconds ? msg.metadata.view_seconds * 1000 : 300000)).toISOString();
            openMediaLightbox([{ url: item.url, type: item.type }], 0, messageId,
                resolveMsgSenderName(msg.sender_id), msg.created_at,
                { viewOnce: true, expiresAt });
        } catch (err) {
            console.warn('Legacy view-once open failed:', err);
            showToast(window.fuT('Unable to open media'), 'r');
        }
    };

    window.openMediaReactionSheet = function(msgId, mediaIndex) {
        const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🤗'];
        let sheet = document.getElementById('fuMediaReactSheet');
        if (!sheet) {
            sheet = document.createElement('div');
            sheet.id = 'fuMediaReactSheet';
            sheet.className = 'fu-action-sheet-backdrop';
            document.body.appendChild(sheet);
        }
        sheet.innerHTML = `
            <div class="fu-action-sheet-backdrop-inner" onclick="closeMediaReactionSheet()"></div>
            <div class="fu-action-sheet">
                <div class="fu-action-sheet-reactions">
                    ${REACTIONS.map(r => `<span class="reaction-emoji" onclick="addReaction('${msgId}', '${r}', ${mediaIndex});closeMediaReactionSheet();">${r}</span>`).join('')}
                </div>
            </div>
        `;
        requestAnimationFrame(() => sheet.classList.add('open'));
    };
    window.closeMediaReactionSheet = function() {
        const sheet = document.getElementById('fuMediaReactSheet');
        if (sheet) sheet.classList.remove('open');
    };

    function videoThumbUrl(url) {
        if (!url) return '';
        return url.replace(/\.(mp4|mov|webm|mkv|avi|m4v)(\?.*)?$/i, '.jpg$2');
    }

    let lbItems = [];
    let lbIndex = 0;
    let lbMsgId = null;
    let lbTouchStartX = 0;
    let lbViewOnce = false;
    let lbViewOnceExpiresAt = null;
    let lbViewOnceTimer = null;

    const lbEl = () => document.getElementById('fuLightbox');
    const lbImgEl = () => document.getElementById('lbImg');
    const lbVideoEl = () => document.getElementById('lbVideo');
    let lbViewOnceBlobUrl = null;
    function isOpenViewOnce() { return lbViewOnce && lbEl()?.classList.contains('open'); }
    function shieldViewOnce() {
        if (isOpenViewOnce()) lbEl().classList.add('vo-shielded');
    }
    function closeShieldedViewOnce() {
        if (isOpenViewOnce() && lbEl().classList.contains('vo-shielded')) window.closeLightbox();
    }
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) shieldViewOnce();
        else closeShieldedViewOnce();
    });
    window.addEventListener('blur', shieldViewOnce);
    window.addEventListener('focus', closeShieldedViewOnce);
    window.addEventListener('pagehide', () => {
        if (isOpenViewOnce()) window.closeLightbox();
    });
    document.addEventListener('contextmenu', e => {
        if (isOpenViewOnce()) e.preventDefault();
    }, true);
    document.addEventListener('dragstart', e => {
        if (isOpenViewOnce()) e.preventDefault();
    }, true);

    window.lbCurrentUrl = function() { return (lbItems[lbIndex] || {}).url || ''; };
    window.lbCurrentMsgId = function() { return lbMsgId; };

    window.openMediaLightbox = function(items, startIndex, msgId, authorName, createdAt, opts) {
        lbItems = items;
        lbIndex = startIndex || 0;
        lbMsgId = msgId || null;
        lbViewOnce = !!(opts && opts.viewOnce);
        lbViewOnceBlobUrl = lbViewOnce && opts?.blobUrl || null;
        lbEl().classList.toggle('vo-mode', lbViewOnce);
        lbEl().classList.remove('vo-shielded');
        lbViewOnceExpiresAt = (opts && opts.expiresAt)
            ? new Date(opts.expiresAt)
            : (lbViewOnce ? new Date(Date.now() + 30 * 1000) : null);

        document.getElementById('lbUserName').textContent = authorName || '';
        document.getElementById('lbTimestamp').textContent = window.FreeUpperTime.formatLocalTime(createdAt);

        const msg = messages.find(m => m.id === msgId);
        const isMine = msg && msg.sender_id === currentUserId;
        document.getElementById('lbDeleteBtn').style.display = (isMine && !lbViewOnce) ? 'flex' : 'none';

        // ═══ CHANGE K.1: gate the dock buttons for view-once ═══
        const hideAct = lbViewOnce;
        byId('lbDownloadBtn').style.display = hideAct ? 'none' : 'flex';
        byId('lbSaveBtn').style.display = hideAct ? 'none' : 'flex';
        byId('lbShareBtn').style.display = (hideAct || !msgId) ? 'none' : 'flex';
        // ═══ end CHANGE K.1 ═══

        renderLbThumbs();
        updateLbView();

        lbEl().classList.remove('hide-controls');
        document.getElementById('lbReplyDrawer').classList.remove('active');
        document.getElementById('lbEmojiBar').classList.remove('active');
        lbEl().classList.add('open');
        lockBody();

        if (lbViewOnce) {
            startViewOnceTimer();
        } else {
            const ov = document.getElementById('lbVoOverlay');
            if (ov) ov.style.display = 'none';
        }
    };

    window.closeLightbox = function() {
        lbVideoEl().pause();
        lbEl().classList.remove('open');
        if (lbViewOnceTimer) { clearInterval(lbViewOnceTimer); lbViewOnceTimer = null; }
        const wasViewOnce = lbViewOnce;
        lbViewOnce = false;
        lbEl().classList.remove('vo-mode', 'vo-shielded');
        if (wasViewOnce) {
            lbImgEl().removeAttribute('src');
            lbVideoEl().removeAttribute('src');
            try { lbVideoEl().load(); } catch (_) {}
            lbItems = [];
        }
        if (lbViewOnceBlobUrl) {
            URL.revokeObjectURL(lbViewOnceBlobUrl);
            lbViewOnceBlobUrl = null;
        }
        const ov = document.getElementById('lbVoOverlay');
        if (ov) ov.style.display = 'none';
        unlockBody();
    };

    function startViewOnceTimer() {
        const ov = document.getElementById('lbVoOverlay');
        if (ov) ov.style.display = 'none';
        if (lbViewOnceTimer) clearInterval(lbViewOnceTimer);
        lbViewOnceTimer = setInterval(() => {
            if (!lbViewOnce) return;
            if (Date.now() >= lbViewOnceExpiresAt.getTime()) {
                clearInterval(lbViewOnceTimer);
                lbViewOnceTimer = null;
                lbImgEl().style.display = 'none';
                lbVideoEl().pause();
                lbVideoEl().style.display = 'none';
                if (ov) {
                    ov.innerHTML = `
                        <div class="vo-lock"><svg viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></div>
                        <h3>View once ended</h3>
                        <p>This media is no longer available.</p>`;
                    ov.style.display = 'flex';
                }
            }
        }, 1000);
    }

    function renderLbThumbs() {
        const wrap = document.getElementById('lbThumbs');
        if (lbItems.length <= 1 || lbViewOnce) { wrap.innerHTML = ''; return; }
        wrap.innerHTML = lbItems.map((it, idx) => `
            <div class="fu-lb-thumb ${idx === lbIndex ? 'active' : ''}" onclick="lbGoTo(${idx})">
                ${it.type === 'image' ? `<img src="${it.url}">` : `<video src="${it.url}" preload="metadata" muted></video>`}
            </div>
        `).join('');
    }

    window.lbGoTo = function(idx) {
        lbIndex = idx;
        updateLbView();
    };

    function updateLbView() {
        const item = lbItems[lbIndex];
        if (!item) return;
        const img = lbImgEl(),
            vid = lbVideoEl();
        document.getElementById('lbEmojiToggle').innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>';

        if (item.type === 'image') {
            vid.pause();
            vid.style.display = 'none';
            document.getElementById('lbScrubber').classList.remove('active');
            document.getElementById('lbPlayPause').style.display = 'none';
            img.src = item.url;
            img.style.display = 'block';
        } else {
            img.style.display = 'none';
            vid.src = item.url;
            vid.style.display = 'block';
            document.getElementById('lbScrubber').classList.add('active');
            document.getElementById('lbPlayPause').style.display = 'flex';
            vid.play();
            document.getElementById('lbPlayIcon').outerHTML = '<svg viewBox="0 0 24 24" id="lbPlayIcon"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
        }
        document.querySelectorAll('.fu-lb-thumb').forEach((t, i) => {
            t.classList.toggle('active', i === lbIndex);
            if (i === lbIndex) t.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        });
        document.querySelector('.fu-lb-nav-prev').style.visibility = lbIndex > 0 ? 'visible' : 'hidden';
        document.querySelector('.fu-lb-nav-next').style.visibility = lbIndex < lbItems.length - 1 ? 'visible' :
            'hidden';
        // ═══ CHANGE K.2: refresh save state per slide ═══
        refreshLbSaveState();
        // ═══ end CHANGE K.2 ═══
    }

    window.lbNav = function(dir) {
        const next = lbIndex + dir;
        if (next < 0 || next >= lbItems.length) return;
        lbIndex = next;
        updateLbView();
    };

    lbVideoEl && document.addEventListener('DOMContentLoaded', () => {
        const vid = lbVideoEl();
        if (!vid) return;
        vid.addEventListener('timeupdate', () => {
            if (!vid.duration) return;
            document.getElementById('lbProgress').value = (vid.currentTime / vid.duration) * 100;
            document.getElementById('lbCurTime').textContent = formatVoiceTime(vid.currentTime);
            document.getElementById('lbDur').textContent = '-' + formatVoiceTime(vid.duration - vid.currentTime);
        });
        document.getElementById('lbProgress').addEventListener('input', (e) => {
            if (vid.duration) vid.currentTime = (e.target.value / 100) * vid.duration;
        });
    });

    window.lbTogglePlay = function() {
        const vid = lbVideoEl();
        if (vid.paused) {
            vid.play();
            document.getElementById('lbPlayIcon').outerHTML = '<svg viewBox="0 0 24 24" id="lbPlayIcon"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
        } else {
            vid.pause();
            document.getElementById('lbPlayIcon').outerHTML = '<svg viewBox="0 0 24 24" id="lbPlayIcon"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
        }
    };

    document.addEventListener('DOMContentLoaded', () => {
        const stage = document.getElementById('lbStage');
        if (!stage) return;
        stage.addEventListener('touchstart', e => { lbTouchStartX = e.changedTouches[0].screenX; }, { passive: true });
        stage.addEventListener('touchend', e => {
            const dx = e.changedTouches[0].screenX - lbTouchStartX;
            if (dx < -50 && lbIndex < lbItems.length - 1) { lbIndex++;
                updateLbView(); } else if (dx > 50 && lbIndex > 0) { lbIndex--;
                updateLbView(); }
        }, { passive: true });
        stage.addEventListener('click', e => {
            if (e.target.closest('#lbFloating') || e.target.closest('#lbReplyDrawer') || e.target.closest('#lbVoOverlay')) return;
            document.getElementById('lbEmojiBar').classList.remove('active');
            document.getElementById('lbReplyDrawer').classList.remove('active');
            lbEl().classList.toggle('hide-controls');
        });
    });

    window.lbReact = function(emoji) {
        if (lbMsgId) addReaction(lbMsgId, emoji);
        document.getElementById('lbEmojiToggle').innerHTML = `<span style="font-size:20px;line-height:1;">${emoji}</span>`;
        document.getElementById('lbEmojiBar').classList.remove('active');
    };

    document.addEventListener('click', function(e) {
        if (e.target && e.target.id === 'lbEmojiToggle' || e.target.closest && e.target.closest('#lbEmojiToggle')) {
            e.stopPropagation();
            document.getElementById('lbEmojiBar').classList.toggle('active');
        }
    });

    window.openLbReplyDrawer = function() {
        if (lbViewOnce) { showToast('You can\'t reply to view-once media', 'o'); return; }
        const item = lbItems[lbIndex];
        document.getElementById('lbReplyThumb').src = item.type === 'image' ? item.url : videoThumbUrl(item.url);
        document.getElementById('lbReplyType').textContent = item.type === 'video' ? '🎬 Video' : '📷 Photo';
        document.getElementById('lbReplyAuthor').textContent = document.getElementById('lbUserName').textContent;
        document.getElementById('lbReplyDrawer').classList.add('active');
        document.getElementById('lbReplyInput').focus();
    };

    window.sendLbReply = function() {
        const convId = selectedConversationId;
        const input = document.getElementById('lbReplyInput');
        const text = input.value.trim();
        if (!text || !lbMsgId) return;
        sendMessageToConv(text, 'text', null, lbMsgId).then(() => {
            sb.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', convId);
            loadConversations();
        });
        input.value = '';
        document.getElementById('lbReplyDrawer').classList.remove('active');
        closeLightbox();
    };

    // ═══ CHANGE K.3 (rev 2): Save colour matches bubble, undo toggle ═══
    function lbSaveColor() {
        const id = getMyBubbleColor(currentConv());
        if (id === 'brand') return '#a78bfa';                       // default: light deep purple
        const c = FU_BUBBLE_COLORS.find(x => x.id === id);
        return c ? 'color-mix(in srgb, ' + c.preview + ' 70%, #fff)' : '#a78bfa'; // bubble colour, lightened so it shows on black
    }
    function refreshLbSaveState() {
        const b = byId('lbSaveBtn');
        if (!b) return;
        const it = lbItems[lbIndex];
        const saved = !!(it && isSaved('media', it.url));
        b.style.setProperty('--sv-c', lbSaveColor());
        b.classList.toggle('saved', saved);
        b.querySelector('span').textContent = saved ? 'Saved' : 'Save';
    }
    window.lbSaveCurrent = function() {
        const it = lbItems[lbIndex];
        if (!it || !selectedConversationId) return;
        if (isSaved('media', it.url)) {
            removeSaved(savedKey('media', it.url));
            showToast('Removed from saved', 'o');
        } else if (saveItem({ kind: 'media', url: it.url, mediaType: it.type, msgId: lbMsgId, at: new Date().toISOString() })) {
            showToast('Saved', 'g');
        }
        refreshLbSaveState();
        const scr = document.getElementById('fuMediaScreen');
        if (mediaMode === 'saved' && scr && scr.classList.contains('open')) window.switchMediaTab(mediaTab);
    };
    // ═══ end CHANGE K.3 ═══

    window.openImage = async function(url, msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (msg?.metadata?.media_items?.some(item => item.encrypted)) {
            try { await Promise.all(msg.metadata.media_items.map(item => hydrateEncryptedItem(item))); }
            catch (e) { showToast(window.fuT('Unable to decrypt this media'), 'r'); return; }
            prepareEncryptedMediaRow(msg);
            url = msg.media_url;
        }
        const urls = (msg && msg.media_urls && msg.media_urls.length) ? msg.media_urls : [url];
        const items = urls.map(u => ({ url: u, type: 'image' }));
        const startIndex = Math.max(0, urls.indexOf(url));
        const authorName = msg && msg.sender_id === currentUserId ? 'You' : chatPartnerName.textContent;
        openMediaLightbox(items, startIndex, msgId, authorName, msg && msg.created_at);
    };

    window.openVideo = async function(url, msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (msg?.metadata?.media_items?.some(item => item.encrypted)) {
            try { await Promise.all(msg.metadata.media_items.map(item => hydrateEncryptedItem(item))); }
            catch (e) { showToast(window.fuT('Unable to decrypt this media'), 'r'); return; }
            prepareEncryptedMediaRow(msg);
            url = msg.media_url;
        }
        const authorName = msg && msg.sender_id === currentUserId ? 'You' : chatPartnerName.textContent;
        openMediaLightbox([{ url, type: 'video' }], 0, msgId, authorName, msg && msg.created_at);
    };

    async function loadMyBlockList() {
        if (!window.SettingsAPI || typeof window.SettingsAPI.listBlockedUsers !== 'function') return;
        try {
            const list = await window.SettingsAPI.listBlockedUsers();
            blockedByMeIds = new Set((list || []).map(function(b) { return b.id; }));
        } catch (e) { console.warn('loadMyBlockList error:', e); }
    }

    async function didUserBlockMe(targetId) {
        try {
            const res = await sb.from('user_blocks').select('blocked_id')
                .eq('blocker_id', targetId).eq('blocked_id', currentUserId).maybeSingle();
            if (res.error) return false;
            return !!res.data;
        } catch (e) { return false; }
    }

    async function getBlockStatus(partnerId) {
        const iBlockedThem = blockedByMeIds.has(partnerId);
        const theyBlockedMe = iBlockedThem ? false : await didUserBlockMe(partnerId);
        return { iBlockedThem: iBlockedThem, theyBlockedMe: theyBlockedMe, blocked: iBlockedThem || theyBlockedMe };
    }

    async function loadMutualFollowers() {
        if (!currentUserId) return;
        try {
            const { data: following, error: fErr } = await sb
                .from('follows').select('following_id').eq('follower_id', currentUserId);
            if (fErr) throw fErr;
            const followingIds = following.map(f => f.following_id);

            const { data: followers, error: flErr } = await sb
                .from('follows').select('follower_id').eq('following_id', currentUserId);
            if (flErr) throw flErr;
            const followerIds = followers.map(f => f.follower_id);

            const mutual = followingIds.filter(id => followerIds.includes(id));
            mutualFollowers = new Set(mutual);

            if (mutual.length) {
                const { data: profiles, error: pErr } = await sb
                    .from('profiles')
                    .select('id, display_name, username, avatar_url, verified_status, is_online, last_seen_at')
                    .in('id', mutual);
                if (!pErr && profiles) friendProfiles = profiles;
            } else {
                friendProfiles = [];
            }
        } catch (err) {
            console.error('loadMutualFollowers error:', err);
        }
    }

    async function loadConversations() {
        if (!currentUserId) return;
        try {
            let groupIdList = [];
            try {
                const { data: myGroupIds, error: gErr } = await sb
                    .from('conversation_members')
                    .select('conversation_id')
                    .eq('user_id', currentUserId);
                if (gErr) throw gErr;
                groupIdList = (myGroupIds || []).map(g => g.conversation_id);
            } catch (groupErr) {
                console.error('conversation_members lookup failed:', groupErr);
                groupIdList = [];
            }

            let query = sb
                .from('conversations')
                .select(`
                    *,
                    messages:messages!messages_conversation_id_fkey(
                        id, text, sender_id, created_at, message_type, encryption_version,
                        media_url, reply_to, metadata, expires_at, deleted_at, deleted_for, is_system,
                        message_reads ( user_id )
                    )
                `)
                .order('updated_at', { ascending: false });

            if (groupIdList.length) {
                query = query.or(
                    `user1_id.eq.${currentUserId},user2_id.eq.${currentUserId},id.in.(${groupIdList.join(',')})`);
            } else {
                query = query.or(`user1_id.eq.${currentUserId},user2_id.eq.${currentUserId}`);
            }
            const { data, error } = await query;
            if (error) throw error;

            const userIds = [];
            data.forEach(conv => {
                if (!conv.is_group) {
                    const otherId = conv.user1_id === currentUserId ? conv.user2_id : conv.user1_id;
                    if (otherId && !userIds.includes(otherId)) userIds.push(otherId);
                }
            });

            let profileMap = {};
            if (userIds.length) {
                const { data: profiles, error: pErr } = await sb
                    .from('profiles')
                    .select('id, display_name, username, avatar_url, verified_status, is_online, last_seen_at')
                    .in('id', userIds);
                if (pErr) {
                    console.error('Profile fetch error:', pErr);
                    showToast('Could not load profiles: ' + (pErr.message || pErr.code || ''), 'r');
                }
                (profiles || []).forEach(p => profileMap[p.id] = p);

                const missingIds = userIds.filter(id => !profileMap[id]);
                if (missingIds.length) {
                    const results = await Promise.all(missingIds.map(id =>
                        sb.from('profiles')
                        .select('id, display_name, username, avatar_url, verified_status, is_online, last_seen_at')
                        .eq('id', id)
                        .maybeSingle()
                    ));
                    results.forEach(r => { if (r.data) profileMap[r.data.id] = r.data; });
                }
            }

            conversations = data.map(conv => {
                const msgs = conv.messages || [];
                const now = Date.now();
                const eligibleMsgs = msgs.filter(m =>
                    m.deleted_at == null &&
                    !(m.deleted_for || []).includes(currentUserId) &&
                    (m.expires_at == null || (Number.isFinite(Date.parse(m.expires_at)) &&
                        Date.parse(m.expires_at) > now))
                );
                const lastMsg = eligibleMsgs.length ? eligibleMsgs.reduce((a, b) =>
                    new Date(a.created_at) > new Date(b.created_at) ? a : b) : null;
                const base = { ...conv, lastMessage: lastMsg, lastMessageTime: lastMsg ? lastMsg.created_at :
                        conv.updated_at, hasInitiatorMessage: !!conv.initiated_by && msgs.some(m => m.sender_id === conv.initiated_by) };

                base.unreadCount = eligibleMsgs.filter(m =>
                    m.sender_id !== currentUserId &&
                    !m.is_system &&
                    !(m.message_reads || []).some(r => r.user_id === currentUserId)
                ).length;

                if (!conv.is_group) {
                    const otherId = conv.user1_id === currentUserId ? conv.user2_id : conv.user1_id;
                    base.otherUserId = otherId;
                    base.otherUser = profileMap[otherId] || null;
                }
                return base;
            });

            conversations = conversations.filter(c =>
                !(c.hidden_by || []).includes(currentUserId)
            );
            await loadGroupMemberCounts();
            renderConversations(convSearch.value);
        } catch (err) {
            console.error('loadConversations error:', err);
            const detail = (err && (err.message || err.hint || err.code)) || JSON.stringify(err);
            showToast('Failed: ' + detail, 'r');
        }
    }


    // Review-branch tab navigation: existing chat data and interaction handlers remain intact.
    const TAB_META = {
        all: { title: 'Messages', sub: 'Your conversations, all in one place.', search: true, placeholder: 'Search conversations or friends...' },
        unread: { title: 'Unread Messages', sub: 'Conversations with new messages.', search: false, placeholder: '' },
        groups: { title: 'Groups', sub: 'All your group conversations.', search: true, placeholder: 'Search groups...' },
        requests: { title: 'Message Requests', sub: 'People who want to chat with you.', search: false, placeholder: '' }
    };
    function isIncomingRequest(c) {
        // A request becomes visible to the recipient only after the initiator's first message.
        return !c.is_group && !c.is_note && c.request_status === 'pending' &&
            c.initiated_by && c.initiated_by !== currentUserId && c.hasInitiatorMessage;
    }
    function isIgnoredRequest(c) {
        // Ignored requests stay out of both participants' normal chat lists.
        return !c.is_group && !c.is_note && c.request_status === 'ignored';
    }
    function isUnstartedIncomingRequest(c) {
        return !c.is_group && !c.is_note && c.request_status === 'pending' &&
            c.initiated_by && c.initiated_by !== currentUserId && !c.hasInitiatorMessage;
    }
    function isOutgoingPendingRequest(c) {
        return !c.is_group && !c.is_note && c.request_status === 'pending' &&
            c.initiated_by === currentUserId && c.hasInitiatorMessage;
    }
    async function loadGroupMemberCounts() {
        const ids = conversations.filter(c => c.is_group && !c.is_note).map(c => c.id);
        if (!ids.length) { groupMemberCounts = {}; return; }
        // RPC is introduced in a later, separately approved DB migration.
        try {
            const { data, error } = await sb.rpc('get_group_member_counts', { p_ids: ids });
            if (error) throw error;
            groupMemberCounts = Object.fromEntries((data || []).map(row => [row.conversation_id, Number(row.member_count) || 0]));
        } catch (_) { groupMemberCounts = {}; }
    }
    window.setChatTab = function(tab) {
        if (!TAB_META[tab]) return;
        chatTab = tab;
        document.querySelectorAll('#clTabs .cl-tab').forEach(button => {
            const active = button.dataset.tab === tab;
            button.classList.toggle('active', active);
            button.setAttribute('aria-selected', String(active));
            button.tabIndex = active ? 0 : -1;
            if (active) { revealTab(button); convList.setAttribute('aria-labelledby', button.id); }
        });
        document.getElementById('sbTitle').textContent = TAB_META[tab].title;
        document.getElementById('sbSub').textContent = TAB_META[tab].sub;
        const pullLabel = document.querySelector('#archivePullIndicator span');
        if (pullLabel) pullLabel.textContent = tab === 'requests' ? 'Release for Ignored Chats' : 'Release for Archived';
        // ═══ CHANGE 1G ═══
        document.getElementById('hdrBack').classList.toggle('hidden', tab === 'all');
        document.getElementById('hdrSearch').classList.toggle('hidden', tab !== 'all');
        document.getElementById('newBtn').classList.toggle('hidden', tab !== 'all');
        // ═══ end CHANGE 1G ═══
        document.getElementById('sbSearchBox').style.display = TAB_META[tab].search ? '' : 'none';
        convSearch.placeholder = TAB_META[tab].placeholder;
        convSearch.value = '';
        convList.scrollTop = 0;
        renderConversations('');
    };
    function updateChatTabCounts() {
        const available = conversations.filter(c => !(c.archived_by || []).includes(currentUserId) && !isIgnoredRequest(c) && !isUnstartedIncomingRequest(c));
        const requestCount = available.filter(isIncomingRequest).length;
        const unreadCount = available.filter(c => !isIncomingRequest(c) && c.unreadCount > 0).length;
        [['tabUnreadCount', unreadCount], ['tabRequestCount', requestCount]].forEach(([id,count]) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.textContent = count > 99 ? '99+' : String(count);
            el.classList.toggle('hidden', count === 0);
        });
        chatTabsSync();
    }
    // Do not allow client-side request transition until authorized database
    // RPCs are deployed; direct UPDATE would inherit overly broad legacy RLS.
    async function respondToChatRequest(convId, action) {
        const conv = conversations.find(c => c.id === convId);
        if (!conv || (!isIncomingRequest(conv) && !(isIgnoredRequest(conv) && action === 'accepted'))) return;
        try {
            const { data, error } = await sb.rpc('chat_respond_to_request', {
                p_conversation_id: convId,
                p_action: action
            });
            if (error) throw error;
            if (data !== action) throw new Error('Request transition was not confirmed');
            conv.request_status = action;
            await loadConversations();
            if (action === 'accepted') {
                returnToIgnoredAfterChat = false;
                window.setChatTab('all');
                await window.selectConversation(convId);
            } else {
                if (selectedConversationId === convId) window.closeChatView();
                window.setChatTab('requests');
                showToast(window.fuT('Request ignored'), 'g');
            }
        } catch (error) {
            console.warn('Message request operation unavailable:', error);
            showToast(window.fuT('Message requests are unavailable right now'), 'o');
        }
    }
    window.acceptRequest = convId => respondToChatRequest(convId, 'accepted');
    window.ignoreRequest = convId => respondToChatRequest(convId, 'ignored');

    function renderPendingRequestBanner(conv) {
        const banner = document.getElementById('pendingRequestBanner');
        if (!banner) return;
        const incoming = isIncomingRequest(conv);
        const outgoing = isOutgoingPendingRequest(conv);
        const ignored = isIgnoredRequest(conv);
        const pending = incoming || outgoing;
        banner.classList.toggle('hidden', !pending && !ignored);
        if (ignored) {
            banner.innerHTML = `<div class="pending-request-copy"><strong>Ignored chat</strong><span>Accept this chat to restore the conversation and start messaging.</span></div><div class="pending-request-actions"><button type="button" class="req-btn accept" onclick="acceptRequest('${conv.id}')">Accept</button></div>`;
            return;
        }
        if (!pending) { banner.innerHTML = ''; return; }
        banner.innerHTML = incoming
            ? `<div class="pending-request-copy"><strong>Message request</strong><span>You can read this message before deciding whether to accept.</span></div><div class="pending-request-actions"><button type="button" class="req-btn ignore" onclick="ignoreRequest('${conv.id}')">Ignore</button><button type="button" class="req-btn accept" onclick="acceptRequest('${conv.id}')">Accept</button></div>`
            : '<div class="pending-request-copy"><strong>Request sent</strong><span>You can read your message here. You can send another message after it is accepted.</span></div>';
    }
    let chat3dFrame = null;
    function updateChat3D() {
        chat3dFrame = null;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const half = convList.clientHeight / 2;
        if (!half) return;
        const containerRect = convList.getBoundingClientRect();
        convList.querySelectorAll('.conv-swipe-wrap').forEach(el => {
            const rect = el.getBoundingClientRect();
            // Geometry must not include this element's previous 3D transform.
            const y = el.offsetTop - convList.offsetTop - convList.scrollTop + el.offsetHeight / 2;
            const t = Math.max(-1, Math.min(1, (y - half) / Math.max(half, 1)));
            const a = Math.abs(t);
            el.style.setProperty('--rx', (-t * 10).toFixed(2) + 'deg');
            el.style.setProperty('--tz', (-a * 24).toFixed(1) + 'px');
            el.style.setProperty('--sc', (1 - a * 0.025).toFixed(3));
            el.style.setProperty('--op', String(1 - a * 0.12));
        });
    }
    function scheduleChat3D() {
        if (chat3dFrame == null) chat3dFrame = requestAnimationFrame(updateChat3D);
    }
    convList.addEventListener('scroll', scheduleChat3D, { passive: true });
    window.addEventListener('resize', scheduleChat3D);
    let chatTabsSync = function() {};
    function revealTab(btn) {
        const box = document.getElementById('clTabs');
        if (!box || !btn) return;
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        box.scrollTo({ left: Math.max(0, btn.offsetLeft - (box.clientWidth - btn.offsetWidth) / 2), behavior: reduce ? 'auto' : 'smooth' });
    }
    (function initChatTabs() {
        const box = document.getElementById('clTabs'), wrap = document.getElementById('clTabsWrap');
        if (!box || !wrap) return;
        const prev = document.getElementById('clTabsPrev'), next = document.getElementById('clTabsNext');
        const list = () => Array.from(box.querySelectorAll('.cl-tab'));
        const smooth = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
        chatTabsSync = function() {
            const max = box.scrollWidth - box.clientWidth;
            wrap.classList.toggle('can-prev', box.scrollLeft > 2);
            wrap.classList.toggle('can-next', box.scrollLeft < max - 2);
        };
        box.addEventListener('scroll', chatTabsSync, { passive: true });
        window.addEventListener('resize', chatTabsSync);
        prev.addEventListener('click', () => box.scrollBy({ left: -box.clientWidth * 0.6, behavior: smooth() }));
        next.addEventListener('click', () => box.scrollBy({ left: box.clientWidth * 0.6, behavior: smooth() }));
        box.addEventListener('wheel', e => {
            const max = box.scrollWidth - box.clientWidth;
            if (max <= 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
            if ((e.deltaY > 0 && box.scrollLeft >= max - 1) || (e.deltaY < 0 && box.scrollLeft <= 0)) return;
            e.preventDefault();
            box.scrollBy({ left: e.deltaY, behavior: 'auto' });
        }, { passive: false });
        box.addEventListener('keydown', e => {
            const tabs = list(), cur = tabs.indexOf(document.activeElement);
            if (cur < 0) return;
            let idx;
            if (e.key === 'ArrowRight') idx = (cur + 1) % tabs.length;
            else if (e.key === 'ArrowLeft') idx = (cur - 1 + tabs.length) % tabs.length;
            else if (e.key === 'Home') idx = 0;
            else if (e.key === 'End') idx = tabs.length - 1;
            else return;
            e.preventDefault();
            tabs.forEach((t, i) => { t.tabIndex = i === idx ? 0 : -1; });
            tabs[idx].focus();
            revealTab(tabs[idx]);
        });
        chatTabsSync();
    })();


    function renderConversations(filter = '') {
        updateChatTabCounts();
        const q = filter.toLowerCase().trim();
        let html = '';

        let matchedConvs = conversations.filter(c =>
            !(c.archived_by || []).includes(currentUserId) && !isIgnoredRequest(c) && !isUnstartedIncomingRequest(c) &&
            (chatTab === 'requests' ? isIncomingRequest(c) : !isIncomingRequest(c)) &&
            (chatTab !== 'unread' || c.unreadCount > 0) &&
            (chatTab !== 'groups' || (c.is_group && !c.is_note))
        );
        if (q) {
            matchedConvs = matchedConvs.filter(c => {
                let name = 'User';
                if (c.is_note) name = c.note_name || 'My Note';
                else if (c.is_group) name = c.group_name || 'Group';
                else name = c.otherUser ? (c.otherUser.display_name || c.otherUser.username || '') : '';
                const handle = c.otherUser ? (c.otherUser.username || '') : '';
                return name.toLowerCase().includes(q) || handle.toLowerCase().includes(q);
            });
        }

        let matchedFriends = [];
        if (q && chatTab === 'all') {
            matchedFriends = friendProfiles.filter(function(u) {
                const name = (u.display_name || u.username || '').toLowerCase();
                const handle = (u.username || '').toLowerCase();
                return (name.includes(q) || handle.includes(q)) && !conversations.some(c => c.otherUserId ===
                    u.id && !c.is_group);
            });
        }

        if (matchedConvs.length === 0 && matchedFriends.length === 0) {
            convList.innerHTML = `<div style="padding:30px 16px;text-align:center;color:var(--cl-muted)"><p>${q ? 'No results found.' : chatTab === 'unread' ? 'You are all caught up.' : chatTab === 'groups' ? 'No groups yet.' : chatTab === 'requests' ? 'No message requests.' : 'No conversations yet. Tap New to start one.'}</p></div>`;
            return;
        }

        if (matchedConvs.length > 0) {
            if (q) html += `<div class="search-section-header">Conversations</div>`;
            const pinned = matchedConvs.filter(c => (c.pinned_by || []).includes(currentUserId));
            const rest = matchedConvs.filter(c => !(c.pinned_by || []).includes(currentUserId));
            html += [...pinned, ...rest].map(c => {
                const other = c.otherUser || {};
                let name = 'User';
                if (c.is_note) name = c.note_name || 'My Note';
                else if (c.is_group) name = c.group_name || 'Group';
                else name = other.display_name || other.username || 'User';

                const avatar = c.is_note ? (c.note_avatar || DEFAULT_AVATAR)
                    : c.is_group ? (c.group_avatar || DEFAULT_GROUP_AVATAR) : getAvatar(other);

                let lastMsg = chatTab === 'requests' ? 'Wants to message you' : 'No messages yet';
                let readTick = '';
                if (c.lastMessage) {
                    const mine = c.lastMessage.sender_id === currentUserId;
                    const prefix = mine ? 'You: ' : '';
                    const vo = (c.lastMessage.metadata && c.lastMessage.metadata.view_once) ? '🔒 ' : '';
                    if (chatTab !== 'requests') lastMsg = prefix + vo + ((c.lastMessage.metadata && c.lastMessage.metadata.view_once_text) ? 'View once message' : (c.lastMessage.encryption_version === 1 || c.lastMessage.encryption_version === 2) ? '🔒 Encrypted message' : (c.lastMessage.text || mediaLabel(c.lastMessage.message_type)));
                    if (mine) {
                        const seen = (c.lastMessage.message_reads || []).some(r => r.user_id !== currentUserId);
                        readTick = seen
                            ? '<svg aria-label="Seen by a recipient" viewBox="0 0 24 24" style="width:16px;height:16px;stroke:#7c3aed;fill:none;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0;"><path d="M2 12.5l4.5 4.5L17 7"/><path d="M11.5 16.5l1 1L23 7"/></svg>'
                            : '<svg aria-label="Sent" viewBox="0 0 24 24" style="width:15px;height:15px;stroke:var(--cl-muted);fill:none;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0;"><path d="M20 6L9 17l-5-5"/></svg>';
                    }
                }
                // ═══ CHANGE 2A ═══
                let time = c.lastMessageTime ? formatDate(c.lastMessageTime) : '';
                if (chatTab === 'requests' && time && !time.includes(',') && time !== 'Just now') time += ' ago';
                const isGroupAv = c.is_group && !c.is_note;
                // ═══ CHANGE D: online dot uses freshness check ═══
                const dot = (!c.is_group && !c.is_note && isUserOnline(other))
                    ? `<span class="online-dot ${chatTab === 'requests' ? 'purple' : ''}"></span>` : '';
                // ═══ end CHANGE D ═══
                const lockIcon = c.is_note ? `<span class="lock-ico">${LOCK_SVG}</span>` : '';
                // ═══ end CHANGE 2A ═══
                const active = c.id === selectedConversationId ? 'active' : '';
                const badge = c.is_group ? '' : getVerifiedBadge(other.verified_status);
                const isMuted = (c.muted_by || []).includes(currentUserId);
                const isPinned = (c.pinned_by || []).includes(currentUserId);
                const muteIcon = isMuted ?
                    '<svg viewBox="0 0 24 24" style="width:13px;height:13px;stroke:var(--muted2);fill:none;stroke-width:2;flex-shrink:0;"><path d="M11 5L6 9H2v6h4l5 4V5z"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>' :
                    '';
                const pinIcon = isPinned ? '<i class="ri-pushpin-2-fill" style="font-size:.7rem;color:var(--p);"></i>' :
                    '';
                const hasDisappearing = c.disappearing_duration > 0;

                // ═══ CHANGE 2c ═══
                const unreadDot = c.unreadCount > 0
                    ? '<span class="unread-pill" aria-label="Unread messages">' + (c.unreadCount > 99 ? '99+' : c.unreadCount) + '</span>'
                    : '';
                // ═══ CHANGE 2B ═══
                const mc = groupMemberCounts[c.id];
                const memberTxt = mc === undefined ? 'Group' : mc.toLocaleString() + ' member' + (mc === 1 ? '' : 's');
                const isPriv = !!c.is_private;
                const groupMeta = chatTab === 'groups'
                    ? `<div class="grp-meta">${isPriv ? LOCK_SVG : USERS_SVG}<span>${memberTxt} • ${isPriv ? 'Private' : 'Public'}</span></div>` : '';
                // ═══ end CHANGE 2B ═══
                const requestButtons = chatTab === 'requests' ? `<div class="req-actions"><button class="req-btn ignore" onclick="event.stopPropagation();ignoreRequest('${c.id}')">Ignore</button><button class="req-btn accept" onclick="event.stopPropagation();acceptRequest('${c.id}')">Accept</button></div>` : '';

                // ═══ CHANGE 2C ═══
                return `
<div class="conv-swipe-wrap" data-conv-id="${c.id}">
  <div class="conv-item ${active} ${c.unreadCount > 0 && chatTab !== 'requests' ? 'has-unread' : ''}" onclick="handleConvTap('${c.id}')">
    <div class="av ${isGroupAv ? 'av-group' : ''}"><img src="${avatar}" alt="${escapeHtml(name)}" ${avatarErrAttr()}>${dot}${hasDisappearing ? '<span class="disap-badge"><i class="ri-time-line"></i></span>' : ''}</div>
    <div class="conv-info">
      <div class="conv-name">${pinIcon}<span class="conv-display-name">${escapeHtml(name)}</span>${badge}${lockIcon}${muteIcon}</div>
      ${groupMeta}
      <div class="conv-last-msg">${readTick}<span>${escapeHtml(lastMsg)}</span></div>
    </div>
    <div class="conv-time-row">
      <div class="conv-time">${time}</div>
      ${requestButtons}
      ${chatTab === 'requests' ? '' : `<div class="conv-actions-inline">${unreadDot}
        <button class="conv-more-btn" onclick="event.stopPropagation();openConvActionSheet('${c.id}')" title="More options">
          <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button></div>`}
    </div>
  </div>
</div>`;
                // ═══ end CHANGE 2C ═══
            }).join('');
        }

        if (matchedFriends.length > 0) {
            html += `<div class="search-section-header" data-i18n=&#70;&#114;&#105;&#101;&#110;&#100;&#115;>Friends</div>`;
            html += matchedFriends.map(u => {
                const name = u.display_name || u.username || 'User';
                const avatar = getAvatar(u);
                const badge = getVerifiedBadge(u.verified_status);
                return `
                            <div class="conv-item" onclick="startConversationWith('${u.id}')">
                                <div class="av"><img src="${avatar}" alt="${escapeHtml(name)}" ${avatarErrAttr()}></div>
                                <div class="conv-info">
                                    <div class="conv-name">${escapeHtml(name)} ${badge}</div>
                                    <div class="conv-last-msg" style="color:var(--muted2);">Tap to start chat</div>
                                </div>
                                <button class="start-chat-btn" onclick="event.stopPropagation();startConversationWith('${u.id}')" data-i18n=&#67;&#104;&#97;&#116;>Chat</button>
                            </div>
                        `;
            }).join('');
        }

        convList.innerHTML = html;
        scheduleChat3D();
    }

    window.filterConversations = function(value) { renderConversations(value); };
    window.focusSidebarSearch = function() { if (selectedConversationId) window.closeChatView(); if (chatTab !== 'all' && chatTab !== 'groups') window.setChatTab('all'); convSearch.focus(); };
    window.openMyProfile = function() { if (currentUserId && window.Router && window.Router.openProfile) window.Router.openProfile(currentUserId); };


    // Silent device provisioning: encryption is on by default, so this runs
    // in the background at chat init and retries on conversation select. A
    // background failure never toasts; the first send surfaces real errors.
    // The approval sheet is only for legacy pending/revoked devices.
    let privateTextPreparePromise = null;
    let privateTextPrepared = false;
    function ensurePrivateTextDevice({ sheetOnLegacyDevice = false } = {}) {
        if (privateTextPrepared || !currentUserId || !sb) return Promise.resolve(privateTextPrepared);
        if (!privateTextPreparePromise) {
            privateTextPreparePromise = (async () => {
                const security = await privateTextApi();
                await security.prepare({ sb, userId: currentUserId });
                privateTextPrepared = true;
                maybeNudgeEncryptedBackup(security);
                return true;
            })().catch(error => {
                console.warn('Private-text device provisioning deferred:', error?.message || error);
                // Normally unreachable under auto-trust; only a legacy
                // pending/revoked device needs the choice sheet, and only
                // when the user actually opens a private chat.
                if (sheetOnLegacyDevice) maybeShowDeviceApprovalSheet(error);
                return false;
            }).finally(() => { privateTextPreparePromise = null; });
        }
        return privateTextPreparePromise;
    }
    // Non-blocking encrypted-backup nudge/prompt, at most once a week:
    // no backup yet -> set up a recovery code; backup exists but this
    // device cannot write it -> enter the code to restore/enable here.
    // Sign-in alone never restores history or trusts beyond future
    // messages; the code entry in Settings is the explicit factor.
    let encryptedBackupNudgeChecked = false;
    function maybeNudgeEncryptedBackup(security) {
        if (encryptedBackupNudgeChecked || !currentUserId) return;
        encryptedBackupNudgeChecked = true;
        (async () => {
            try {
                const key = 'freeupper.e2ee.backup-nudge.v1:' + currentUserId;
                const last = Number(localStorage.getItem(key) || 0);
                if (Date.now() - last < 7 * 24 * 60 * 60 * 1000) return;
                const backupStatus = await security.autoBackupStatus({ sb, userId: currentUserId });
                if (backupStatus.enabledOnThisDevice) return;
                localStorage.setItem(key, String(Date.now()));
                showToast(backupStatus.hasBackup
                    ? 'Encrypted backup found. Tap to restore your history with your recovery code.'
                    : 'Protect your encrypted history. Tap to turn on encrypted backup with a recovery code.',
                    'o', () => { window.location.href = '/settings#encrypted-backup'; });
            } catch { /* nudge is best-effort */ }
        })();
    }
    function maybeShowDeviceApprovalSheet(error) {
        if (error?.code === 'device_pending_approval' ||
            /awaiting approval|revoked/i.test(error?.message || '')) {
            showDeviceApprovalSheet();
            return true;
        }
        return false;
    }

    function showDeviceApprovalSheet() {
        let modal = document.getElementById('fuDeviceApprovalModal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'fuDeviceApprovalModal';
            modal.className = 'fu-confirm-modal';
            modal.innerHTML = `
                <div class="fu-confirm-card" role="dialog" aria-modal="true" aria-labelledby="fuDeviceApprovalTitle">
                    <h3 id="fuDeviceApprovalTitle">This device needs approval</h3>
                    <p>This is a new device for encrypted chats on your account. Choose how to trust it:</p>
                    <p><strong>Approve on another device</strong> — on a device you already use for encrypted chats, open Settings → Security → Encrypted backup and approve this device.</p>
                    <div class="fu-confirm-actions" style="flex-direction:column;align-items:stretch">
                        <button type="button" id="fuDeviceApprovalRestore">Restore with recovery code</button>
                        <button type="button" id="fuDeviceApprovalReset" class="fu-confirm-danger">Reset encryption on this device</button>
                        <button type="button" id="fuDeviceApprovalClose">Not now</button>
                    </div>
                    <p id="fuDeviceApprovalStatus" role="status" style="font-size:12px"></p>
                </div>`;
            document.body.appendChild(modal);
            modal.querySelector('#fuDeviceApprovalClose').onclick = () => modal.classList.remove('open');
            modal.querySelector('#fuDeviceApprovalRestore').onclick = () => {
                modal.classList.remove('open');
                window.location.href = '/settings#encrypted-backup';
            };
            modal.querySelector('#fuDeviceApprovalReset').onclick = async () => {
                const status = modal.querySelector('#fuDeviceApprovalStatus');
                if (!window.confirm('Reset encryption on this device?\n\nOld encrypted history will be unreadable on this device. Your other devices will lose encryption trust and need approval again. Your old recovery code will stop working, so turn on encrypted backup again afterwards.')) return;
                const button = modal.querySelector('#fuDeviceApprovalReset');
                button.disabled = true;
                status.textContent = 'Resetting encryption trust…';
                try {
                    const security = await privateTextApi();
                    await security.resetDeviceTrust({ sb, userId: currentUserId });
                    privateTextPrepared = false;
                    await ensurePrivateTextDevice();
                    modal.classList.remove('open');
                    showToast('This device is now trusted for encryption. Turn on encrypted backup in Settings soon.', 'g');
                    if (selectedConversationId) await window.selectConversation(selectedConversationId);
                } catch (error) {
                    status.textContent = /load failed|failed to fetch|network/i.test(error?.message || '')
                        ? 'Network problem — check your connection and try again.'
                        : 'Reset failed: ' + (error?.message || 'Unknown error');
                } finally { button.disabled = false; }
            };
        }
        modal.classList.add('open');
    }

    window.selectConversation = async function(convId) {
        // Keep request checks local: isolated browser harnesses may evaluate
        // this entrypoint without the surrounding IIFE helper declarations.
        const incomingRequest = c => !c.is_group && !c.is_note && c.request_status === 'pending' &&
            c.initiated_by && c.initiated_by !== currentUserId && c.hasInitiatorMessage;
        const ignoredRequest = c => !c.is_group && !c.is_note && c.request_status === 'ignored';
        const outgoingPendingRequest = c => !c.is_group && !c.is_note && c.request_status === 'pending' &&
            c.initiated_by === currentUserId && c.hasInitiatorMessage;
        window.cancelVoiceRecording?.();
        stopActivity();
        stopTypingBroadcast();
        activitySession++;
        activityConnected = false;
        activityChannelConvId = null;
        clearAllActivity();
        cancelReplyPreview();
        const selection = activitySession;
        if (chatSearch.open) closeChatSearch();
        selectedConversationId = convId;
        canSendMessages = false;
        if (messageInputArea.classList.contains('blocked-input')) {
            const saved = messageInputArea.dataset.defaultHtml;
            if (saved) messageInputArea.innerHTML = saved;
            messageInputArea.classList.remove('blocked-input');
        }
        refreshComposerElements();
        if (messageInput) messageInput.disabled = true;
        if (sendBtn) { sendBtn.disabled = true; sendBtn.classList.remove('visible'); }
        const conv = conversations.find(c => c.id === convId);
        if (!conv) return;
        // Same shape predicate as isPrivateTextConversation (1:1 or group,
        // never a note), kept local for isolated harnesses (see request
        // checks above).
        const privateTextConversation = !conv.is_note &&
            (!!conv.is_group ||
                (!!conv.user1_id && !!conv.user2_id && conv.user1_id !== conv.user2_id));
        const e2eeIndicator = document.getElementById('privateE2EEIndicator');
        if (e2eeIndicator) {
            e2eeIndicator.style.display = privateTextConversation ? 'inline-flex' : 'none';
        }
        if (privateTextConversation) {
            // Retry silent provisioning if the background attempt failed, and
            // drop any cached device directory so a peer who just appeared is
            // picked up for sending and re-wrapping.
            if (typeof ensurePrivateTextDevice === 'function')
                void ensurePrivateTextDevice({ sheetOnLegacyDevice: true });
            window.FreeUpperPrivateText?.invalidateDirectory?.(convId);
        }
        const pendingIncoming = incomingRequest(conv);
        const pendingOutgoing = outgoingPendingRequest(conv);
        const pendingRequest = pendingIncoming || pendingOutgoing;
        const isIgnoredConversation = ignoredRequest(conv);
        // Render request actions locally so isolated chat entrypoints do not depend on
        // tab-module lexical helpers. Opening the room never changes request_status.
        const requestBanner = document.getElementById('pendingRequestBanner');
        if (requestBanner) {
            requestBanner.classList.toggle('hidden', !pendingRequest && !isIgnoredConversation);
            if (isIgnoredConversation) {
                requestBanner.innerHTML = `<div class="pending-request-copy"><strong>Ignored chat</strong><span>Accept this chat to restore the conversation and start messaging.</span></div><div class="pending-request-actions"><button type="button" class="req-btn accept" onclick="acceptRequest('${conv.id}')">Accept</button></div>`;
            } else if (pendingIncoming) {
                requestBanner.innerHTML = `<div class="pending-request-copy"><strong>Message request</strong><span>You can read this message before deciding whether to accept.</span></div><div class="pending-request-actions"><button type="button" class="req-btn ignore" onclick="ignoreRequest('${conv.id}')">Ignore</button><button type="button" class="req-btn accept" onclick="acceptRequest('${conv.id}')">Accept</button></div>`;
            } else if (pendingOutgoing) {
                requestBanner.innerHTML = '<div class="pending-request-copy"><strong>Request sent</strong><span>You can read your message here. You can send another message after it is accepted.</span></div>';
            } else {
                requestBanner.innerHTML = '';
            }
        }
        if (messageInputArea.style) messageInputArea.style.display = (pendingRequest || isIgnoredConversation) ? 'none' : '';

        if (!conv.is_group) {
            selectedPartnerId = conv.otherUserId;
            if (!conv.otherUser && selectedPartnerId) {
                const { data: profile, error } = await sb
                    .from('profiles')
                    .select('id, display_name, username, avatar_url, verified_status, is_online, last_seen_at')
                    .eq('id', selectedPartnerId)
                    .single();
                if (selection !== activitySession || selectedConversationId !== convId) return;
                if (error) {
                    console.error('partner profile fetch error:', error);
                } else if (profile) {
                    conv.otherUser = profile;
                    const idx = conversations.findIndex(c => c.id === convId);
                    if (idx !== -1) conversations[idx].otherUser = profile;
                }
            }
        }

        // ═══ CHANGE 1D ═══
        const other = conv.otherUser || {};
        chatPartnerAvatar.classList.toggle('av-group', !!conv.is_group && !conv.is_note);
        if (conv.is_note) {
            setChatHeaderName(conv.note_name || 'My Note');
            chatPartnerAvatar.src = conv.note_avatar || DEFAULT_AVATAR;
            chatPartnerStatus.textContent = window.fuT('Only you can see this');
        } else if (conv.is_group) {
            setChatHeaderName(conv.group_name || 'Group');
            chatPartnerAvatar.src = conv.group_avatar || DEFAULT_GROUP_AVATAR;
            chatPartnerStatus.textContent = window.fuT('Loading…');
            populateGroupHeaderSubtitle(conv.id);
        } else {
            setChatHeaderName(getDisplayName(other), getVerifiedBadge(other.verified_status));
            chatPartnerAvatar.src = getAvatar(other);
            renderPartnerStatus(conv);
        }
        // ═══ end CHANGE 1D ═══

        if (window.innerWidth <= 768) {
            document.getElementById('conversationsSidebar').classList.add('hidden');
        }

        applyChatBackground(conv.theme_url || null);
        applyBubbleColor(getMyBubbleColor(conv));
        const disapBadgeEl = document.getElementById('disapHeaderBadge');
        if (disapBadgeEl) disapBadgeEl.classList.toggle('hidden', !(conv.disappearing_duration > 0));

        renderTypingIndicator(false);
        messagesArea.innerHTML =
            `<div class="no-messages">${emptyChatIllustration()}<p data-i18n=&#76;&#111;&#97;&#100;&#105;&#110;&#103;&#8230;>Loading…</p></div>`;

        let status = { blocked: false, theyBlockedMe: false };
        if (!conv.is_group) {
            status = await getBlockStatus(selectedPartnerId);
        }
        if (selection !== activitySession || selectedConversationId !== convId) return;
        isBlockedConversation = status.blocked;

        if (isBlockedConversation) {
            applyBlockedUI(status);
            renderConversations(convSearch.value);
            return;
        }

        if (messageInputArea.classList.contains('blocked-input')) {
            // Restore from the original composer snapshot and refresh all cached references.
            const saved = messageInputArea.dataset.defaultHtml;
            if (saved) messageInputArea.innerHTML = saved;
            messageInputArea.classList.remove('blocked-input');
        }
        refreshComposerElements();

        const allowed = await canSendInConversation(conv);
        if (selection !== activitySession || selectedConversationId !== convId) return;
        // Pending requests are readable by both participants but remain send-locked.
        canSendMessages = (pendingRequest || isIgnoredConversation) ? false : allowed;

        if (pendingRequest || isIgnoredConversation) {
            // Pending and ignored requests remain read-only; never expose the composer.
            if (messageInputArea.style) messageInputArea.style.display = 'none';
        } else if (!canSendMessages) {
            if (!messageInputArea.dataset.defaultHtml) {
                messageInputArea.dataset.defaultHtml = messageInputArea.innerHTML;
            }
            messageInputArea.classList.add('blocked-input');
            messageInputArea.innerHTML = `<span>Only admins can send messages in this group</span>`;
        } else {
            const composer = refreshComposerElements();
            if (!composer.input || !composer.button) {
                canSendMessages = false;
                console.error('Composer controls missing after conversation restoration');
                return;
            }
            composer.input.disabled = false;
            composer.button.disabled = false;
            composer.button.classList.remove('visible');
            composer.input.focus();
        }

        // Kick history sync BEFORE loading/rendering: wrap production for a
        // waiting peer device must not be gated behind this device's load.
        if (privateTextConversation && !conv.is_group &&
            typeof kickHistorySync === 'function') kickHistorySync(convId);
        await loadMessages(convId);
        if (selection !== activitySession || selectedConversationId !== convId) return;
        if (privateTextConversation && (conv.is_group || conv.otherUserId) &&
            typeof privateTextApi === 'function') {
            // Best-effort: 1:1 re-wraps own messages for a peer device that
            // appeared later; groups distribute epoch keys (every epoch, so
            // new members and devices can read the full history). Silent on
            // failure.
            void (async () => {
                try {
                    const security = await privateTextApi();
                    if (typeof ensurePrivateTextDevice === 'function')
                        await ensurePrivateTextDevice();
                    let result = conv.is_group
                        ? await security.rewrapGroupEnvelopes({
                            sb, userId: currentUserId, conversationId: convId
                        })
                        : await security.rewrapPeerEnvelopes({
                            sb, userId: currentUserId, conversationId: convId, peerId: conv.otherUserId
                        });
                    // History sync scans in bounded pages; keep going in
                    // the background so long histories finish in one open
                    // instead of one page per open.
                    for (let page = 0; !conv.is_group && result?.remaining && page < 50 &&
                         selectedConversationId === convId; page++) {
                        result = await security.rewrapPeerEnvelopes({
                            sb, userId: currentUserId, conversationId: convId, peerId: conv.otherUserId
                        });
                    }
                    if (selectedConversationId === convId)
                        await loadMessages(convId);
                } catch (error) { console.warn('History sync on open failed:', error); }
            })();
            // A fresh device may be waiting on wraps another participant
            // device has not made yet. Poll quietly while this
            // conversation stays open so history appears by itself when
            // the sync lands; stop on switch or after ~10 minutes.
            if (!conv.is_group) {
                let syncPolls = 0;
                let syncPollInFlight = false;
                const syncPoll = async () => {
                    syncPolls++;
                    if (selectedConversationId !== convId || syncPolls > 60 ||
                        !messages.some(m => m.sync_waiting)) return;
                    if (!syncPollInFlight) {
                        syncPollInFlight = true;
                        try { await loadMessages(convId); }
                        catch { /* next poll retries */ }
                        finally { syncPollInFlight = false; }
                    }
                    if (selectedConversationId === convId &&
                        messages.some(m => m.sync_waiting))
                        setTimeout(syncPoll, syncPolls < 10 ? 3000 : 15000);
                };
                setTimeout(syncPoll, 3000);
            }
        }
        renderPinnedBar();
        renderConversations(convSearch.value);

        await setupTypingChannel(convId);
    };

    // ═══ CHANGE D: header status with green dot + online check ═══
    function renderPartnerStatus(conv) {
        const dot = byId('chatOnlineDot');
        if (!conv || conv.is_note) { if (dot) dot.classList.add('hidden'); return; }
        if (selectedConversationId !== conv.id) return;
        const live = activityEntries();
        if (live.length) { chatPartnerStatus.textContent = headerActivityText(live); return; }
        if (conv.is_group) {
            if (dot) dot.classList.add('hidden');
            populateGroupHeaderSubtitle(conv.id);
            return;
        }
        const other = conv.otherUser || {};
        const online = isUserOnline(other);
        if (dot) dot.classList.toggle('hidden', !online);
        chatPartnerStatus.innerHTML = online
            ? '<span class="status-dot"></span>' + escapeHtml(window.fuT('Online'))
            : escapeHtml(formatLastSeen(other.last_seen_at));
    }
    // ═══ end CHANGE D ═══

    async function populateGroupHeaderSubtitle(convId) {
        try {
            const members = await loadGroupMembers(convId);
            const others = members.filter(m => m.user_id !== currentUserId);
            const friendOthers = others.filter(m => mutualFollowers.has(m.user_id));
            const pool = friendOthers.length ? friendOthers : others;
            const names = pool.slice(0, 3).map(m => getDisplayName(m.profiles || {}));
            const extra = pool.length - names.length;
            let label = names.join(', ');
            if (extra > 0) label += ` +${extra} more`;
            if (!label) label = `${members.length} member${members.length !== 1 ? 's' : ''}`;
            if (selectedConversationId === convId && !activityEntries().length) chatPartnerStatus.textContent = label;
        } catch (e) {
            if (selectedConversationId === convId) chatPartnerStatus.textContent = window.fuT('Group chat');
        }
    }

    function applyBlockedUI(status) {
        messageInput.disabled = true;
        sendBtn.disabled = true;
        sendBtn.classList.remove('visible');
        const msg = status.theyBlockedMe ?
            { title: "You can't message this user", desc: "This user has blocked you." } :
            { title: "You've blocked this user", desc: "Unblock them from Settings → Blocked Users to send messages." };
        messagesArea.innerHTML = `
                    <div class="blocked-state">
                        <div class="blocked-avatar-circle"></div>
                        <h3>${msg.title}</h3>
                        <p>${msg.desc}</p>
                    </div>
                `;
        if (!messageInputArea.dataset.defaultHtml) {
            messageInputArea.dataset.defaultHtml = messageInputArea.innerHTML;
        }
        messageInputArea.classList.add('blocked-input');
        messageInputArea.innerHTML = `<span>${msg.title}</span>`;
    }

    async function loadMessages(convId) {
        const session = activitySession;
        try {
            const { data, error } = await sb
                .from('messages')
                .select(`
                            *,
                            message_reactions ( user_id, emoji, media_index ),
                            message_reads ( user_id, read_at )
                        `)
                .eq('conversation_id', convId)
                .order('created_at', { ascending: true });

            if (error) throw error;
            if (convId !== selectedConversationId || session !== activitySession) return;
            let loadedRows = data || [];
            if (isPrivateTextConversation(convId) &&
                loadedRows.some(row => row.encryption_version === 1 || row.encryption_version === 2)) {
                const security = await privateTextApi();
                loadedRows = await security.decrypt({
                    sb, userId: currentUserId, conversationId: convId, rows: loadedRows
                });
                const loadedConversation = conversations.find(item => item.id === convId);
                const peerId = loadedConversation?.otherUserId;
                for (const row of loadedRows) {
                    if (row.sender_id !== currentUserId || row.encryption_version !== 1 ||
                        !Array.isArray(row.encrypted_payload?.keyEnvelopes)) continue;
                    // V1 rows only: 1:1 waiting until the peer has an
                    // envelope; pre-epoch group rows waiting while no other
                    // member has one. V2 group rows carry no envelopes, so
                    // their waiting label comes from send time instead.
                    const reachedOther = loadedConversation?.is_group
                        ? row.encrypted_payload.keyEnvelopes.some(item => item.accountId !== currentUserId)
                        : !!peerId && row.encrypted_payload.keyEnvelopes.some(item => item.accountId === peerId);
                    if (!reachedOther && (loadedConversation?.is_group || peerId))
                        row.waitingForPeer = true;
                }
            }
            if (convId !== selectedConversationId || session !== activitySession) return;
            const local = [...new Map([...messages.filter(m => String(m.id).startsWith('temp-') && m.conversation_id === convId),
                ...[...pendingUploads.values()].filter(m => m.conversation_id === convId)].map(m => [m.id, m])).values()];
            messages = loadedRows.filter(m => !(m.deleted_for || []).includes(currentUserId) &&
                (m.expires_at === null || new Date(m.expires_at) > new Date()));
            messages.push(...local);
            messages.forEach(prepareEncryptedMediaRow);
            await loadMyPollVotes(messages);
            applyEncryptedPollVotes();
            if (convId !== selectedConversationId || session !== activitySession) return;
            await loadViewOnceConsumptions(convId);
            if (convId !== selectedConversationId || session !== activitySession) return;
            const conv = conversations.find(c => c.id === convId);
            if (conv && conv.is_group) {
                const senderIds = [...new Set(messages.map(m => m.sender_id))];
                await ensureGroupSenderNames(convId, senderIds);
            }
            if (convId !== selectedConversationId || session !== activitySession) return;
            renderMessages();
            scrollToBottom();
            markVisibleMessagesRead(convId);
        } catch (err) {
            console.error('loadMessages error:', err);
            showToast(window.fuT('Failed to load messages'), 'r');
            // Never strand the chat on 'Loading…': show a recoverable error.
            if (convId === selectedConversationId && session === activitySession &&
                messagesArea.querySelector('.no-messages')) {
                messagesArea.innerHTML = `<div class="no-messages"><p>${
                    escapeHtml(window.fuT('Failed to load messages'))}</p>` +
                    `<button type="button" id="fuRetryLoadMessages" style="margin-top:12px;padding:10px 20px;border-radius:10px;border:none;background:var(--p,#7c3aed);color:#fff;font-weight:650;cursor:pointer">Retry</button></div>`;
                document.getElementById('fuRetryLoadMessages')?.addEventListener(
                    'click', () => { void loadMessages(convId); });
            }
        }
    }

    async function computeFreeUpperUnreadCounts() {
        const result = { unreadMessages: 0, unreadNotifications: 0 };
        if (!currentUserId || !sb) return result;

        try {
            // This authenticated wrapper derives the user from auth.uid(). The
            // UUID-argument overload is intentionally not called from the client:
            // it is service-role-only and must never accept a caller-selected user.
            const { data: messageCount, error: messageError } =
                await sb.rpc('get_my_unread_message_count');
            if (messageError) throw messageError;
            result.unreadMessages = Math.max(0, Math.floor(Number(messageCount) || 0));
        } catch (e) {
            console.warn('Unread message count failed:', e);
        }

        try {
            const { count, error: notifError } = await sb
                .from('notifications')
                .select('id', { count: 'exact', head: true })
                .eq('receiver_id', currentUserId)
                .eq('read', false);
            if (!notifError) {
                result.unreadNotifications = Math.max(0, Math.floor(Number(count) || 0));
            }
        } catch (e) {
            console.warn('Unread notification count failed:', e);
        }

        return result;
    }

    async function updateFreeUpperAppBadge() {
        try {
            if (typeof navigator.setAppBadge !== 'function' &&
                typeof navigator.clearAppBadge !== 'function') {
                return;
            }
            const { unreadMessages, unreadNotifications } = await computeFreeUpperUnreadCounts();
            const totalUnread = Math.max(0, Math.floor(unreadMessages + unreadNotifications));
            if (totalUnread > 0 && typeof navigator.setAppBadge === 'function') {
                await navigator.setAppBadge(totalUnread);
            } else if (totalUnread === 0 && typeof navigator.clearAppBadge === 'function') {
                await navigator.clearAppBadge();
            }
        } catch (error) {
            console.warn('FreeUpper app badge error:', error);
        }
    }

    async function syncFreeUpperUnreadBadge() {
        await updateFreeUpperAppBadge();
    }

    let markReadInFlight = new Map();
    async function markVisibleMessagesRead(convId) {
        if (!currentUserId || !sb || convId !== selectedConversationId) return;
        // One worker per conversation. It drains unread batches until no new
        // messages arrived while the previous acknowledgement was in flight.
        if (markReadInFlight.has(convId)) return markReadInFlight.get(convId);
        const session = activitySession, userId = currentUserId;
        const task = Promise.resolve().then(async () => {
            try {
                let acknowledgedAny = false;
                while (session === activitySession && convId === selectedConversationId &&
                    userId === currentUserId) {
                    const unread = messages.filter(m => m.conversation_id === convId &&
                        m.sender_id !== userId && !String(m.id).startsWith('temp-') &&
                        !(m.message_reads || []).some(r => r.user_id === userId));
                    if (!unread.length) break;

                    const now = new Date().toISOString();
                    const rows = unread.map(m => ({ message_id: m.id, user_id: userId, read_at: now }));
                    const { error } = await sb.from('message_reads').upsert(rows, {
                        onConflict: 'message_id,user_id'
                    });
                    if (error) {
                        console.warn('Mark messages read failed:', error);
                        break;
                    }
                    acknowledgedAny = true;
                    if (session !== activitySession || convId !== selectedConversationId ||
                        userId !== currentUserId) break;

                    const readIds = new Set(unread.map(m => m.id));
                    const applyRead = m => {
                        if (readIds.has(m.id)) m.message_reads = [
                            ...(m.message_reads || []).filter(r => r.user_id !== userId),
                            { user_id: userId, read_at: now }
                        ];
                    };
                    messages.forEach(applyRead);
                    const conv = conversations.find(c => c.id === convId);
                    if (conv) {
                        conv.unreadCount = Math.max(0, (conv.unreadCount || 0) - readIds.size);
                        (conv.messages || []).forEach(applyRead);
                    }
                    // Loop re-reads the current message array after each network
                    // response, so inserts received during an in-flight upsert
                    // are acknowledged before this worker exits.
                }
                if (session === activitySession && convId === selectedConversationId &&
                    userId === currentUserId) {
                    if (acknowledgedAny) {
                        renderConversations(convSearch.value);
                        await loadConversations();
                    }
                    await syncFreeUpperUnreadBadge();
                }
            } catch (error) {
                console.warn('Mark messages read failed:', error);
            } finally {
                if (markReadInFlight.get(convId) === task) {
                    markReadInFlight.delete(convId);
                    // A realtime message can arrive after the drain loop observes
                    // an empty queue but while loadConversations()/badge sync awaits.
                    // Its caller will have joined this task, so schedule a fresh
                    // worker after releasing the lock if unread rows remain.
                    const stillSelected = session === activitySession &&
                        convId === selectedConversationId && userId === currentUserId;
                    const hasUnread = stillSelected && messages.some(m =>
                        m.conversation_id === convId && m.sender_id !== userId &&
                        !String(m.id).startsWith('temp-') &&
                        !(m.message_reads || []).some(read => read.user_id === userId));
                    if (hasUnread) {
                        queueMicrotask(() => {
                            if (session === activitySession && convId === selectedConversationId &&
                                userId === currentUserId && !markReadInFlight.has(convId)) {
                                markVisibleMessagesRead(convId);
                            }
                        });
                    }
                }
            }
        });
        markReadInFlight.set(convId, task);
        return task;
    }

    function renderLinkPreview(preview, isSent) {
        if (!preview) return '';
        let domain = preview.domain || preview.siteName || '';
        if (!domain && preview.url) { try { domain = new URL(preview.url).hostname.replace('www.', ''); } catch (
            e) {} }

        if (preview.failed || (!preview.title && !preview.image)) {
            return `
                        <div class="link-preview link-preview-plain ${isSent ? 'sent' : ''}" data-open-url="${escapeHtml(preview.url || '').replace(/"/g, '&quot;')}">
                            <div class="lp-plain-ico"><i class="ri-link"></i></div>
                            <div class="lp-body">
                                <div class="lp-title">${escapeHtml(preview.url)}</div>
                                <div class="lp-domain">${escapeHtml(domain)}</div>
                            </div>
                        </div>
                    `;
        }

        const img = preview.image ?
            `<img class="lp-image" src="${preview.image}" alt="" loading="lazy" onerror="this.parentElement.classList.add('lp-noimg');this.remove()">` :
            '';
        return `
                    <div class="link-preview ${isSent ? 'sent' : ''} ${!preview.image ? 'lp-noimg' : ''}" data-open-url="${escapeHtml(preview.url || '').replace(/"/g, '&quot;')}">
                        ${img}
                        <div class="lp-body">
                            <div class="lp-title">${escapeHtml(preview.title || preview.url || '')}</div>
                            ${preview.description ? `<div class="lp-desc">${escapeHtml(preview.description)}</div>` : ''}
                            <div class="lp-domain">${escapeHtml(domain)}</div>
                        </div>
                    </div>
                `;
    }

    function extractUrls(text) {
        const urlRe = /(https?:\/\/[^\s"'<>]+)/gi;
        const matches = text.match(urlRe);
        if (!matches) return [];
        return matches.filter(u => u.length > 5);
    }

    const FU_GROUP_LINK_RE = /^https?:\/\/(freeupper\.vercel\.app|freeupper\.com)\/group\/([a-zA-Z0-9_-]+)/i;
    function extractFuGroupId(url) { const m = url.match(FU_GROUP_LINK_RE); return m ? m[2] : null; }

    const fuGroupPreviewCache = {};

    async function fetchFuGroupPreview(groupId) {
        if (fuGroupPreviewCache[groupId]) return fuGroupPreviewCache[groupId];
        try {
            const { data, error } = await sb.from('conversations')
                .select('id, group_name, group_avatar, group_description')
                .eq('id', groupId).eq('is_group', true).maybeSingle();
            if (error || !data) return null;
            const { count } = await sb.from('conversation_members')
                .select('id', { count: 'exact', head: true }).eq('conversation_id', groupId);
            const preview = {
                id: data.id,
                name: data.group_name || 'Group',
                avatar: data.group_avatar || DEFAULT_GROUP_AVATAR,
                description: data.group_description || '',
                memberCount: count || 0
            };
            fuGroupPreviewCache[groupId] = preview;
            return preview;
        } catch (e) { return null; }
    }

    function renderFuGroupCard(preview, isSent) {
        return `
            <div class="fu-group-link-card ${isSent ? 'sent' : ''}">
                <img class="fu-glc-avatar" src="${preview.avatar}" ${avatarErrAttr()}>
                <div class="fu-glc-info">
                    <div class="fu-glc-name">${escapeHtml(preview.name)}</div>
                    <div class="fu-glc-meta">${preview.memberCount} member${preview.memberCount !== 1 ? 's' : ''}</div>
                    ${preview.description ? `<div class="fu-glc-desc">${escapeHtml(preview.description)}</div>` : ''}
                </div>
                <button class="fu-glc-join" onclick="event.stopPropagation();openFuGroupPreviewScreen('${preview.id}')">View Group</button>
            </div>
        `;
    }

    function localDayKey(d) { return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }

    function replyPreviewInfo(m) {
        const out = { thumb: '', label: '', count: 0, video: false };
        const text = (m.text || '').trim();
        if (m.metadata && m.metadata.view_once) { out.label = '🔒 View once'; return out; }
        let items = [];
        const mi = m.metadata && m.metadata.media_items;
        if (m.message_type === 'media' && mi && mi.length) {
            items = mi.map(it => ({ type: it.type, thumb: it.type === 'video' ? (it.thumb || videoThumbUrl(it.url)) : it.url }));
        } else if (m.message_type === 'image') {
            const urls = m.media_urls && m.media_urls.length ? m.media_urls : (m.media_url ? [m.media_url] : []);
            items = urls.map(u => ({ type: 'image', thumb: u }));
        } else if (m.message_type === 'video' && m.media_url) {
            items = [{ type: 'video', thumb: videoThumbUrl(m.media_url) }];
        }
        if (items.length) {
            const n = items.length;
            const allImg = items.every(i => i.type === 'image');
            const allVid = items.every(i => i.type === 'video');
            out.thumb = items[0].thumb; out.count = n; out.video = items[0].type === 'video';
            out.label = text || ((allImg ? '📷 ' : allVid ? '🎬 ' : '🖼️ ') +
                (allImg ? (n > 1 ? n + ' photos' : 'Photo') : allVid ? (n > 1 ? n + ' videos' : 'Video') : n + ' items'));
            return out;
        }
        if (m.message_type === 'voice') out.label = text || '🎤 Voice message (' + formatVoiceTime(m.voice_duration || 0) + ')';
        else if (m.message_type === 'document') out.label = text || '📄 ' + ((m.metadata && m.metadata.name) || 'Document');
        else if (m.message_type === 'poll' && m.poll_data) {
            try { const p = typeof m.poll_data === 'string' ? JSON.parse(m.poll_data) : m.poll_data; out.label = '📊 ' + (p.question || 'Poll'); }
            catch (e) { out.label = '📊 Poll'; }
        } else out.label = text;
        return out;
    }

    function replyThumbHtml(info) {
        if (!info.thumb) return '';
        return '<div class="rp-thumb"><img src="' + escapeChatAttribute(info.thumb) + '" alt="" onerror="this.style.visibility=&#39;hidden&#39;">' +
            (info.video ? '<span class="rp-play">▶</span>' : '') +
            (info.count > 1 ? '<span class="rp-count">' + info.count + '</span>' : '') + '</div>';
    }

    function replyQuoteHtml(msg) {
        const replied = messages.find(m => m.id === msg.reply_to);
        if (!replied) return '<div class="reply-quote"><div class="rq-body"><div class="rq-text">Original message unavailable</div></div></div>';
        const info = replyPreviewInfo(replied);
        return '<div class="reply-quote" role="button" tabindex="0" aria-label="Jump to original message" data-reply-jump="' + escapeChatAttribute(replied.id) + '"><div class="rq-body">' +
            '<div class="rq-who">' + escapeHtml(resolveMsgSenderName(replied.sender_id)) + '</div>' +
            '<div class="rq-text">' + escapeHtml(info.label) + '</div></div>' + replyThumbHtml(info) + '</div>';
    }

    function jumpToMessage(id) {
        const el = messagesArea.querySelector('[data-msg-id="' + CSS.escape(id) + '"]');
        if (!el) { showToast('Original message not available', 'o'); return; }
        el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
        el.classList.add('flash-hit');
        setTimeout(() => el.classList.remove('flash-hit'), 1600);
    }

    function renderMessages() {
        if (!messages.length) {
            const conv = conversations.find(c => c.id === selectedConversationId);
            const partnerName = conv && !conv.is_group ? getDisplayName(conv.otherUser || {}) : 'the group';
            messagesArea.innerHTML = `
                        <div class="no-messages">
                            ${emptyChatIllustration()}
                            <h3>Start a private conversation</h3>
                            <p>Send a message to start chatting with ${escapeHtml(partnerName)}.</p>
                        </div>
                    `;
            return;
        }

        let html = '';
        let lastDayKey = null;
        // de-dupe by id and sort, so a realtime/insert race can never repeat a message or a separator
        const seenIds = new Set();
        const ordered = messages
            .filter(m => { if (m.message_type === 'poll_vote') return false; if (seenIds.has(m.id)) return false; seenIds.add(m.id); return true; })
            .map((m, i) => ({ m, i, t: (window.FreeUpperTime.parseTimestamp(m.created_at) || new Date(0)).getTime() }))
            .sort((a, b) => a.t - b.t || a.i - b.i)
            .map(x => x.m);

        ordered.forEach(msg => {
            const msgDate = window.FreeUpperTime.parseTimestamp(msg.created_at);
            const dayKey = msgDate ? localDayKey(msgDate) : null;
            if (dayKey && dayKey !== lastDayKey) {
                lastDayKey = dayKey;
                html += `<div class="date-divider-row" data-day="${dayKey}"><div class="date-divider">${escapeHtml(dayLabel(msgDate))}</div></div>`;
            }

            if (msg.decryption_error) {
                // Render as a normal bubble aligned by sender (own right,
                // peer left), not a centered system row, so an undecryptable
                // message still sits on the correct side of the chat.
                const errSent = msg.sender_id === currentUserId;
                const errText = msg.sync_waiting
                    ? '🔒 Waiting to sync history…'
                    : '🔒 Encrypted message — unable to decrypt on this device';
                const errBubble = `<div class="message-bubble ${errSent ? 'sent' : 'received'}" data-msg-id="${msg.id}" data-sender-id="${msg.sender_id}"><span>${errText}</span></div>`;
                html += errSent ? errBubble : wrapReceivedRow(errBubble, msg);
                return;
            }

            if (msg.is_system) {
                html += `<div class="system-msg-row"><span>${escapeHtml(msg.text)}</span></div>`;
                return;
            }

            const isSent = msg.sender_id === currentUserId;
            const msgClass = isSent ? 'sent' : 'received';

            let contentHtml = '';
            let textContent = (msg.metadata && msg.metadata.view_once_text) ? '' : (msg.text || '');
            const isMediaOnly = (msg.message_type === 'image' || msg.message_type === 'video') && !textContent;
            const urls = extractUrls(textContent);
            let linkPreviewHtml = '';

            const fuGroupIds = urls.map(u => extractFuGroupId(u)).filter(Boolean);
            if (fuGroupIds.length) {
                linkPreviewHtml = `<div class="fu-glc-loading" data-fu-group="${fuGroupIds[0]}">Loading group…</div>`;
                msg._pendingFuGroupId = fuGroupIds[0];
            } else if (msg.link_previews && msg.link_previews.length) {
                msg.link_previews.forEach(p => {
                    linkPreviewHtml += renderLinkPreview({ ...p, url: p.url }, isSent);
                });
            } else if (urls.length) {
                linkPreviewHtml = urls.map(u => `
                            <div class="link-preview link-preview-plain ${isSent ? 'sent' : ''} lp-loading">
                                <div class="lp-plain-ico"><i class="ri-link"></i></div>
                                <div class="lp-body">
                                    <div class="lp-title">${escapeHtml(u)}</div>
                                    <div class="lp-domain">Fetching preview…</div>
                                </div>
                            </div>`).join('');
                msg._pendingUrls = urls;
            }

            const isViewOnceMsg = !!(msg.metadata && msg.metadata.view_once);

            if (isViewOnceMsg && msg.metadata.view_once_text) {
                contentHtml = renderViewOnceTextChip(msg);
            } else if (msg.message_type === 'media' && isViewOnceMsg && msg.metadata && msg.metadata.media_items && msg.metadata.media_items.length) {
                contentHtml = renderViewOnceChip(msg);
            } else if (msg.message_type === 'media' && msg.metadata && msg.metadata.media_items && msg.metadata.media_items.length) {
                contentHtml = renderMixedMediaGallery(msg) + (textContent ? captionHtml(textContent) : '');
            } else if (msg.message_type === 'image' && msg.media_url) {
                const uploadSpinner = msg.uploading ?
                    `<div class="upload-spinner"><div class="ring"></div></div>` : '';
                if (msg.media_urls && msg.media_urls.length > 1) {
                    contentHtml = renderImageGallery(msg.media_urls, msg.id) +
                        (textContent ? captionHtml(textContent) : '');
                } else {
                    const mediaTime = mediaTimeOverlayHtml(msg, isSent);
                    contentHtml = `
                                <div class="msg-media" onclick="openImage('${msg.media_url}', '${msg.id}')" style="position:relative;">
                                    <img src="${msg.media_url}" loading="lazy" alt="Image" />
                                    ${uploadSpinner}
                                    ${!textContent ? mediaTime : ''}
                                </div>
                                ${textContent ? captionHtml(textContent) : ''}
                            `;
                }
            } else if (msg.message_type === 'video' && msg.media_url) {
                const uploadSpinner = msg.uploading ?
                    `<div class="upload-spinner"><div class="ring"></div></div>` : '';
                const thumbUrl = msg.uploading ? msg.media_url : videoThumbUrl(msg.media_url);
                const mediaTimeV = mediaTimeOverlayHtml(msg, isSent);
                contentHtml = `
                            <div class="msg-media" ${!msg.uploading ? `onclick="openVideo('${msg.media_url}','${msg.id}')"` : ''} style="position:relative;">
                                <img class="vid-thumb" src="${thumbUrl}" loading="lazy" alt="Video">
                                ${!msg.uploading ? `<div class="vid-play-overlay"><div class="vid-play-btn"><svg viewBox="0 0 24 24"><polygon points="6 3 20 12 6 21 6 3"/></svg></div></div>` : ''}
                                ${uploadSpinner}
                                ${!textContent ? mediaTimeV : ''}
                            </div>
                            ${textContent ? captionHtml(textContent) : ''}
                        `;
            } else if (msg.message_type === 'voice' && msg.media_url) {
                const initialDur = msg.voice_duration ? formatVoiceTime(msg.voice_duration) : '0:00';
                contentHtml = `
                            <div class="voice-msg" data-voice-id="${msg.id}">
                                <button class="play-btn" onclick="event.stopPropagation();toggleVoicePlay(this, '${msg.media_url}', '${msg.id}')" ontouchstart="event.stopPropagation()">
                                    <svg class="ic-play" viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"/></svg>
                                    <svg class="ic-pause" viewBox="0 0 24 24" style="display:none;"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
                                </button>
                                <div class="voice-wave" id="vwave-${msg.id}" onclick="seekVoiceWave(event, '${msg.id}')">${renderVoiceWaveformBars(msg.id)}</div>
                                <span class="voice-duration" id="vdur-${msg.id}">${initialDur}</span>
                            </div>
                            ${textContent ? captionHtml(textContent) : ''}
                        `;
            } else if (msg.message_type === 'document' && msg.media_url) {
                contentHtml = docCardHtml(msg, textContent);
            } else if (msg.message_type === 'poll' && msg.poll_data) {
                contentHtml = renderPollHtml(msg, textContent);
            } else {
                const soloEmoji = !msg.reply_to && !isViewOnceMsg ? isSingleEmojiMessage(textContent) : null;
                if (soloEmoji) {
                    contentHtml = null;
                } else {
                    contentHtml = `<span class="message-text">${renderMessageText(textContent)}</span>`;
                    if (linkPreviewHtml) {
                        contentHtml = linkPreviewHtml + contentHtml;
                    }
                }
            }

            const replyHtml = msg.reply_to ? replyQuoteHtml(msg) : '';

            const msgLevelReactions = (msg.message_reactions || []).filter(r => r.media_index === null || r
            .media_index === undefined);
            let reactionsHtml = renderReactionSlate(msgLevelReactions, msg.id, null);

            // ═══ CHANGE E.1 (B6): single receiptHtml path + star indicator ═══
            let footerHtml = '';
            if (msg.failed) {
                footerHtml = `
                            <div class="msg-failed-row" onclick="retryMessage('${msg.id}')">
                                <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
                                Failed · Tap to retry
                            </div>
                        `;
            } else {
                footerHtml = `<div class="msg-footer">${isStarred(msg.id) ? STAR_ICON : ''}${msg.edited_at ? '<span class="msg-edited">Edited</span>' : ''}<span class="msg-time">${formatTime(msg.created_at)}</span>${isSent ? receiptHtml(msg) : ''}</div>` +
                    (msg.waitingForPeer ? '<div class="msg-waiting-peer" style="font-size:11px;opacity:.65;margin-top:2px">🔒 Waiting for them to open FreeUpper</div>' : '');
            }
            // ═══ end CHANGE E.1 ═══

            const conv = conversations.find(c => c.id === selectedConversationId);
            let senderNameHtml = '';
            if (conv && conv.is_group && !isSent) {
                const info = groupSenderNameCache[msg.sender_id];
                if (info) {
                    senderNameHtml =
                        `<div class="group-sender-name" style="color:${info.color};" title="${escapeHtml(info.name)}"><span>${escapeHtml(info.name)}</span>${info.badge || ""}</div>`;
                }
            }

            // ═══ CHANGE E.2: emoji run + type classes + received row wrapper ═══
            const soloEmojiVal = !msg.reply_to && msg.message_type === 'text' && !isViewOnceMsg ?
                isSingleEmojiMessage(msg.text || '') : null;
            const emojiRun = !soloEmojiVal && msg.message_type === 'text' && !msg.reply_to && !isViewOnceMsg &&
                isShortEmojiRun(msg.text || '');
            const typeCls =
                (hasMediaBubble(msg, textContent) ? ' has-media' : '') +
                (msg.message_type === 'voice' ? ' has-voice' : '') +
                (msg.message_type === 'poll' ? ' has-poll' : '') +
                (emojiRun ? ' emoji-only' : '');

            let bubbleHtml;
            if (soloEmojiVal) {
                bubbleHtml = `
                        <div class="message-bubble-emoji-outer ${msgClass}" data-msg-id="${msg.id}" data-sender-id="${msg.sender_id}" oncontextmenu="openContextMenu(event, '${msg.id}')" style="${reactionsHtml ? 'margin-bottom:20px;' : ''}">
                            ${senderNameHtml}
                            ${renderSingleEmojiBubble(soloEmojiVal, msg, isSent)}
                            ${reactionsHtml ? `<div class="msg-reactions-row">${reactionsHtml}</div>` : ''}
                        </div>`;
            } else {
                bubbleHtml = `
                        <div class="message-bubble ${msgClass}${msg.failed ? ' failed' : ''}${isMediaOnly ? ' media-only' : ''}${typeCls}" data-msg-id="${msg.id}" data-sender-id="${msg.sender_id}" oncontextmenu="openContextMenu(event, '${msg.id}')" style="${reactionsHtml ? 'margin-bottom:20px;' : ''}">
                            ${senderNameHtml}
                            ${replyHtml}
                            ${contentHtml}
                            ${msg.uploading && msg.message_type === 'media' ? uploadRowHtml(msg) : ''}
                            ${reactionsHtml ? `<div class="msg-reactions-row">${reactionsHtml}</div>` : ''}
                            ${footerHtml}
                        </div>`;
            }
            html += isSent ? bubbleHtml : wrapReceivedRow(bubbleHtml, msg);
            // ═══ end CHANGE E.2 ═══
        });

        messagesArea.innerHTML = html;
        void hydrateEncryptedMediaInView();

        messages.forEach(msg => {
            if (msg._pendingUrls && msg._pendingUrls.length) {
                const msgEl = messagesArea.querySelector(`[data-msg-id="${msg.id}"]`);
                if (msgEl) {
                    fetchLinkPreviewsForMessage(msg, msgEl);
                }
            }
            if (msg._pendingFuGroupId) {
                const loader = messagesArea.querySelector(`[data-fu-group="${msg._pendingFuGroupId}"]`);
                if (loader) {
                    fetchFuGroupPreview(msg._pendingFuGroupId).then(preview => {
                        if (preview) loader.outerHTML = renderFuGroupCard(preview, msg.sender_id ===
                            currentUserId);
                        else loader.outerHTML = '';
                    });
                }
            }
        });
    }

    async function fetchLinkPreviewsForMessage(msg, msgEl) {
        // Link previews make third-party network requests with message URLs.
        // Never extract links from private E2EE text or persist derived previews.
        if (isPrivateTextConversation(msg.conversation_id)) return;
        const urls = msg._pendingUrls || [];
        if (!urls.length) return;
        const previews = [];
        for (const url of urls.slice(0, 3)) {
            const preview = await fetchLinkPreview(url);
            previews.push(preview ? { ...preview, url: url } : { url: url, failed: true });
        }
        msg.link_previews = previews;
        msg._pendingUrls = [];
        if (previews.some(p => !p.failed)) {
            try {
                await sb.from('messages').update({ link_previews: previews }).eq('id', msg.id);
            } catch (e) { /* ignore */ }
        }
        const tempMessages = messages.slice();
        const idx = tempMessages.findIndex(m => m.id === msg.id);
        if (idx !== -1) {
            tempMessages[idx] = { ...msg, link_previews: previews, _pendingUrls: [] };
            messages = tempMessages;
            renderMessages();
        }
    }

    const fuAudioEl = document.getElementById('fuVoicePlayer');
    let currentAudioMsgId = null;
    let currentAudioBtn = null;
    let voiceRAF = null;

    // ═══ CHANGE F: bump waveform bar count ═══
    const VOICE_WAVE_BAR_COUNT = 32;
    // ═══ end CHANGE F ═══
    const voiceWaveCache = {};

    function seededWaveform(seed) {
        if (voiceWaveCache[seed]) return voiceWaveCache[seed];
        let x = 0;
        for (let i = 0; i < seed.length; i++) x = (x * 31 + seed.charCodeAt(i)) >>> 0;
        const bars = [];
        for (let i = 0; i < VOICE_WAVE_BAR_COUNT; i++) {
            x = (x * 1103515245 + 12345) >>> 0;
            const h = 20 + (x % 100) * 0.8;
            bars.push(Math.min(100, h));
        }
        voiceWaveCache[seed] = bars;
        return bars;
    }

    function renderVoiceWaveformBars(msgId) {
        const heights = seededWaveform(msgId);
        return heights.map(h => `<div class="vw-bar" style="height:${h}%;"></div>`).join('');
    }

    function updateVoiceWaveProgress(msgId, pct) {
        const wave = document.getElementById('vwave-' + msgId);
        if (!wave) return;
        const bars = wave.querySelectorAll('.vw-bar');
        const activeCount = Math.round((pct / 100) * bars.length);
        bars.forEach((b, i) => b.classList.toggle('played', i < activeCount));
    }

    window.seekVoiceWave = function(event, msgId) {
        if (currentAudioMsgId !== msgId || !fuAudioEl) return;
        const wave = event.currentTarget;
        const rect = wave.getBoundingClientRect();
        const pct = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
        if (fuAudioEl.duration) fuAudioEl.currentTime = pct * fuAudioEl.duration;
    };

    function formatVoiceTime(secs) {
        if (!isFinite(secs) || secs < 0) secs = 0;
        const m = Math.floor(secs / 60);
        const s = String(Math.floor(secs % 60)).padStart(2, '0');
        return m + ':' + s;
    }

    function stopCurrentVoice() {
        if (voiceRAF) cancelAnimationFrame(voiceRAF);
        if (fuAudioEl) fuAudioEl.pause();
        if (currentAudioBtn) {
            const play = currentAudioBtn.querySelector('.ic-play');
            const pause = currentAudioBtn.querySelector('.ic-pause');
            if (play) play.style.display = '';
            if (pause) pause.style.display = 'none';
        }
        if (currentAudioMsgId) updateVoiceWaveProgress(currentAudioMsgId, 0);
        currentAudioBtn = null;
        currentAudioMsgId = null;
    }

    function tickVoiceProgress() {
        if (!fuAudioEl || !currentAudioMsgId) return;
        const pct = fuAudioEl.duration ? (fuAudioEl.currentTime / fuAudioEl.duration) * 100 : 0;
        const dur = document.getElementById('vdur-' + currentAudioMsgId);
        if (dur) dur.textContent = formatVoiceTime(fuAudioEl.duration - fuAudioEl.currentTime);
        updateVoiceWaveProgress(currentAudioMsgId, pct);
        voiceRAF = requestAnimationFrame(tickVoiceProgress);
    }

    window.toggleVoicePlay = async function(btn, url, msgId) {
        const voiceMsg = messages.find(m => m.id === msgId);
        const voiceItem = voiceMsg?.metadata?.media_items?.[0];
        if (voiceItem?.encrypted && !encryptedItemObjectUrl(voiceItem)) {
            try { url = await hydrateEncryptedItem(voiceItem); prepareEncryptedMediaRow(voiceMsg); }
            catch (e) { showToast(window.fuT('Unable to decrypt this voice note'), 'r'); return; }
        }
        if (!fuAudioEl) return;
        if (currentAudioMsgId === msgId && !fuAudioEl.paused) {
            stopCurrentVoice();
            return;
        }
        const wasDifferentTrack = fuAudioEl.src !== url;
        stopCurrentVoice();
        currentAudioMsgId = msgId;
        currentAudioBtn = btn;
        const play = btn.querySelector('.ic-play');
        const pause = btn.querySelector('.ic-pause');
        if (play) play.style.display = 'none';
        if (pause) pause.style.display = '';

        const startPlayback = () => {
            const p = fuAudioEl.play();
            if (p && p.catch) {
                p.catch(() => {
                    showToast(window.fuT('Could not play voice note'), 'r');
                    stopCurrentVoice();
                });
            }
            voiceRAF = requestAnimationFrame(tickVoiceProgress);
        };

        if (wasDifferentTrack) {
            fuAudioEl.src = url;
            fuAudioEl.load();
            fuAudioEl.addEventListener('loadedmetadata', function onMeta() {
                fuAudioEl.removeEventListener('loadedmetadata', onMeta);
                const dur = document.getElementById('vdur-' + msgId);
                if (dur) dur.textContent = formatVoiceTime(fuAudioEl.duration);
            }, { once: true });
            startPlayback();
        } else {
            fuAudioEl.currentTime = 0;
            startPlayback();
        }

        fuAudioEl.onended = () => stopCurrentVoice();
    };

    const pollVotesByMessage = new Map();
    const pollVoteRequests = new Set();
    let pendingVoteRemoval = null;

    async function loadMyPollVotes(pollMessages) {
        const session = activitySession;
        pollVotesByMessage.clear();
        const pollIds = (pollMessages || [])
            .filter(m => m.message_type === 'poll' && m.poll_data)
            .map(m => m.id);
        if (!currentUserId || pollIds.length === 0) return;
        const { data, error } = await sb
            .from('chat_poll_votes')
            .select('message_id, option_index')
            .in('message_id', pollIds);
        if (error) {
            console.error('Failed to load poll votes:', error);
            return;
        }
        if (session !== activitySession) return;
        (data || []).forEach(vote => {
            pollVotesByMessage.set(vote.message_id, vote.option_index);
        });
    }

    function openRemoveVoteConfirm(messageId, optionIdx) {
        pendingVoteRemoval = { messageId, optionIdx };
        let modal = document.getElementById('fuRemoveVoteModal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'fuRemoveVoteModal';
            modal.className = 'fu-confirm-modal';
            modal.innerHTML = `
                        <div class="fu-confirm-card">
                            <h3>Remove your vote?</h3>
                            <p>This will remove your current vote.</p>
                            <div class="fu-confirm-actions">
                                <button onclick="window.closeRemoveVoteConfirm()" data-i18n=&#67;&#97;&#110;&#99;&#101;&#108;>Cancel</button>
                                <button class="fu-confirm-danger" onclick="window.confirmRemoveVote()">Remove</button>
                            </div>
                        </div>
                    `;
            document.body.appendChild(modal);
        }
        modal.classList.add('open');
    }

    window.closeRemoveVoteConfirm = function() {
        const modal = document.getElementById('fuRemoveVoteModal');
        if (modal) modal.classList.remove('open');
        pendingVoteRemoval = null;
    };

    window.confirmRemoveVote = async function() {
        if (!pendingVoteRemoval) return;
        const { messageId } = pendingVoteRemoval;
        window.closeRemoveVoteConfirm();
        if (pollVoteRequests.has(messageId)) return;
        const msg = messages.find(m => m.id === messageId);
        if (!msg) return;
        pollVoteRequests.add(messageId);
        try {
            if (msg.poll_data?._encrypted) {
                await castEncryptedPollVote(msg, null);
                return;
            }
            const { data, error } = await sb.rpc('cast_chat_poll_vote', {
                p_message_id: messageId,
                p_option_index: null
            });
            if (error) throw error;
            const latest = messages.find(m => m.id === messageId);
            if (latest && data?.poll_data) {
                latest.poll_data = data.poll_data;
            }
            pollVotesByMessage.delete(messageId);
            renderMessages();
        } catch (err) {
            console.error('Remove poll vote failed:', err);
            showToast(err?.message || 'Failed to remove vote', 'r');
        } finally {
            pollVoteRequests.delete(messageId);
        }
    };


    async function castEncryptedPollVote(msg, optionIndex) {
        const decoded = await sendEncryptedContent(msg.conversation_id, {
            fu: 2, kind: 'poll_vote', caption: '', replyTo: null,
            pollVote: { pollId: msg.id, optionIndex }
        });
        if (!messages.some(m => m.id === decoded.id)) messages.push(decoded);
        applyEncryptedPollVotes();
        renderMessages();
    }
    window.handlePollOptionClick = async function(messageId, optionIdx) {
        const msg = messages.find(m => m.id === messageId);
        if (!msg || pollVoteRequests.has(messageId)) return;
        const poll = typeof msg.poll_data === 'string'
            ? JSON.parse(msg.poll_data)
            : msg.poll_data;
        if (!poll || !Array.isArray(poll.options)) return;
        if (
            pollVotesByMessage.has(messageId) &&
            pollVotesByMessage.get(messageId) === optionIdx
        ) {
            openRemoveVoteConfirm(messageId, optionIdx);
            return;
        }
        pollVoteRequests.add(messageId);
        try {
            if (poll._encrypted) {
                await castEncryptedPollVote(msg, optionIdx);
                return;
            }
            const { data, error } = await sb.rpc('cast_chat_poll_vote', {
                p_message_id: messageId,
                p_option_index: optionIdx
            });
            if (error) throw error;
            const latest = messages.find(m => m.id === messageId);
            if (latest && data?.poll_data) {
                latest.poll_data = data.poll_data;
            }
            if (data?.user_vote === null || data?.user_vote === undefined) {
                pollVotesByMessage.delete(messageId);
            } else {
                pollVotesByMessage.set(messageId, data.user_vote);
            }
            renderMessages();
        } catch (err) {
            console.error('Poll vote failed:', err);
            showToast(err?.message || 'Failed to vote', 'r');
        } finally {
            pollVoteRequests.delete(messageId);
        }
    };

    let forwardTargetMsgId = null;
    let forwardSelected = new Set();

    window.forwardMessage = function(msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (msg && msg.metadata && msg.metadata.view_once) {
            showToast(window.fuT('View-once media cannot be forwarded'), 'o');
            return;
        }
        openForwardModal(msgId);
    };

    function openForwardModal(msgId) {
        forwardTargetMsgId = msgId;
        forwardSelected.clear();
        let modal = document.getElementById('fuForwardModal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'fuForwardModal';
            modal.className = 'fu-screen';
            document.body.appendChild(modal);
        }
        modal.innerHTML = `
                    <div class="fu-screen-header">
                        <button onclick="closeForwardModal()"><i class="ri-arrow-left-line"></i></button>
                        <h3>Forward to…</h3>
                    </div>
                    <div class="fs-search" style="padding:12px 16px 6px;">
                        <input type="text" id="forwardSearchInput" placeholder="Search conversations..." oninput="filterForwardList(this.value)">
                    </div>
                    <div class="fu-body" id="forwardListBody" style="padding-bottom:90px;"></div>
                    <div style="position:fixed;left:0;right:0;bottom:0;padding:12px 16px max(12px,env(safe-area-inset-bottom,0px));background:var(--bg2);border-top:1px solid var(--brd);">
                        <button class="create-poll" id="forwardSendBtn" style="width:100%;padding:13px;border-radius:14px;border:none;background:var(--p);color:#fff;font-weight:700;cursor:pointer;opacity:.5;" disabled onclick="submitForward()">Send (0)</button>
                    </div>
                `;
        renderForwardList(conversations);
        requestAnimationFrame(() => modal.classList.add('open'));
    }

    function forwardRowName(c) {
        return c.is_note ? (c.note_name || 'My Note') : (c.is_group ? (c.group_name || 'Group') : getDisplayName(c
            .otherUser || {}));
    }

    function forwardRowAvatar(c) {
        return c.is_note ? (c.note_avatar || DEFAULT_AVATAR) : (c.is_group ? (c.group_avatar || DEFAULT_GROUP_AVATAR) :
            getAvatar(c.otherUser || {}));
    }

    function renderForwardList(list) {
        const body = document.getElementById('forwardListBody');
        if (!list.length) { body.innerHTML =
            `<div class="fu-empty-tab">No conversations found.</div>`; return; }
        body.innerHTML = list.map(c => {
            const checked = forwardSelected.has(c.id);
            return `
                        <div class="u-row" style="cursor:pointer;" onclick="toggleForwardTarget('${c.id}')">
                            <img class="u-av" src="${forwardRowAvatar(c)}" ${avatarErrAttr()}>
                            <div class="u-info"><div class="u-name">${escapeHtml(forwardRowName(c))}</div></div>
                            <div style="width:22px;height:22px;border-radius:50%;border:2px solid ${checked ? 'var(--p)' : 'var(--brd)'};background:${checked ? 'var(--p)' : 'transparent'};display:flex;align-items:center;justify-content:center;flex-shrink:0;">
                                ${checked ? '<svg viewBox="0 0 24 24" style="width:13px;height:13px;stroke:#fff;fill:none;stroke-width:3;"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
                            </div>
                        </div>`;
        }).join('');
    }

    window.filterForwardList = function(q) {
        q = q.toLowerCase().trim();
        const filtered = !q ? conversations : conversations.filter(c => forwardRowName(c).toLowerCase().includes(q));
        renderForwardList(filtered);
    };

    window.toggleForwardTarget = function(convId) {
        if (forwardSelected.has(convId)) forwardSelected.delete(convId);
        else forwardSelected.add(convId);
        renderForwardList(conversations);
        const btn = document.getElementById('forwardSendBtn');
        btn.textContent = `Send (${forwardSelected.size})`;
        btn.disabled = forwardSelected.size === 0;
        btn.style.opacity = forwardSelected.size === 0 ? '.5' : '1';
    };

    window.closeForwardModal = function() {
        const modal = document.getElementById('fuForwardModal');
        if (modal) modal.classList.remove('open');
        forwardTargetMsgId = null;
        forwardSelected.clear();
    };

    window.submitForward = async function() {
        const msg = messages.find(m => m.id === forwardTargetMsgId);
        const targets = Array.from(forwardSelected);
        closeForwardModal();
        if (!msg || !targets.length) return;
        try {
            if (msg.metadata && msg.metadata.view_once) {
                showToast('View-once messages cannot be forwarded', 'o');
                return;
            }
            // Text forwards go through the normal send funnel per target, so a
            // 1:1 or group destination gets a freshly encrypted copy and decrypted
            // source text is never written back as plaintext there.
            if (msg.message_type === 'text' && msg.text && !msg.decryption_error) {
                for (const convId of targets)
                    await sendMessageToConv(msg.text, 'text', null, null, null, null, null, null, convId);
                await Promise.all(targets.map(id => sb.from('conversations').update({ updated_at: new Date()
                        .toISOString() }).eq('id', id)));
                showToast(`Forwarded to ${targets.length} chat${targets.length > 1 ? 's' : ''}`, 'g');
                return;
            }
            // Encrypted media/poll forward: reuse the ciphertext blobs and
            // re-wrap the descriptor content for each target conversation.
            // Legacy plaintext forwarded into a private chat is downloaded
            // and encrypted first; it is never copied as plaintext there.
            if (targets.some(id => isPrivateTextConversation(id)) &&
                ['media','image','video','voice','document','poll'].includes(msg.message_type) &&
                !msg.decryption_error) {
                for (const convId of targets) {
                    if (!isPrivateTextConversation(convId)) {
                        await sendMessageToConv(msg.text || '', msg.message_type,
                            msg._encryptedContent ? null : msg.media_url, null,
                            msg.message_type === 'poll' ? msg.poll_data : null,
                            msg._encryptedContent ? null : msg.media_urls,
                            msg.voice_duration || null,
                            msg._encryptedContent ? null : msg.metadata, convId);
                        continue;
                    }
                    let content = msg._encryptedContent
                        ? { ...msg._encryptedContent, replyTo: null }
                        : null;
                    if (!content && msg.message_type === 'poll' && msg.poll_data) {
                        const poll = typeof msg.poll_data === 'string'
                            ? JSON.parse(msg.poll_data) : msg.poll_data;
                        content = { fu: 2, kind: 'poll', caption: '', replyTo: null,
                            poll: { question: poll.question,
                                options: poll.options.map(o => typeof o === 'string' ? o : o.text),
                                expiresAt: poll.expiresAt || null } };
                    }
                    if (!content) {
                        const sources = msg.metadata?.media_items?.length
                            ? msg.metadata.media_items.map(item => ({ url: item.url, type: item.type, name: item.name }))
                            : (msg.media_urls?.length ? msg.media_urls : [msg.media_url])
                                .filter(Boolean).map(url => ({ url,
                                    type: msg.message_type === 'voice' ? 'audio' : msg.message_type,
                                    name: msg.metadata?.name || '' }));
                        const items = [];
                        for (const source of sources) {
                            const response = await fetch(source.url);
                            if (!response.ok) throw new Error('Forward download failed');
                            const blob = await response.blob();
                            items.push(await uploadEncryptedFile(
                                new File([blob], source.name || 'file', { type: blob.type }),
                                source.type));
                        }
                        content = { fu: 2, kind: msg.message_type, caption: msg.text || '',
                            replyTo: null, items,
                            ...(msg.message_type === 'voice'
                                ? { voiceDuration: msg.voice_duration || 0 } : {}) };
                    }
                    await sendEncryptedContent(convId, content);
                }
                await Promise.all(targets.map(id => sb.from('conversations').update({ updated_at: new Date()
                        .toISOString() }).eq('id', id)));
                showToast(`Forwarded to ${targets.length} chat${targets.length > 1 ? 's' : ''}`, 'g');
                return;
            }
            const rows = targets.map(convId => ({
                conversation_id: convId,
                sender_id: currentUserId,
                text: msg.text || '',
                message_type: msg.message_type,
                media_url: msg.media_url || null,
                media_urls: msg.media_urls || null,
                ...(msg.metadata ? { metadata: msg.metadata } : {}),
                poll_data: null,
            }));
            const { error } = await sb.from('messages').insert(rows);
            if (error) throw error;
            await Promise.all(targets.map(id => sb.from('conversations').update({ updated_at: new Date()
                    .toISOString() }).eq('id', id)));
            showToast(`Forwarded to ${targets.length} chat${targets.length > 1 ? 's' : ''}`, 'g');
        } catch (err) { showToast(window.fuT('Failed to forward'), 'r'); }
    };

    let msgSheetTarget = null;

    // ═══ B6: action sheet with Save toggle + Star ═══
    function openMessageActionSheet(msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (!msg) return;
        msgSheetTarget = msgId;
        const isOwner = msg.sender_id === currentUserId;
        const myReaction = (msg.message_reactions || []).find(r => r.user_id === currentUserId);
        const canEdit = isOwner && msg.message_type === 'text' && !msg.metadata?.view_once && !msg.decryption_error &&
            (Date.now() - new Date(msg.created_at).getTime()) < 3600000;
        const conv = currentConv();
        const isPinned = conv && conv.pinned_message_id === msgId;
        const isViewOnce = !!(msg.metadata && msg.metadata.view_once);
        const saveItems = isViewOnce ? [] : messageSaveItems(msg);
        const canSave = saveItems.length > 0;
        const alreadySaved = canSave && saveItems.every(i => isSaved(i.kind, i.url));
        const starred = isStarred(msgId);

        let sheet = document.getElementById('fuMsgActionSheet');
        if (!sheet) {
            sheet = document.createElement('div');
            sheet.id = 'fuMsgActionSheet';
            sheet.className = 'fu-action-sheet-backdrop';
            document.body.appendChild(sheet);
        }
        const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🤗'];
        sheet.innerHTML = `
                    <div class="fu-action-sheet-backdrop-inner" onclick="closeMessageActionSheet()"></div>
                    <div class="fu-action-sheet">
                        ${isViewOnce ? '' : `<div class="fu-action-sheet-reactions">
                            ${REACTIONS.map(r => `<span class="reaction-emoji ${myReaction && myReaction.emoji === r ? 'active' : ''}" onclick="addReaction('${msgId}', '${r}'); closeMessageActionSheet();">${r}</span>`).join('')}
                        </div>`}
                        <div class="fu-action-sheet-list">
                            ${canEdit ? `<button class="fu-sheet-item" onclick="editMessage('${msgId}');closeMessageActionSheet();">
                                <svg viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                                Edit
                            </button>` : ''}
                            ${isViewOnce ? '' : `<button class="fu-sheet-item" onclick="replyToMessage('${msgId}');closeMessageActionSheet();">
                                <svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
                                Reply
                            </button>`}
                            <button class="fu-sheet-item" onclick="forwardMessage('${msgId}');closeMessageActionSheet();">
                                <svg viewBox="0 0 24 24"><polyline points="15 17 20 12 15 7"/><path d="M4 18v-2a4 4 0 0 1 4-4h12"/></svg>
                                Forward
                            </button>
                            ${canSave ? `<button class="fu-sheet-item" onclick="saveMessageToChat('${msgId}');closeMessageActionSheet();">
                                <svg viewBox="0 0 24 24"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
                                ${alreadySaved ? 'Remove from saved' : 'Save'}
                            </button>` : ''}
                            ${isViewOnce ? '' : `<button class="fu-sheet-item" onclick="toggleStarMessage('${msgId}');closeMessageActionSheet();">
                                <svg viewBox="0 0 24 24"><polygon points="12 2 15.1 8.6 22 9.3 16.8 14 18.2 21 12 17.5 5.8 21 7.2 14 2 9.3 8.9 8.6 12 2"/></svg>
                                ${starred ? 'Unstar' : 'Star'}
                            </button>`}
                            <button class="fu-sheet-item" onclick="togglePinMessage('${msgId}');closeMessageActionSheet();">
                                <svg viewBox="0 0 24 24"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14l-1.4-5.6a2 2 0 0 0-.6-1L15 8V4h1a1 1 0 0 0 0-2H8a1 1 0 0 0 0-2h1v4l-2 2.4a2 2 0 0 0-.6 1L5 17z"/></svg>
                                ${isPinned ? 'Unpin Message' : 'Pin Message'}
                            </button>
                            ${msg.text && !isViewOnce ? `<button class="fu-sheet-item" onclick="copyMessage('${msgId}');closeMessageActionSheet();">
                                <svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                                Copy
                            </button>` : ''}
                            ${isOwner ? `<button class="fu-sheet-item danger" onclick="deleteMessage('${msgId}', 'everyone');closeMessageActionSheet();">
                                <svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                                Delete for Everyone
                            </button>` : ''}
                            <button class="fu-sheet-item danger" onclick="deleteMessage('${msgId}', 'me');closeMessageActionSheet();">
                                <svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                                Delete for Me
                            </button>
                        </div>
                    </div>
                `;
        requestAnimationFrame(() => sheet.classList.add('open'));
    }
    // ═══ end B6 ═══

    window.closeMessageActionSheet = function() {
        const sheet = document.getElementById('fuMsgActionSheet');
        if (sheet) sheet.classList.remove('open');
        msgSheetTarget = null;
    };

    window.openContextMenu = function(event, msgId) {
        event.preventDefault();
        openMessageActionSheet(msgId);
    };

    window.replyToMessage = function(msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (!msg) return;
        if (msg.metadata && msg.metadata.view_once) { showToast('You can\'t reply to view-once media', 'o'); return; }
        replyTargetMessage = msg;
        renderReplyPreviewBar();
        const inp = document.getElementById('messageInput');
        if (inp) inp.focus();
    };

    window.cancelReplyPreview = function() {
        replyTargetMessage = null;
        const bar = document.getElementById('replyPreviewBar');
        if (bar) bar.remove();
        const inp = document.getElementById('messageInput');
        if (inp) inp.placeholder = 'Type a message...';
    };

    function renderReplyPreviewBar() {
        let bar = document.getElementById('replyPreviewBar');
        if (!replyTargetMessage) { if (bar) bar.remove(); return; }
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'replyPreviewBar';
            bar.className = 'reply-bar';
            messageInputArea.parentElement.insertBefore(bar, messageInputArea);
        }
        const m = replyTargetMessage;
        const info = replyPreviewInfo(m);
        bar.innerHTML =
            '<div class="rp-body"><div class="rp-who">' + escapeHtml(resolveMsgSenderName(m.sender_id)) + '</div>' +
            '<div class="rp-text">' + escapeHtml(info.label) + '</div></div>' +
            replyThumbHtml(info) +
            '<button type="button" class="rp-x" onclick="cancelReplyPreview()" aria-label="Cancel reply"><svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" fill="none" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>';
    }

    window.copyMessage = function(msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (msg && msg.text) {
            navigator.clipboard.writeText(msg.text).then(() => showToast(window.fuT('Copied to clipboard'), 'g')).catch(() =>
            {});
        }
    };

    let editingMessageId = null;

    window.editMessage = function(msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (!msg) return;
        editingMessageId = msgId;
        const input = document.getElementById('messageInput');
        input.value = msg.text || '';
        input.dispatchEvent(new Event('input'));
        input.focus();
        showToast(window.fuT('Editing message — tap send to save'), 'p');
    };

    // ═══ B3: deleteMessage via SaaS confirm, returns true only if actually deleted ═══
    window.deleteMessage = async function(msgId, scope) {
        const msg = messages.find(m => m.id === msgId);
        if (!msg) return false;

        if (scope === 'everyone') {
            if (msg.sender_id !== currentUserId) return false;
            const ok = await window.fuConfirm({
                icon: 'trash',
                title: 'Delete for everyone?',
                message: 'This message will be removed for everyone in this chat. This can’t be undone.',
                confirmText: 'Delete for everyone',
                danger: true
            });
            if (!ok) return false;
            const { error } = await sb.from('messages').delete().eq('id', msgId);
            if (error) { showToast(window.fuT('Failed to delete'), 'r'); return false; }
            messages = messages.filter(m => m.id !== msgId);
            renderMessages();
            showToast(window.fuT('Deleted for everyone'), 'g');
            return true;
        }

        const ok = await window.fuConfirm({
            icon: 'trash',
            title: 'Delete for you?',
            message: 'This message will be removed from your chat only.',
            confirmText: 'Delete for me',
            danger: true
        });
        if (!ok) return false;
        const deletedFor = Array.from(new Set([...(msg.deleted_for || []), currentUserId]));
        const { error } = await sb.from('messages').update({ deleted_for: deletedFor }).eq('id', msgId);
        if (error) { showToast(window.fuT('Failed to delete'), 'r'); return false; }
        msg.deleted_for = deletedFor;
        messages = messages.filter(m => !(m.deleted_for || []).includes(currentUserId));
        renderMessages();
        showToast(window.fuT('Deleted for you'), 'g');
        return true;
    };

    window.deleteFromDocViewer = async function(msgId) {
        const done = await window.deleteMessage(msgId, 'everyone');
        if (done) window.closeDocViewer();
    };

    window.lbDeleteCurrent = async function() {
        if (!lbMsgId) return;
        const done = await deleteMessage(lbMsgId, 'everyone');   // viewer stays open if cancelled
        if (done) closeLightbox();
    };
    // ═══ end B3 ═══

    window.addReaction = async function(msgId, emoji, mediaIndex) {
        const msg = messages.find(m => m.id === msgId);
        if (!msg) return;
        const idxKey = (mediaIndex === undefined || mediaIndex === null) ? null : mediaIndex;
        const existing = (msg.message_reactions || []).find(r =>
            r.user_id === currentUserId && (r.media_index ?? null) === idxKey);
        try {
            if (existing && existing.emoji === emoji) {
                let q = sb.from('message_reactions').delete()
                    .eq('message_id', msgId).eq('user_id', currentUserId);
                q = idxKey === null ? q.is('media_index', null) : q.eq('media_index', idxKey);
                const { error } = await q;
                if (error) throw error;
            } else if (existing) {
                let q = sb.from('message_reactions').update({ emoji })
                    .eq('message_id', msgId).eq('user_id', currentUserId);
                q = idxKey === null ? q.is('media_index', null) : q.eq('media_index', idxKey);
                const { error } = await q;
                if (error) throw error;
            } else {
                const { error } = await sb.from('message_reactions')
                    .insert({ message_id: msgId, user_id: currentUserId, emoji: emoji, media_index: idxKey });
                if (error) throw error;
            }
            await loadMessages(selectedConversationId);
        } catch (err) { showToast(window.fuT('Failed to react'), 'r'); }
    };

    let lpTimer = null;
    let lpTarget = null;
    let swipeBubble = null;
    let swipeStartX = null;
    let swipeMsgId = null;
    let swipeIcon = null;

    function ensureSwipeIcon() {
        if (swipeIcon) return swipeIcon;
        swipeIcon = document.createElement('div');
        swipeIcon.className = 'swipe-reply-icon';
        swipeIcon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
        document.body.appendChild(swipeIcon);
        return swipeIcon;
    }

    function handleGlobalTouchStart(e) {
        const bubble = e.target.closest('.message-bubble, .message-bubble-emoji-outer');
        if (!bubble) return;
        lpTarget = bubble.dataset.msgId;
        swipeBubble = bubble;
        swipeStartX = e.touches[0].clientX;
        swipeMsgId = bubble.dataset.msgId;
        lpTimer = setTimeout(() => {
            if (navigator.vibrate) navigator.vibrate(12);
            openMessageActionSheet(lpTarget);
            swipeBubble = null;
        }, 650);
    }

    function handleGlobalTouchMove(e) {
        if (!swipeBubble) return;
        const dx = e.touches[0].clientX - swipeStartX;
        if (dx > 8) clearTimeout(lpTimer);
        if (dx > 0 && dx < 90) {
            swipeBubble.style.transition = 'none';
            swipeBubble.style.transform = `translateX(${dx}px)`;
            const icon = ensureSwipeIcon();
            const rect = swipeBubble.getBoundingClientRect();
            const pct = Math.min(1, dx / 55);
            icon.style.opacity = pct;
            icon.style.transform = `scale(${0.5 + pct * 0.5})`;
            icon.style.top = (rect.top + rect.height / 2 - 17) + 'px';
            icon.style.left = (rect.left - 40) + 'px';
        }
    }

    function handleGlobalTouchEnd() {
        clearTimeout(lpTimer);
        if (swipeIcon) { swipeIcon.style.opacity = '0'; swipeIcon.style.transform = 'scale(.5)'; }
        if (!swipeBubble) return;
        const match = swipeBubble.style.transform.match(/-?\d+(\.\d+)?/);
        const dx = match ? parseFloat(match[0]) : 0;
        swipeBubble.style.transition = 'transform .2s ease';
        swipeBubble.style.transform = 'translateX(0)';
        if (dx > 55 && swipeMsgId) {
            if (navigator.vibrate) navigator.vibrate(8);
            replyToMessage(swipeMsgId);
        }
        swipeBubble = null;
        swipeStartX = null;
        swipeMsgId = null;
    }

    window.openConvActionSheet = function(convId) {
        const conv = conversations.find(c => c.id === convId);
        if (!conv) return;
        const isPinned = (conv.pinned_by || []).includes(currentUserId);
        let sheet = document.getElementById('fuConvActionSheet');
        if (!sheet) {
            sheet = document.createElement('div');
            sheet.id = 'fuConvActionSheet';
            sheet.className = 'fu-action-sheet-backdrop';
            document.body.appendChild(sheet);
        }
        sheet.innerHTML = `
            <div class="fu-action-sheet-backdrop-inner" onclick="closeConvActionSheet()"></div>
            <div class="fu-action-sheet">
                <div class="fu-action-sheet-list">
                    <button class="fu-sheet-item" onclick="closeConvActionSheet();togglePinConversation('${convId}')">
                        <svg viewBox="0 0 24 24"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14l-1.4-5.6a2 2 0 0 0-.6-1L15 8V4h1a1 1 0 0 0 0-2H8a1 1 0 0 0 0-2h1v4l-2 2.4a2 2 0 0 0-.6 1L5 17z"/></svg>
                        ${isPinned ? 'Unpin chat' : 'Pin chat'}
                    </button>
                    <button class="fu-sheet-item" onclick="closeConvActionSheet();archiveConversation('${convId}')">
                        <svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="14" y2="11"/></svg>
                        Archive chat
                    </button>
                    <button class="fu-sheet-item danger" onclick="closeConvActionSheet();confirmDeleteConversation('${convId}')">
                        <svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                        Delete chat
                    </button>
                </div>
            </div>
        `;
        requestAnimationFrame(() => sheet.classList.add('open'));
    };

    window.closeConvActionSheet = function() {
        const sheet = document.getElementById('fuConvActionSheet');
        if (sheet) sheet.classList.remove('open');
    };

    window.togglePinConversation = async function(convId) {
        const conv = conversations.find(c => c.id === convId);
        if (!conv) return;
        let list = new Set(conv.pinned_by || []);
        const nowPinned = !list.has(currentUserId);
        if (nowPinned) list.add(currentUserId);
        else list.delete(currentUserId);
        const arr = Array.from(list);
        const { error } = await sb.from('conversations').update({ pinned_by: arr }).eq('id', convId);
        if (error) { showToast(window.fuT('Failed to pin'), 'r'); return; }
        conv.pinned_by = arr;
        renderConversations(convSearch.value);
        showToast(nowPinned ? 'Chat pinned' : 'Chat unpinned', 'g');
    };

    window.archiveConversation = async function(convId) {
        const conv = conversations.find(c => c.id === convId);
        if (!conv) return;
        const arr = Array.from(new Set([
            ...(conv.archived_by || []),
            currentUserId
        ]));
        const { error } = await sb
            .from('conversations')
            .update({ archived_by: arr })
            .eq('id', convId);
        if (error) {
            showToast(window.fuT('Failed to archive'), 'r');
            return;
        }
        conv.archived_by = arr;
        if (selectedConversationId === convId) {
            closeChatView();
        }
        renderConversations(convSearch.value);
        archivedRowShown = false;
        showToast(window.fuT('Chat archived'), 'g');
    };

    // ═══ B3: confirmDeleteConversation uses SaaS modal ═══
    window.confirmDeleteConversation = async function(convId) {
        const conv = conversations.find(c => c.id === convId);
        if (!conv) return;
        const ok = await window.fuConfirm({
            icon: 'trash', title: 'Delete this chat?',
            message: 'This only removes the chat from your list. Other people aren’t affected.',
            confirmText: 'Delete chat', danger: true
        });
        if (ok) deleteConversationForMe(convId);
    };
    // ═══ end B3 ═══

    async function deleteConversationForMe(convId) {
        const conv = conversations.find(c => c.id === convId);
        if (!conv) return;
        const hidden = Array.from(new Set([...(conv.hidden_by || []), currentUserId]));
        const { error } = await sb.from('conversations').update({ hidden_by: hidden }).eq('id', convId);
        if (error) { showToast(window.fuT('Failed to delete chat'), 'r'); return; }
        conversations = conversations.filter(c => c.id !== convId);
        if (selectedConversationId === convId) closeChatView();
        renderConversations(convSearch.value);
        showToast(window.fuT('Chat deleted'), 'g');
    }

    convList.addEventListener('touchstart', function(e) {
        if (convList.scrollTop <= 0) clPullStartY = e.touches[0].clientY;
    }, { passive: true });

    convList.addEventListener('touchmove', function(e) {
        if (clPullStartY === null) return;
        const dy = e.touches[0].clientY - clPullStartY;
        if (dy > 0 && convList.scrollTop <= 0) {
            clPullActive = true;
            const indicator = document.getElementById('archivePullIndicator');
            if (indicator) {
                indicator.style.height = Math.min(dy, 90) + 'px';
                indicator.classList.toggle('ready', dy > CL_PULL_THRESHOLD);
            }
        }
    }, { passive: true });

    convList.addEventListener('touchend', function() {
        const indicator = document.getElementById('archivePullIndicator');
        if (clPullActive && indicator && indicator.classList.contains('ready')) {
            if (navigator.vibrate) navigator.vibrate(10);
            if (chatTab === 'requests') openIgnoredChatsScreen();
            else insertArchivedRow();
        }
        if (indicator) { indicator.style.height = '0px';
            indicator.classList.remove('ready'); }
        clPullStartY = null;
        clPullActive = false;
    });

    window.openIgnoredChatsScreen = function() {
        const ignored = conversations.filter(isIgnoredRequest);
        let modal = document.getElementById('fuIgnoredModal');
        if (!modal) { modal = document.createElement('div'); modal.id = 'fuIgnoredModal'; modal.className = 'fu-screen'; document.body.appendChild(modal); }
        // Delegate row activation in capture phase: taps on any nested row content
        // reliably open the conversation, including on mobile Safari.
        if (!modal.dataset.ignoredRowEventsBound) {
            modal.addEventListener('click', function(e) {
                const row = e.target.closest('[data-ignored-conversation-id]');
                if (!row || !modal.contains(row)) return;
                e.preventDefault();
                e.stopPropagation();
                window.openIgnoredConversation(row.dataset.ignoredConversationId);
            }, true);
            modal.addEventListener('keydown', function(e) {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                const row = e.target.closest('[data-ignored-conversation-id]');
                if (!row || !modal.contains(row)) return;
                e.preventDefault();
                window.openIgnoredConversation(row.dataset.ignoredConversationId);
            });
            modal.dataset.ignoredRowEventsBound = '1';
        }
        const listHtml = ignored.map(c => {
            const other = c.otherUser || {};
            const name = c.is_group ? (c.group_name || 'Group') : (other.display_name || other.username || 'User');
            const avatar = c.is_group ? (c.group_avatar || DEFAULT_GROUP_AVATAR) : getAvatar(other);
            const last = c.lastMessage;
            const preview = last ? (last.sender_id === currentUserId ? 'You: ' : '') + (last.text || mediaLabel(last.message_type)) : 'No messages yet';
            const time = c.lastMessageTime ? formatDate(c.lastMessageTime) : '';
            return '<div class="conv-swipe-wrap"><div class="conv-item" role="button" tabindex="0" data-ignored-conversation-id="' + escapeHtml(c.id) + '" style="cursor:pointer;touch-action:manipulation"><div class="av ' + (c.is_group ? 'av-group' : '') + '"><img src="' + avatar + '" alt="' + escapeHtml(name) + '" ' + avatarErrAttr() + '></div><div class="conv-info"><div class="conv-name">' + escapeHtml(name) + '</div><div class="conv-last-msg">' + escapeHtml(preview) + '</div></div><div class="conv-time-row"><div class="conv-time">' + escapeHtml(time) + '</div><span class="conv-more-btn" title="Ignored"><i class="ri-forbid-2-line"></i></span></div></div></div>';
        }).join('');
        modal.innerHTML = '<div class="fu-screen-header"><button onclick="closeIgnoredModal()"><i class="ri-arrow-left-line"></i></button><h3>Ignored Chats</h3></div><div class="fu-body">' + (listHtml || '<div class="fu-empty-tab">No ignored chats.</div>') + '</div>';
        document.body.classList.add('modal-lock');
        requestAnimationFrame(() => modal.classList.add('open'));
    };

    window.openIgnoredConversation = async function(convId) {
        const conv = conversations.find(c => c.id === convId && isIgnoredRequest(c));
        if (!conv) {
            console.warn('Ignored conversation is no longer available:', convId);
            return;
        }
        returnToIgnoredAfterChat = true;
        closeIgnoredModal();
        await window.selectConversation(conv.id);
    };

    window.closeIgnoredModal = function() {
        const modal = document.getElementById('fuIgnoredModal');
        if (modal) modal.classList.remove('open');
        document.body.classList.remove('modal-lock');
    };
    async function insertArchivedRow() {
        if (archivedRowShown) { openArchivedChatsScreen(); return; }
        archivedRowShown = true;
        const archivedCount = conversations.filter(c => (c.archived_by || []).includes(currentUserId)).length;
        const row = document.createElement('div');
        row.className = 'archived-inline-row';
        row.onclick = openArchivedChatsScreen;
        row.innerHTML = `
            <div class="archived-inline-ico"><i class="ri-archive-line"></i></div>
            <span>Archived</span>
            <span class="archived-inline-count">${archivedCount}</span>
        `;
        convList.prepend(row);
    }

    window.openArchivedChatsScreen = async function() {
        const archived = conversations.filter(c =>
            (c.archived_by || []).includes(currentUserId)
        );
        let modal = document.getElementById('fuArchivedModal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'fuArchivedModal';
            modal.className = 'fu-screen';
            document.body.appendChild(modal);
        }
        const listHtml = archived.map(c => {
            const other = c.otherUser || {};
            const name = c.is_note
                ? (c.note_name || 'My Note')
                : c.is_group
                    ? (c.group_name || 'Group')
                    : (other.display_name || other.username || 'User');
            const avatar = c.is_note
                ? (c.note_avatar || DEFAULT_AVATAR)
                : c.is_group
                    ? (c.group_avatar || DEFAULT_GROUP_AVATAR)
                    : getAvatar(other);
            const last = c.lastMessage;
            let preview = 'No messages yet';
            if (last) {
                const prefix = last.sender_id === currentUserId ? 'You: ' : '';
                const viewOnce = last.metadata && last.metadata.view_once ? '🔒 ' : '';
                preview = prefix + viewOnce +
                    ((last.encryption_version === 1 || last.encryption_version === 2) ? '🔒 Encrypted message' :
                        (last.text || mediaLabel(last.message_type)));
            }
            const time = c.lastMessageTime
                ? formatDate(c.lastMessageTime)
                : '';
            return `
                <div class="conv-swipe-wrap">
                    <div class="conv-item"
                         style="cursor:pointer;"
                         onclick="openArchivedConversation('${c.id}')">
                        <div class="av">
                            <img src="${avatar}"
                                 alt="${escapeHtml(name)}"
                                 ${avatarErrAttr()}>
                        </div>
                        <div class="conv-info">
                            <div class="conv-name">${escapeHtml(name)}</div>
                            <div class="conv-last-msg">
                                <span>${escapeHtml(preview)}</span>
                            </div>
                        </div>
                        <div class="conv-time-row">
                            <div class="conv-time">${escapeHtml(time)}</div>
                            <button type="button"
                                    class="conv-more-btn"
                                    title="Unarchive chat"
                                    onclick="event.stopPropagation();unarchiveConversation('${c.id}')">
                                <i class="ri-inbox-unarchive-line"></i>
                            </button>
                        </div>
                    </div>
                </div>
            `;
        }).join('');
        modal.innerHTML = `
            <div class="fu-screen-header">
                <button onclick="closeArchivedModal()">
                    <i class="ri-arrow-left-line"></i>
                </button>
                <h3>Archived Chats</h3>
            </div>
            <div class="fu-body">
                ${listHtml || '<div class="fu-empty-tab">No archived chats.</div>'}
            </div>
        `;
        document.body.classList.add('modal-lock');
        requestAnimationFrame(() => {
            modal.classList.add('open');
            const list = modal.querySelector('.fu-body');
            if (!list) return;
            // A separate 3D treatment for Archive; never reorder or overlap rows.
            const updateArchived3D = () => {
                if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
                const half = Math.max(list.clientHeight / 2, 1);
                list.querySelectorAll('.conv-swipe-wrap').forEach(row => {
                    const y = row.offsetTop - list.offsetTop - list.scrollTop + row.offsetHeight / 2;
                    const t = Math.max(-1, Math.min(1, (y - half) / half));
                    const depth = Math.abs(t);
                    row.style.setProperty('--rx', (-t * 8).toFixed(2) + 'deg');
                    row.style.setProperty('--tz', (-depth * 18).toFixed(1) + 'px');
                    row.style.setProperty('--sc', (1 - depth * .018).toFixed(3));
                    row.style.setProperty('--op', String(1 - depth * .08));
                });
            };
            list.addEventListener('scroll', () => requestAnimationFrame(updateArchived3D), { passive:true, once:false });
            updateArchived3D();
        });
    };

    // ═══ CHANGE 1b ═══
    window.openArchivedConversation = async function(convId) {
        const conv = conversations.find(c =>
            c.id === convId &&
            (c.archived_by || []).includes(currentUserId)
        );
        if (!conv) {
            showToast(window.fuT('Conversation not found. Refresh and try again.'), 'r');
            return;
        }
        returnToArchivedAfterChat = true;
        closeArchivedModal();
        await selectConversation(convId);
    };

    window.closeArchivedModal = function() {
        const modal = document.getElementById('fuArchivedModal');
        if (modal) { modal.classList.remove('open');
            document.body.classList.remove('modal-lock'); }
    };

    window.unarchiveConversation = async function(convId) {
        const conv = conversations.find(c => c.id === convId);
        if (!conv) {
            showToast(window.fuT('Conversation not found. Refresh and try again.'), 'r');
            return;
        }
        const arr = (conv.archived_by || []).filter(
            id => id !== currentUserId
        );
        const { error } = await sb
            .from('conversations')
            .update({ archived_by: arr })
            .eq('id', convId);
        if (error) {
            showToast(window.fuT('Failed to unarchive'), 'r');
            return;
        }
        conv.archived_by = arr;
        closeArchivedModal();
        archivedRowShown = false;
        renderConversations(convSearch.value);
        showToast(window.fuT('Chat unarchived'), 'g');
    };

    window.sendMessage = async function() {
        const convId = selectedConversationId;
        if (isBlockedConversation || !canSendMessages) return;
        const composer = refreshComposerElements();
        const input = composer.input;
        if (!input || input.disabled) return;
        const text = input.value.trim();
        if (!text) return;

        if (editingMessageId) {
            const id = editingMessageId;
            editingMessageId = null;
            try {
                let editPayload = { text: text, edited_at: new Date().toISOString() };
                if (isPrivateTextConversation(convId)) {
                    const security = await privateTextApi();
                    const original = messages.find(m => m.id === id);
                    const encrypted = await security.encrypt({
                        sb, userId: currentUserId, conversationId: convId,
                        messageId: id, plaintext: text,
                        replyTo: original?.reply_to || null
                    });
                    const { peerHasDevice, ...encryptedRow } = encrypted;
                    editPayload = { text: null, reply_to: null, metadata: {},
                        link_previews: null, media_url: null, media_urls: null,
                        poll_data: null, voice_duration: null,
                        ...encryptedRow, edited_at: editPayload.edited_at };
                }
                const { error } = await sb.from('messages').update(editPayload).eq('id', id);
                if (error) throw error;
                input.value = '';
                input.dispatchEvent(new Event('input'));
                await loadMessages(convId);
                showToast(window.fuT('Message edited'), 'g');
            } catch (err) {
                // Keep the edited text in the composer and stay in edit mode.
                editingMessageId = id;
                maybeShowDeviceApprovalSheet(err);
                showToast(window.fuT('Failed to edit message'), 'r');
            }
            return;
        }

        const replyTo = replyTargetMessage ? replyTargetMessage.id : null;
        input.value = '';
        input.style.height = 'auto';
        collapseComposer();
        const btn = document.getElementById('sendBtn');
        if (btn) btn.classList.remove('visible');
        const mic = document.getElementById('micBtn');
        if (mic) mic.classList.add('visible');
        replyTargetMessage = null;
        cancelReplyPreview();
        stopTypingBroadcast();

        sendMessageToConv(text, 'text', null, replyTo).then(() => {
            sb.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id',
                convId);
            loadConversations();
        });
    };

    async function sendMessageToConv(text, type = 'text', mediaUrl = null, replyTo = null, pollData = null,
        mediaUrls = null, voiceDurationSecs = null, mediaMeta = null, convId = selectedConversationId) {
        if (!convId) return;
        const targetConversation = conversations.find(c => c.id === convId);
        if (targetConversation && (isIncomingRequest(targetConversation) || isIgnoredRequest(targetConversation) || isOutgoingPendingRequest(targetConversation))) {
            showToast(window.fuT('Wait until the message request is accepted before sending another message'), 'o');
            return;
        }
        if (convId === selectedConversationId && (isBlockedConversation || !canSendMessages)) return;
        // A retried insert-failed encrypted bubble carries metadata:{} from
        // its first attempt; that must not divert the retry off the encrypt
        // path into a plaintext insert.
        if (mediaMeta && typeof mediaMeta === 'object' && !Object.keys(mediaMeta).length)
            mediaMeta = null;
        const privateConversation = isPrivateTextConversation(convId);
        // Default encryption covers text, media, voice, documents and polls.
        // Media senders encrypt file bytes before upload and call
        // sendEncryptedContent directly; anything else reaching this funnel
        // for a private chat fails closed instead of storing plaintext.
        if (privateConversation && type === 'text' && mediaMeta?.view_once) {
            showToast('View-once text is not available in private chats yet. Send it as a regular encrypted message.', 'o');
            return;
        }
        if (privateConversation && type === 'poll' && pollData) {
            try {
                const decoded = await sendEncryptedContent(convId, {
                    fu: 2, kind: 'poll', caption: '', replyTo: replyTo || null,
                    poll: {
                        question: pollData.question,
                        options: (pollData.options || []).map(option =>
                            typeof option === 'string' ? option : option.text),
                        expiresAt: pollData.expiresAt || null
                    }
                });
                if (selectedConversationId === convId) {
                    if (!messages.some(m => m.id === decoded.id)) messages.push(decoded);
                    applyEncryptedPollVotes();
                    renderMessages(); scrollToBottom();
                }
            } catch (err) {
                showToast('Encrypted poll not sent: ' + (err.message || 'device security unavailable'), 'r');
            }
            return;
        }
        if (privateConversation && type !== 'text') {
            showToast('Encrypted media could not be prepared on this device', 'r');
            return;
        }
        const privateText = privateConversation && type === 'text' &&
            !mediaUrl && !pollData && !mediaUrls && !voiceDurationSecs && !mediaMeta;
        const tempId = privateText ? privateTextMessageId() :
            'temp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
        let payload = {
            conversation_id: convId,
            sender_id: currentUserId,
            text: text || '',
            message_type: type,
            media_url: mediaUrl || null,
            reply_to: replyTo || null,
            poll_data: pollData || null,
            media_urls: mediaUrls || null,
            voice_duration: voiceDurationSecs || null,
            ...(mediaMeta ? { metadata: mediaMeta } : {}),
        };
        let peerHasDevice = true;
        if (privateText) {
            try {
                const security = await privateTextApi();
                const encrypted = await security.encrypt({
                    sb, userId: currentUserId, conversationId: convId,
                    messageId: tempId, plaintext: text || '', replyTo: replyTo || null
                });
                peerHasDevice = encrypted.peerHasDevice !== false;
                const { peerHasDevice: _peerHasDevice, ...encryptedRow } = encrypted;
                payload = { ...payload, id: tempId, text: null, reply_to: null, poll_data: null,
                    media_url: null, media_urls: null, voice_duration: null, metadata: {},
                    ...encryptedRow };
            } catch (securityError) {
                // Never lose the user's text: keep a failed bubble with retry.
                if (selectedConversationId === convId) {
                    messages.push({ conversation_id: convId, sender_id: currentUserId,
                        text: text || '', message_type: 'text', reply_to: replyTo || null,
                        id: tempId, created_at: new Date().toISOString(), failed: true });
                    renderMessages(); scrollToBottom();
                }
                if (!maybeShowDeviceApprovalSheet(securityError))
                    showToast('Encrypted message not sent: ' + (securityError.message || 'device security unavailable'), 'r');
                return;
            }
        }
        const tempMsg = { ...payload, text: privateText ? text : payload.text,
            reply_to: replyTo || null, waitingForPeer: privateText && !peerHasDevice,
            id: tempId, created_at: new Date().toISOString() };
        if (selectedConversationId === convId) {
            messages.push(tempMsg); renderMessages(); scrollToBottom();
        }

        try {
            const { data, error } = await sb.from('messages').insert(payload).select().single();
            if (error) {
                console.error('sendMessage error:', error.message || error, error.details || '', error.hint ||
                    '');
                throw error;
            }
            let savedMessage = data;
            if (privateText) {
                const security = await privateTextApi();
                [savedMessage] = await security.decrypt({
                    sb, userId: currentUserId, conversationId: convId, rows: [data]
                });
                savedMessage.waitingForPeer = !peerHasDevice;
                if (typeof kickHistorySync === 'function') kickHistorySync(convId);
            }
            if (selectedConversationId !== convId) return;
            const idx = messages.findIndex(m => m.id === tempId);
            if (idx !== -1) {
                if (messages.some(m => m.id === data.id)) messages.splice(idx, 1);
                else messages[idx] = savedMessage;
            }
            renderMessages();
        } catch (err) {
            if (selectedConversationId !== convId) return;
            const idx = messages.findIndex(m => m.id === tempId);
            if (idx !== -1) messages[idx].failed = true;
            renderMessages();
            showToast('Failed: ' + (err.message || 'send error'), 'r');
        }
    }

    window.retryMessage = function(tempId) {
        const idx = messages.findIndex(m => m.id === tempId);
        if (idx === -1) return;
        const msg = messages[idx];
        messages.splice(idx, 1);
        renderMessages();
        if (msg._encryptedContent) {
            sendEncryptedContent(msg.conversation_id, msg._encryptedContent)
                .then(decoded => {
                    if (selectedConversationId === msg.conversation_id &&
                        !messages.some(m => m.id === decoded.id)) {
                        messages.push(decoded); applyEncryptedPollVotes(); renderMessages();
                    }
                })
                .catch(() => { msg.failed = true; messages.push(msg); renderMessages(); });
            return;
        }
        sendMessageToConv(msg.text, msg.message_type, msg.media_url, msg.reply_to, msg.poll_data, msg
        .media_urls, msg.voice_duration, msg.metadata, msg.conversation_id);
    };

    function subscribeToMessages() {
        if (messageSubscription) { sb.removeChannel(messageSubscription);
            messageSubscription = null; }
        const recipient = currentUserId;
        messageSubscription = sb.channel('messages-chat')
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (payload) => {
                const newMsg = payload.new;
                const encryptedRow = newMsg.encryption_version === 1 || newMsg.encryption_version === 2;
                // Sound/notification providers must never receive encrypted
                // rows before decryption; keep their metadata outside that
                // boundary. Legacy/media rows in an encrypted chat behave as before.
                if (!encryptedRow) {
                    void window.FreeUpperSounds?.message(newMsg, recipient, 'chat-messages');
                }
                const isOpenConv = newMsg.conversation_id === selectedConversationId;

                if (isOpenConv) {
                    if (newMsg.sender_id !== currentUserId) clearActivityFor(newMsg.sender_id);
                    if (!messages.some(m => m.id === newMsg.id)) {
                        if (isPrivateTextConversation(newMsg.conversation_id) && (newMsg.encryption_version === 1 || newMsg.encryption_version === 2)) {
                            void (async () => {
                                try {
                                    const security = await privateTextApi();
                                    const [decoded] = await security.decrypt({
                                        sb, userId: currentUserId, conversationId: newMsg.conversation_id,
                                        rows: [newMsg]
                                    });
                                    if (selectedConversationId !== newMsg.conversation_id) return;
                                    prepareEncryptedMediaRow(decoded);
                                    if (!messages.some(m => m.id === decoded.id)) messages.push(decoded);
                                    applyEncryptedPollVotes();
                                    renderMessages(); scrollToBottom();
                                    if (decoded.sender_id !== currentUserId) markVisibleMessagesRead(selectedConversationId);
                                } catch (error) {
                                    console.error('Private message decryption failed closed:', error);
                                }
                            })();
                        } else {
                            // Legacy plaintext or later-phase media row in an
                            // encrypted chat: render normally.
                            messages.push(newMsg);
                            renderMessages();
                            scrollToBottom();
                            if (newMsg.sender_id !== currentUserId) markVisibleMessagesRead(selectedConversationId);
                        }
                    }
                } else if (newMsg.sender_id !== currentUserId && !encryptedRow) {
                    notifyIncomingMessage(newMsg);
                }
                // Encrypted rows suppress background notifications until a
                // privacy-preserving generic notification path is implemented.

                loadConversations();
            })
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages' }, (payload) => {
                const updated = payload.new;
                if (updated.conversation_id === selectedConversationId) {
                    if (isPrivateTextConversation(updated.conversation_id) && (updated.encryption_version === 1 || updated.encryption_version === 2)) {
                        void (async () => {
                            try {
                                const security = await privateTextApi();
                                const [decoded] = await security.decrypt({
                                    sb, userId: currentUserId, conversationId: updated.conversation_id,
                                    rows: [updated]
                                });
                                if (selectedConversationId !== updated.conversation_id) return;
                                const idx = messages.findIndex(m => m.id === decoded.id);
                                prepareEncryptedMediaRow(decoded);
                                if (idx !== -1) messages[idx] = decoded;
                                applyEncryptedPollVotes();
                                renderMessages();
                            } catch (error) {
                                console.error('Private message edit decryption failed:', error);
                            }
                        })();
                    } else {
                        const idx = messages.findIndex(m => m.id === updated.id);
                        if (idx !== -1) {
                            // Preserve locally decrypted text when an update
                            // (e.g. an envelope re-wrap) carries no plaintext.
                            const merged = { ...messages[idx], ...updated };
                            if (updated.text == null && messages[idx].text) merged.text = messages[idx].text;
                            if ((updated.encryption_version === 1 || updated.encryption_version === 2) && messages[idx].decryption_error)
                                merged.decryption_error = true;
                            messages[idx] = merged;
                            renderMessages();
                        }
                    }
                }
            })
            .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages' }, (payload) => {
                const old = payload.old;
                if (old.conversation_id === selectedConversationId) {
                    messages = messages.filter(m => m.id !== old.id);
                    renderMessages();
                }
            })
            .subscribe(status => window.FreeUpperSounds?.channel('chat-messages', status));
    }

    async function notifyIncomingMessage(msg) {
        const conv = conversations.find(c => c.id === msg.conversation_id);
        if (conv && (conv.muted_by || []).includes(currentUserId)) return;

        let senderName = 'Someone';
        let convLabel = '';
        if (conv) {
            if (conv.is_group) {
                convLabel = ` in ${conv.group_name || 'a group'}`;
                const { data: p } = await sb.from('profiles').select('display_name, username').eq('id', msg
                    .sender_id).single();
                if (p) senderName = p.display_name || p.username || 'Someone';
            } else {
                senderName = getDisplayName(conv.otherUser || {});
            }
        }

        const preview = (msg.metadata && msg.metadata.view_once_text) ? '🔒 View once message' : msg.text ? (msg.text.length > 40 ? msg.text.slice(0, 40) + '…' : msg.text) :
            msg.message_type === 'image' ? '📷 Photo' :
            msg.message_type === 'video' ? '🎬 Video' :
            msg.message_type === 'media' ? '🖼️ Media' :
            msg.message_type === 'voice' ? '🎤 Voice note' :
            msg.message_type === 'poll' ? '📊 Poll' : 'Sent an attachment';
        const vo = (msg.metadata && msg.metadata.view_once) ? '🔒 ' : '';

        const el = document.createElement('div');
        el.className = 'toast';
        el.style.cursor = 'pointer';
        el.innerHTML =
            `<div class="td tp"></div><b>${escapeHtml(senderName)}${convLabel}:</b>&nbsp;${vo}${escapeHtml(preview)}`;
        el.onclick = () => { selectConversation(msg.conversation_id);
            el.remove(); };
        document.getElementById('tw').appendChild(el);
        setTimeout(() => {
            el.classList.add('out');
            setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 260);
        }, 3400);
    }

    function subscribeToConversations() {
        if (conversationSubscription) { sb.removeChannel(conversationSubscription);
            conversationSubscription = null; }
        conversationSubscription = sb.channel('conversations-chat')
            .on('postgres_changes', { event: '*', schema: 'public', table: 'conversations' }, async (payload) => {
                if (payload.eventType === 'UPDATE' && payload.new.id === selectedConversationId) {
                    const conv = conversations.find(c => c.id === selectedConversationId);
                    if (conv) {
                        conv.typing_users = payload.new.typing_users;
                        conv.permissions = payload.new.permissions;
                        if (!conv.is_group) renderPartnerStatus(conv);
                        const nowCanSend = await canSendInConversation(conv);
                        if (nowCanSend !== canSendMessages) {
                            selectConversation(selectedConversationId);
                        }
                    }
                }
                loadConversations();
            })
            .subscribe();
    }

    function subscribeToPartnerPresence() {
        if (presenceSubscription) { sb.removeChannel(presenceSubscription);
            presenceSubscription = null; }
        presenceSubscription = sb.channel('profiles-presence')
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'profiles' }, (payload) => {
                const updated = payload.new;
                const conv = conversations.find(c => !c.is_group && c.otherUserId === updated.id);
                if (conv) {
                    conv.otherUser = { ...(conv.otherUser || {}), ...updated };
                    if (selectedConversationId === conv.id) {
                        // ═══ CHANGE 1E ═══
                        setChatHeaderName(getDisplayName(conv.otherUser), getVerifiedBadge(conv.otherUser.verified_status));
                        renderPartnerStatus(conv);
                        // ═══ end CHANGE 1E ═══
                    }
                }
            })
            .subscribe();
    }

    // ═══ CHANGE H: realtime seen ticks + fallback poll ═══
    let readsSubscription = null;

    function applyReadRow(row) {
        if (!row || row.user_id === currentUserId) return;
        const msg = messages.find(m => m.id === row.message_id);
        if (!msg) return;
        if ((msg.message_reads || []).some(r => r.user_id === row.user_id)) return;
        msg.message_reads = [...(msg.message_reads || []), { user_id: row.user_id, read_at: row.read_at }];
        clearTimeout(applyReadRow._t);
        applyReadRow._t = setTimeout(renderMessages, 80);
    }

    function subscribeToReads() {
        if (readsSubscription) { sb.removeChannel(readsSubscription); readsSubscription = null; }
        readsSubscription = sb.channel('reads-chat')
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'message_reads' }, p => applyReadRow(p.new))
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'message_reads' }, p => applyReadRow(p.new))
            .subscribe();
    }

    // Fallback if realtime isn't enabled for message_reads
    async function refreshSentReceipts() {
        if (!selectedConversationId || document.hidden) return;
        const pending = messages
            .filter(m => m.sender_id === currentUserId && !String(m.id).startsWith('temp-') &&
                !(m.message_reads || []).some(r => r.user_id !== currentUserId))
            .map(m => m.id).slice(-100);
        if (!pending.length) return;
        const { data, error } = await sb.from('message_reads').select('message_id, user_id, read_at').in('message_id', pending);
        if (!error && data) data.forEach(applyReadRow);
    }
    // ═══ end CHANGE H ═══

    async function setupTypingChannel(convId) {
        stopActivity();
        stopTypingBroadcast();
        const session = ++activitySession;
        const old = typingChannel;
        typingChannel = null;
        activityChannelConvId = null;
        activityConnected = false;
        clearAllActivity();
        myTypingActive = false;
        activityAllowedIds = null;
        if (old) { try { await sb.removeChannel(old); } catch (e) {} }
        if (session !== activitySession || convId !== selectedConversationId) return;
        const conv = conversations.find(c => c.id === convId);
        if (!convId || !conv || conv.is_note || isBlockedConversation) return;
        try {
            if (conv.is_group) {
                const members = await loadGroupMembers(convId);
                if (session !== activitySession || convId !== selectedConversationId) return;
                activityAllowedIds = new Set(members.map(m => m.user_id));
                if (!activityAllowedIds.has(currentUserId)) return;
            }
            // Bind Postgres Changes to the authenticated session; no Broadcast fallback.
            await sb.realtime.setAuth();
            if (session !== activitySession || convId !== selectedConversationId) return;
            // Private join gates admission; every database event ALSO checks current
            // table RLS after joining. No Broadcast handlers or client Broadcast sends.
            const { error: accessError } = await sb.rpc('get_chat_activity', { p_conversation_id: convId });
            if (accessError || session !== activitySession || convId !== selectedConversationId) return;
            const ch = sb.channel('chat-activity-db:' + convId, {
                config: { private: true, broadcast: { self: false } }
            });
            for (const event of ['INSERT','UPDATE']) ch.on('postgres_changes', {
                event, schema: 'public', table: 'chat_activity', filter: 'conversation_id=eq.' + convId
            }, ({ new: row }) => receiveActivityRow(row, session));
            typingChannel = ch;
            activityChannelConvId = convId;
            ch.subscribe(status => {
                if (session !== activitySession || typingChannel !== ch) return;
                activityConnected = status === 'SUBSCRIBED';
                if (activityConnected) {
                    readActivitySnapshot(convId, session).catch(() => { if (session === activitySession) clearAllActivity(); });
                    clearInterval(activityRecheckTimer);
                    activityRecheckTimer = setInterval(() => {
                        readActivitySnapshot(convId, session).catch(() => { if (session === activitySession) clearAllActivity(); });
                    }, 4000);
                    if (myActivity) broadcastActivity(myActivity.kind, myActivity.stage, myActivity.plural, myActivity);
                    return;
                }
                // A reconnect can resume a still-running operation, but a terminated room cannot.
                if (status === 'CLOSED') stopActivity();
                myTypingActive = false;
                clearAllActivity();
                if (status === 'CHANNEL_ERROR') console.warn('chat activity unavailable: check table RLS/publication');
            });
        } catch (err) {
            if (session === activitySession) { stopActivity(); activityConnected = false; clearAllActivity(); }
            console.warn('activity channel setup failed:', err);
        }
    }

    function broadcastTyping(isTyping) {
        if (!typingChannel || !currentUserId || !activityConnected || activityChannelConvId !== selectedConversationId) return;
        sendActivityEvent(typingChannel, 'typing', { isTyping: !!isTyping }, activityChannelConvId);
    }

    function startTypingBroadcast() {
        if (myTypingActive) return;
        myTypingActive = true;
        broadcastTyping(true);
    }

    function stopTypingBroadcast() {
        if (!myTypingActive) return;
        myTypingActive = false;
        broadcastTyping(false);
    }



    function uploadToCloudinary(file, resourceType = 'image', onProgress, signal) {
        return new Promise((resolve, reject) => {
            let preset = CLOUDINARY_IMAGE_PRESET;
            let type = 'image';
            if (resourceType === 'video') {
                preset = CLOUDINARY_VIDEO_PRESET;
                type = 'video';
            } else if (resourceType === 'raw') {
                preset = CLOUDINARY_DOC_PRESET;
                type = 'raw';
            } else if (resourceType === 'viewonce_image') {
                preset = CLOUDINARY_IMAGE_PRESET;
                type = 'image';
            } else if (resourceType === 'viewonce_video') {
                preset = CLOUDINARY_VIDEO_PRESET;
                type = 'video';
            }
            const url = `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/${type}/upload`;
            const formData = new FormData();
            formData.append('file', file);
            formData.append('upload_preset', preset);

            const xhr = new XMLHttpRequest();
            if (signal?.aborted) { reject(new DOMException('Upload cancelled', 'AbortError')); return; }
            const abort = () => xhr.abort();
            signal?.addEventListener('abort', abort, { once: true });
            xhr.onloadend = () => signal?.removeEventListener('abort', abort);
            xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
            xhr.open('POST', url);
            xhr.timeout = 300000;

            if (onProgress) {
                xhr.upload.addEventListener('progress', (e) => {
                    if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
                });
            }

            xhr.onload = () => {
                const status = Number(xhr.status) || 0;
                if (status >= 200 && status < 300) {
                    let data;
                    try {
                        data = JSON.parse(xhr.responseText || '{}');
                    } catch (e) {
                        console.error('Cloudinary returned an unreadable success response:', {
                            status, resourceType, preset, response: xhr.responseText
                        });
                        reject(new Error('Cloudinary returned an invalid success response'));
                        return;
                    }
                    if (!data.secure_url || typeof data.secure_url !== 'string') {
                        console.error('Cloudinary success response did not include secure_url:', {
                            status, resourceType, preset, response: data
                        });
                        reject(new Error('Cloudinary upload response did not include a secure file URL'));
                        return;
                    }
                    resolve({ url: data.secure_url, type: resourceType, assetId: data.asset_id || null });
                    return;
                }

                let response = null;
                let details = '';
                try {
                    response = JSON.parse(xhr.responseText);
                    details = response?.error?.message || xhr.responseText;
                } catch (e) {
                    details = xhr.responseText || xhr.statusText || 'No response details';
                }
                console.error('Cloudinary upload rejected:', {
                    status, resourceType, preset, response, responseText: xhr.responseText
                });
                const error = new Error(`Upload failed (HTTP ${status}): ${details}`);
                error.status = status;
                error.resourceType = resourceType;
                error.uploadPreset = preset;
                error.providerResponse = response;
                reject(error);
            };
            xhr.onerror = () => reject(new Error('Network error during upload'));
            xhr.ontimeout = () => reject(new Error('Upload timed out'));
            xhr.send(formData);
        });
    }

    let mediaRecorder = null;
    let recordedChunks = [];
    let recordStartTime = null;
    let recordTimerInterval = null;
    let recAudioCtx = null;
    let recAnalyser = null;
    let recAnimFrame = null;
    let recWaveBars = [];
    const REC_MAX_BARS = 42;

    function drawRecWaveform() {
        const canvas = document.getElementById('recWaveCanvas');
        if (!canvas || !recAnalyser) return;
        const ctx = canvas.getContext('2d');
        const dataArr = new Uint8Array(recAnalyser.frequencyBinCount);
        recAnalyser.getByteTimeDomainData(dataArr);

        let peak = 0;
        for (let i = 0; i < dataArr.length; i++) {
            const v = Math.abs(dataArr[i] - 128) / 128;
            if (v > peak) peak = v;
        }
        recWaveBars.push(Math.max(0.06, Math.min(1, peak * 1.8)));
        if (recWaveBars.length > REC_MAX_BARS) recWaveBars.shift();

        const w = canvas.width,
            h = canvas.height;
        ctx.clearRect(0, 0, w, h);
        const barW = 2.5;
        const gap = 1.5;
        const totalW = recWaveBars.length * (barW + gap);
        let x = w - totalW;
        const purple = getComputedStyle(document.documentElement).getPropertyValue('--p').trim() || '#8b5cf6';
        recWaveBars.forEach(amp => {
            const barH = Math.max(2, amp * h);
            ctx.fillStyle = purple;
            ctx.globalAlpha = 0.55 + amp * 0.45;
            ctx.fillRect(x, (h - barH) / 2, barW, barH);
            x += barW + gap;
        });
        ctx.globalAlpha = 1;
        recAnimFrame = requestAnimationFrame(drawRecWaveform);
    }

    window.startVoiceRecording = async function() {
        const convId = selectedConversationId;
        const replyTo = replyTargetMessage?.id || null;
        const session = activitySession;
        if (!convId || isBlockedConversation || !canSendMessages || (mediaRecorder && mediaRecorder.state !== 'inactive')) return;
        let operation = null;
        let recorderTimer = null;
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (session !== activitySession || convId !== selectedConversationId) { stream.getTracks().forEach(t => t.stop()); return; }
            recordedChunks = [];
            const recorder = new MediaRecorder(stream);
            mediaRecorder = recorder;
            const chunks = [];
            recorder._cancelled = false;

            recAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
            const audioContext = recAudioCtx;
            const source = recAudioCtx.createMediaStreamSource(stream);
            recAnalyser = recAudioCtx.createAnalyser();
            recAnalyser.fftSize = 512;
            source.connect(recAnalyser);
            recWaveBars = [];

            recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };

            recorder.onstop = async () => {
                stopActivity(operation);
                stream.getTracks().forEach(t => t.stop());
                clearInterval(recorderTimer);
                if (mediaRecorder === recorder) cancelAnimationFrame(recAnimFrame);
                audioContext.close();
                if (recAudioCtx === audioContext) recAudioCtx = null;
                if (mediaRecorder === recorder) recAnalyser = null;
                if (convId === selectedConversationId && session === activitySession) {
                    document.getElementById('voiceRecordBar').classList.remove('active');
                    document.getElementById('messageInputArea').classList.remove('recording-mode');
                }

                if (recorder._cancelled || chunks.length === 0) return;

                const blob = new Blob(chunks, { type: 'audio/webm' });
                const durationSecs = Math.floor((Date.now() - startedAt) / 1000);
                try {
                    showToast(window.fuT('Sending voice note…'), 'p');
                    if (isPrivateTextConversation(convId)) {
                        const descriptor = await uploadEncryptedFile(
                            new File([blob], 'voice.webm', { type: 'audio/webm' }), 'audio');
                        encryptedMediaObjectUrls.set(descriptor.assetId, URL.createObjectURL(blob));
                        const decoded = await sendEncryptedContent(convId, { fu: 2, kind: 'voice',
                            caption: '', replyTo: replyTo || null, items: [descriptor],
                            voiceDuration: durationSecs });
                        if (selectedConversationId === convId &&
                            !messages.some(m => m.id === decoded.id)) {
                            messages.push(decoded); renderMessages(); scrollToBottom();
                        }
                    } else {
                        const result = await uploadToCloudinary(blob, 'video');
                        await sendMessageToConv('', 'voice', result.url, replyTo, null, null, durationSecs, null, convId);
                    }
                } catch (err) {
                    showToast(window.fuT('Failed to send voice note'), 'r');
                }
            };

            const startedAt = Date.now();
            recorder.start();
            operation = startActivity('recording', null, false, convId);
            recordStartTime = Date.now();
            document.getElementById('voiceRecordBar').classList.add('active');
            document.getElementById('messageInputArea').classList.add('recording-mode');
            recorderTimer = recordTimerInterval = setInterval(() => {
                const secs = Math.floor((Date.now() - recordStartTime) / 1000);
                const m = Math.floor(secs / 60);
                const s = String(secs % 60).padStart(2, '0');
                document.getElementById('recTime').textContent = `${m}:${s}`;
            }, 250);
            recAnimFrame = requestAnimationFrame(drawRecWaveform);
        } catch (err) {
            showToast(window.fuT('Microphone access denied'), 'r');
        }
    };

    window.cancelVoiceRecording = function() {
        document.getElementById('voiceRecordBar')?.classList.remove('active');
        document.getElementById('messageInputArea')?.classList.remove('recording-mode');
        clearInterval(recordTimerInterval);
        cancelAnimationFrame(recAnimFrame);
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            mediaRecorder._cancelled = true;
            mediaRecorder.stop();
        }
    };

    window.sendVoiceRecording = function() {
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            mediaRecorder._cancelled = false;
            mediaRecorder.stop();
        }
    };

    const pollQuestion = document.getElementById('pollQuestion');
    const pollOptionsList = document.getElementById('pollOptionsList');

    function openPollModal() {
        document.getElementById('pollModal').classList.add('open');
        pollQuestion.value = '';
        pollOptionsList.innerHTML = `
                    <div class="opt-row"><input type="text" class="poll-opt-input" placeholder="Option 1" maxlength="60"></div>
                    <div class="opt-row"><input type="text" class="poll-opt-input" placeholder="Option 2" maxlength="60"></div>
                `;
    }
    window.closePollModal = function() { document.getElementById('pollModal').classList.remove('open'); };
    window.addPollOption = function() {
        const rows = pollOptionsList.querySelectorAll('.opt-row');
        if (rows.length >= 6) { showToast(window.fuT('Maximum 6 options'), 'o'); return; }
        const row = document.createElement('div');
        row.className = 'opt-row';
        row.innerHTML = `
                    <input type="text" class="poll-opt-input" placeholder="Option ${rows.length + 1}" maxlength="60">
                    <button onclick="this.parentElement.remove()">×</button>
                `;
        pollOptionsList.appendChild(row);
    };
    window.sendPoll = function() {
        const convId = selectedConversationId;
        const question = pollQuestion.value.trim();
        if (!question) { showToast(window.fuT('Please enter a question'), 'o'); return; }
        const inputs = pollOptionsList.querySelectorAll('.poll-opt-input');
        const options = Array.from(inputs).map(inp => inp.value.trim()).filter(Boolean);
        if (options.length < 2) { showToast(window.fuT('Please add at least 2 options'), 'o'); return; }
        const days = parseInt(document.getElementById('pollDuration').value, 10);
        const expiresAt = days > 0 ? new Date(Date.now() + days * 86400000).toISOString() : null;
        const pollData = { question: question, options: options.map(text => ({ text, votes: 0 })), totalVotes: 0,
            expiresAt: expiresAt };
        closePollModal();
        sendMessageToConv('', 'poll', null, null, pollData).then(() => {
            sb.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id',
                convId);
            loadConversations();
        });
    };

    window.openNewChatModal = function() {
        const modal = document.getElementById('newChatModal');
        modal.classList.add('open');
        document.body.style.overflow = 'hidden';
        document.getElementById('userSearchInput').value = '';
        renderUserSearchDefault();
        scheduleNewMessage3D();
        setTimeout(() => document.getElementById('userSearchInput').focus(), 300);
    };

    window.closeNewChatModal = function() {
        document.getElementById('newChatModal').classList.remove('open');
        document.body.style.overflow = '';
    };

    // Apply the same mild, independent depth used in the conversation list.
    // Keep DOM order and card spacing unchanged for touch scrolling.
    let newMessage3DFrame = null;
    const newMessageList = document.getElementById('userSearchResults');
    function updateNewMessage3D() {
        newMessage3DFrame = null;
        if (!newMessageList || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const middle = Math.max(newMessageList.clientHeight / 2, 1);
        newMessageList.querySelectorAll('.u-row').forEach(row => {
            const y = row.offsetTop - newMessageList.offsetTop -
                newMessageList.scrollTop + row.offsetHeight / 2;
            const t = Math.max(-1, Math.min(1, (y - middle) / middle));
            const depth = Math.abs(t);
            row.style.setProperty('--new-rx', (-t * 8).toFixed(2) + 'deg');
            row.style.setProperty('--new-tz', (-depth * 18).toFixed(1) + 'px');
            row.style.setProperty('--new-sc', (1 - depth * .018).toFixed(3));
            row.style.setProperty('--new-op', String(1 - depth * .08));
        });
    }
    function scheduleNewMessage3D() {
        if (newMessage3DFrame === null) {
            newMessage3DFrame = requestAnimationFrame(updateNewMessage3D);
        }
    }
    newMessageList?.addEventListener('scroll', scheduleNewMessage3D, { passive: true });
    window.addEventListener('resize', scheduleNewMessage3D);

    function renderUserSearchDefault() {
        // Persistent New Group and My Note buttons live outside #userSearchResults.
        // Only dynamic friend/search results belong in this container.
        let html = '';
        if (friendProfiles.length) {
            // ═══ CHANGE 3 ═══
            html += `<div class="search-section-header">Friends</div><div class="friends-rail">` +
                friendProfiles.map(u => userRowHtml(u, true)).join('') + `</div>`;
            // ═══ end CHANGE 3 ═══
        } else {
            html +=
                `<div class="fw-empty"><div class="fw-empty-ico"><svg viewBox="0 0 24 24" fill="none" stroke-width="1.5" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg></div><h3>Search FreeUpper</h3><p>Type a name or @username to find anyone on FreeUpper.</p></div>`;
        }
        document.getElementById('userSearchResults').innerHTML = html;
        scheduleNewMessage3D();
    }

    // ═══ CHANGE 3: userRowHtml with online dot + avatar wrap ═══
    function userRowHtml(u, isFriend) {
        const name = getDisplayName(u);
        // ═══ CHANGE D: online dot freshness check ═══
        const dot = isUserOnline(u) ? '<span class="online-dot"></span>' : '';
        // ═══ end CHANGE D ═══
        return `
    <div class="u-row${isFriend ? ' u-row-friend' : ''}" onclick="startConversationWith('${u.id}')">
        <span class="u-av-wrap"><img class="u-av" src="${getAvatar(u)}" alt="${escapeHtml(name)}" ${avatarErrAttr()}>${dot}</span>
        <div class="u-info">
            <div class="u-name">${escapeHtml(name)} ${getVerifiedBadge(u.verified_status)}</div>
            <div class="u-handle">@${escapeHtml(u.username || '')}</div>
        </div>
        ${isFriend ? '<span class="u-tag">Friend</span>' : ''}
    </div>`;
    }
    // ═══ end CHANGE 3 ═══

    window.onUserSearchInput = function(value) {
        clearTimeout(userSearchDebounce);
        const q = value.trim();
        if (!q) { renderUserSearchDefault(); return; }
        const resultsContainer = document.getElementById('userSearchResults');
        resultsContainer.innerHTML = Array.from({ length: 4 }).map(() => `
                    <div class="u-skeleton">
                        <div class="u-skeleton-av"></div>
                        <div class="u-skeleton-lines"><div class="u-skeleton-name"></div><div class="u-skeleton-sub"></div></div>
                    </div>
                `).join('');
        userSearchDebounce = setTimeout(() => runUserSearch(q), 280);
    };

    async function runUserSearch(q) {
        const myToken = ++userSearchToken;
        const resultsContainer = document.getElementById('userSearchResults');
        try {
            const { data, error } = await sb
                .from('profiles')
                .select('id, display_name, username, avatar_url, verified_status')
                .neq('id', currentUserId)
                .or(`display_name.ilike.%${q}%,username.ilike.%${q}%`)
                .limit(30);
            if (myToken !== userSearchToken) return;
            if (error) throw error;

            const results = data || [];
            if (!results.length) {
                resultsContainer.innerHTML = `
                            <div class="fw-empty">
                                <div class="fw-empty-ico"><svg viewBox="0 0 24 24" fill="none" stroke-width="1.5" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg></div>
                                <h3>No users found</h3>
                                <p>Try a different name or username.</p>
                            </div>
                        `;
                return;
            }
            let html = '';
            const friendResults = results.filter(u => mutualFollowers.has(u.id));
            const otherResults = results.filter(u => !mutualFollowers.has(u.id));
            if (friendResults.length) {
                // ═══ CHANGE 3 ═══
                html += `<div class="search-section-header">Friends</div><div class="friends-rail">` + friendResults.map(u => userRowHtml(u, true)).join('') + `</div>`;
                // ═══ end CHANGE 3 ═══
            }
            if (otherResults.length) {
                html += `<div class="search-section-header" data-i18n=&#65;&#108;&#108;&#32;&#85;&#115;&#101;&#114;&#115;>All Users</div>` + otherResults.map(u => userRowHtml(u,
                    false)).join('');
            }
            resultsContainer.innerHTML = html;
        scheduleNewMessage3D();
        } catch (err) {
            console.error('runUserSearch error:', err);
            if (myToken === userSearchToken) {
                resultsContainer.innerHTML =
                    `<div class="fw-empty"><p>Search failed. Please try again.</p></div>`;
            }
        }
    }

    window.startConversationWith = async function(otherUserId) {
        if (otherUserId === currentUserId) return;
        closeNewChatModal();
        // Keep this entrypoint self-contained for isolated integration harnesses.
        const incomingRequest = c => !c.is_group && !c.is_note && c.request_status === 'pending' &&
            c.initiated_by && c.initiated_by !== currentUserId && c.hasInitiatorMessage;
        const ignoredRequest = c => !c.is_group && !c.is_note && c.request_status === 'ignored';

        const status = await getBlockStatus(otherUserId);
        if (status.blocked) {
            showToast(status.theyBlockedMe ? "You can't message this user" : "Unblock this user first", 'o');
            return;
        }

        const id1 = currentUserId < otherUserId ? currentUserId : otherUserId;
        const id2 = currentUserId < otherUserId ? otherUserId : currentUserId;

        async function restoreAndOpenConversation(conversation) {
            const hiddenBy = (conversation.hidden_by || []).filter(id => id !== currentUserId);
            if (hiddenBy.length !== (conversation.hidden_by || []).length) {
                const { error: restoreError } = await sb
                    .from('conversations')
                    .update({ hidden_by: hiddenBy })
                    .eq('id', conversation.id);
                if (restoreError) throw restoreError;
            }
            await loadConversations();
            selectConversation(conversation.id);
        }

        // Preserve the fast in-memory path used by an already-loaded chat list.
        // Restore visibility before opening if this user previously hid the row.
        const cachedConversation = conversations.find(c =>
            c.user1_id === id1 && c.user2_id === id2
        );
        if (cachedConversation) {
            if (incomingRequest(cachedConversation)) {
                window.setChatTab('requests');
                return;
            }
            if (ignoredRequest(cachedConversation)) {
                showToast(window.fuT('This message request was ignored'), 'o');
                return;
            }
            try {
                await restoreAndOpenConversation(cachedConversation);
            } catch (err) {
                console.error('Could not restore cached conversation:', err);
                showToast(err.message || 'Failed to reopen conversation', 'r');
            }
            return;
        }

        try {
            // Query the exact ordered participant pair. A broad OR can match
            // unrelated conversations and make maybeSingle() fail.
            const { data: existingConv, error: lookupError } = await sb
                .from('conversations')
                .select('*')
                .eq('user1_id', id1)
                .eq('user2_id', id2)
                .eq('is_group', false)
                .eq('is_note', false)
                .maybeSingle();
            if (lookupError) throw lookupError;
            if (existingConv) {
                if (incomingRequest(existingConv)) {
                    await loadConversations();
                    window.setChatTab('requests');
                    return;
                }
                if (ignoredRequest(existingConv)) {
                    showToast(window.fuT('This message request was ignored'), 'o');
                    return;
                }
                await restoreAndOpenConversation(existingConv);
                return;
            }

            const { data, error } = await sb
                .from('conversations')
                .insert({
                    user1_id: id1,
                    user2_id: id2,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                    typing_users: [],
                })
                .select()
                .single();

            if (error) {
                if (error.code === '23505') {
                    // Another device may have created the same pair after our
                    // lookup. Fetch that exact row and restore it for this user.
                    const { data: racedConversation, error: fetchError } = await sb
                        .from('conversations')
                        .select('*')
                        .eq('user1_id', id1)
                        .eq('user2_id', id2)
                        .eq('is_group', false)
                        .eq('is_note', false)
                        .maybeSingle();
                    if (fetchError) throw fetchError;
                    if (!racedConversation) throw new Error('Conversation already exists but could not be loaded');
                    if (incomingRequest(racedConversation)) {
                        await loadConversations();
                        window.setChatTab('requests');
                        return;
                    }
                    if (ignoredRequest(racedConversation)) {
                        showToast(window.fuT('This message request was ignored'), 'o');
                        return;
                    }
                    await restoreAndOpenConversation(racedConversation);
                    return;
                }
                throw error;
            }

            await loadConversations();
            selectConversation(data.id);
        } catch (err) {
            console.error('startConversationWith error:', err);
            showToast(err.message || 'Failed to create conversation', 'r');
        }
    };

    // ═══════════════════════════════════════════════════════════════════
    // ✅ FIXED SECTION: openCreateGroupModal, closeCreateGroupModal,
    //    renderGroupMemberList, toggleGroupMember
    // ═══════════════════════════════════════════════════════════════════
    window.openCreateGroupModal = function() {
        closeNewChatModal();
        selectedGroupMembers.clear();
        document.getElementById('groupNameInput').value = '';
        document.getElementById('groupMemberSearch').value = '';
        renderGroupMemberList(friendProfiles);
        document.getElementById('createGroupModal').classList.add('open');
    };

    window.closeCreateGroupModal = function() {
        document.getElementById('createGroupModal').classList.remove('open');
        selectedGroupMembers.clear();
        document.getElementById('groupNameInput').value = '';
        document.getElementById('createGroupBtn').textContent = window.fuT('Create Group (0)');
    };

    function renderGroupMemberList(users) {
        const list = document.getElementById('groupMemberList');
        if (!users.length) {
            list.innerHTML = `<p style="text-align:center;color:var(--muted);padding:20px;">No friends found.</p>`;
            return;
        }
        list.innerHTML = users.map(u => {
            const checked = selectedGroupMembers.has(u.id);
            return `
                        <div class="u-row" onclick="toggleGroupMember('${u.id}')" style="cursor:pointer;">
                            <img class="u-av" src="${getAvatar(u)}" ${avatarErrAttr()}>
                            <div class="u-info">
                                <div class="u-name">${escapeHtml(getDisplayName(u))} ${getVerifiedBadge(u.verified_status)}</div>
                                <div class="u-handle">@${escapeHtml(u.username || '')}</div>
                            </div>
                            <div style="width:22px;height:22px;border-radius:6px;border:2px solid ${checked ? 'var(--p)' : 'var(--brd)'};background:${checked ? 'var(--p)' : 'transparent'};display:flex;align-items:center;justify-content:center;flex-shrink:0;">
                                ${checked ? '<svg viewBox="0 0 24 24" style="width:14px;height:14px;stroke:#fff;fill:none;stroke-width:3;"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
                            </div>
                        </div>
                    `;
        }).join('');
    }

    window.toggleGroupMember = function(userId) {
        if (selectedGroupMembers.has(userId)) {
            selectedGroupMembers.delete(userId);
        } else {
            selectedGroupMembers.add(userId);
        }
        document.getElementById('createGroupBtn').textContent =
            `Create Group (${selectedGroupMembers.size})`;
        renderGroupMemberList(friendProfiles);
    };
    // ═══════════════════════════════════════════════════════════════════

    window.filterGroupMembers = function(value) {
        const q = value.toLowerCase().trim();
        const filtered = !q ? friendProfiles : friendProfiles.filter(u =>
            (u.display_name || '').toLowerCase().includes(q) || (u.username || '').toLowerCase().includes(q)
        );
        renderGroupMemberList(filtered);
    };

    window.createGroup = async function() {
        const name = document.getElementById('groupNameInput').value.trim();
        if (!name) { showToast(window.fuT('Please enter a group name'), 'o'); return; }

        try {
            const conversationId = crypto.randomUUID();

            const { error: convErr } = await sb
                .from('conversations')
                .insert({
                    id: conversationId,
                    is_group: true,
                    group_name: name,
                    created_by: currentUserId,
                    owner_id: currentUserId,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                    typing_users: [],
                    permissions: {
                        edit_group_info: 'admins',
                        send_messages: 'everyone',
                        add_members: 'admins',
                        invite_via_link: 'admins',
                        approve_new_members: false
                    }
                });

            if (convErr) throw convErr;

            const memberRows = [
                { conversation_id: conversationId, user_id: currentUserId, role: 'owner' },
                ...Array.from(selectedGroupMembers).map(uid => ({
                    conversation_id: conversationId,
                    user_id: uid,
                    role: 'member'
                })),
            ];

            const { error: memErr } = await sb
                .from('conversation_members')
                .insert(memberRows);

            if (memErr) throw memErr;

            closeCreateGroupModal();
            await loadConversations();
            selectConversation(conversationId);
            showToast(window.fuT('Group created'), 'g');

        } catch (err) {
            console.error('createGroup error details:', {
                code: err?.code,
                message: err?.message,
                details: err?.details,
                hint: err?.hint
            });
            showToast(window.fuT('Failed to create group'), 'r');
        }
    };

    window.openOrCreateFreeUpperNote = async function() {
        closeNewChatModal();
        const existingNote = conversations.find(c => c.is_note && c.created_by === currentUserId);
        if (existingNote) { selectConversation(existingNote.id); return; }

        try {
            const { data: conv, error: convErr } = await sb
                .from('conversations')
                .insert({
                    is_group: true,
                    is_note: true,
                    group_name: 'My Note',
                    note_name: 'My Note',
                    created_by: currentUserId,
                    owner_id: currentUserId,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                    typing_users: [],
                })
                .select()
                .single();
            if (convErr) throw convErr;

            const { error: memErr } = await sb.from('conversation_members')
                .insert({ conversation_id: conv.id, user_id: currentUserId, role: 'owner' });
            if (memErr) throw memErr;

            await loadConversations();
            selectConversation(conv.id);
        } catch (err) {
            console.error('note create error:', err);
            showToast(window.fuT('Failed to open My Note'), 'r');
        }
    };

    const FU_BUBBLE_COLORS = [
        { id: 'brand', name: 'FreeUpper', preview: '#8b5cf6' },
        { id: 'deep', name: 'Deep Purple', preview: '#5b21b6' },
        { id: 'light', name: 'Light Lavender', preview: '#c4b5fd' },
        { id: 'blue', name: 'Electric Blue', preview: '#2563eb' },
        { id: 'teal', name: 'Teal', preview: '#0d9488' },
        { id: 'emerald', name: 'Emerald', preview: '#059669' },
        { id: 'rose', name: 'Rose', preview: '#e11d48' },
        { id: 'crimson', name: 'Crimson', preview: '#be123c' },
        { id: 'orange', name: 'Sunset', preview: '#ea580c' },
        { id: 'gold', name: 'Amber Gold', preview: '#d97706' },
        { id: 'slate', name: 'Slate', preview: '#475569' },
        { id: 'midnight', name: 'Midnight', preview: '#1e1b4b' },
    ];

    const FU_WALLPAPER_COLORS = ['#0b0b0f', '#1e1b4b', '#3730a3', '#065f46', '#7c2d12', '#831843', '#164e63',
        '#312e81'
    ];
    const FU_WALLPAPER_PRESETS = [
        { id: 'default', label: 'Default', url: null },
        { id: 'theme1', label: 'Nebula', url: '/themes/theme1.png' },
        { id: 'theme2', label: 'Dusk', url: '/themes/theme2.png' },
        { id: 'theme3', label: 'Neon', url: '/themes/theme3.png' },
        { id: 'theme4', label: 'Circuit', url: '/themes/theme4.png' },
        { id: 'theme5', label: 'Glass', url: '/themes/theme5.png' },
    ];

    const PERMISSION_DEFS = [
        { key: 'edit_group_info', label: 'Edit group settings', desc: 'Group name, description, and photo' },
        { key: 'send_messages', label: 'Send new messages', desc: 'Who can post in this group' },
        { key: 'add_members', label: 'Add other members', desc: 'Add people directly to the group' },
        { key: 'invite_via_link', label: 'Invite via link or QR code', desc: 'Share a join link or QR code' },
    ];

    const DISAPPEARING_OPTIONS = [
        { label: 'Off', seconds: 0 },
        { label: '24 hours', seconds: 86400 },
        { label: '7 days', seconds: 604800 },
        { label: '90 days', seconds: 7776000 },
    ];

    function currentConv() { return conversations.find(c => c.id === selectedConversationId); }

    function getMyBubbleColor(conv) {
        if (conv && conv.bubble_color && typeof conv.bubble_color === 'object') {
            return conv.bubble_color[currentUserId] || 'brand';
        }
        return 'brand';
    }

    async function postSystemMessage(conversationId, text) {
        // System messages are currently plaintext. Do not write them into an
        // encrypted conversation; a future typed-event envelope can replace this.
        if (isPrivateTextConversation(conversationId)) {
            console.warn('System message suppressed for encrypted conversation');
            return;
        }
        await sb.from('messages').insert({
            conversation_id: conversationId,
            sender_id: currentUserId,
            text: text,
            message_type: 'text',
            is_system: true
        });
        await sb.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', conversationId);
        if (conversationId === selectedConversationId) loadMessages(conversationId);
    }

    window.openChatProfile = function() {
        document.getElementById('fuProfileScreen').classList.add('open');
        populateChatProfileModal();
    };
    window.closeChatProfileModal = function() {
        document.getElementById('fuProfileScreen').classList.remove('open');
    };

    async function populateChatProfileModal() {
        const conv = currentConv();
        if (!conv) return;
        // ═══ CHANGE J2: refresh saved + starred counts ═══
        updateSavedCount();
        // ═══ end CHANGE J2 ═══
        const groupRows = document.querySelectorAll('.group-only');
        const dmRows = document.querySelectorAll('.dm-only');
        // ═══ CHANGE 1F ═══
        document.getElementById('cpAvatarWrapper').classList.toggle('av-group', !!conv.is_group && !conv.is_note);
        // ═══ end CHANGE 1F ═══

        let isAdmin = false;
        if (conv.is_group) {
            const { data: member } = await sb
                .from('conversation_members')
                .select('role')
                .eq('conversation_id', conv.id)
                .eq('user_id', currentUserId)
                .single();
            isAdmin = member && (member.role === 'owner' || member.role === 'admin');
        }
        cpIsAdmin = isAdmin;

        if (conv.is_note) {
            groupRows.forEach(el => el.classList.add('hidden'));
            dmRows.forEach(el => el.classList.add('hidden'));
            document.querySelectorAll('.note-hide').forEach(el => el.classList.add('hidden'));
            document.getElementById('cpAvatar').src = conv.note_avatar || DEFAULT_AVATAR;
            document.getElementById('cpNameText').textContent = conv.note_name || 'My Note';
            document.getElementById('cpEditIcon').style.display = 'inline';
            document.getElementById('cpUploadBadge').classList.remove('hidden');
            document.getElementById('cpSubtext').textContent = window.fuT('Only visible to you');
            const { count: mediaCount } = await sb.from('messages').select('id', { count: 'exact', head: true })
                .eq('conversation_id', conv.id).in('message_type', ['image', 'video', 'document', 'link',
                'media']);
            document.getElementById('cpMediaCount').textContent = mediaCount || 0;
            document.getElementById('cpMuteToggle').checked = false;
            document.getElementById('editGroupRow').style.display = 'none';
            document.getElementById('permissionsRow').style.display = 'none';
            document.getElementById('blockRowBtn').style.display = 'none';
            document.getElementById('reportRowLabel').textContent = window.fuT('Report');
            return;
        }

        if (conv.is_group) {
            groupRows.forEach(el => el.classList.remove('hidden'));
            dmRows.forEach(el => el.classList.add('hidden'));
            document.getElementById('cpAvatar').src = conv.group_avatar || DEFAULT_GROUP_AVATAR;
            document.getElementById('cpNameText').textContent = conv.group_name || 'Group';
            document.getElementById('cpEditIcon').style.display = 'inline';
            const badge = document.getElementById('cpUploadBadge');
            if (isAdmin) {
                badge.classList.remove('hidden');
            } else {
                badge.classList.add('hidden');
            }
            document.getElementById('editGroupRow').style.display = isAdmin ? 'flex' : 'none';
            document.getElementById('permissionsRow').style.display = isAdmin ? 'flex' : 'none';
            document.getElementById('blockRowBtn').style.display = 'none';

            const [{ count: memberCount }, { count: mediaCount }] = await Promise.all([
                sb.from('conversation_members').select('id', { count: 'exact', head: true }).eq(
                    'conversation_id', conv.id),
                sb.from('messages').select('id', { count: 'exact', head: true }).eq('conversation_id',
                    conv.id).in('message_type', ['image', 'video', 'document', 'link', 'media'])
            ]);
            document.getElementById('cpSubtext').textContent = `${memberCount || 0} members` +
                (conv.group_description ? ` · ${conv.group_description}` : '');
            document.getElementById('cpMembersLink').textContent = memberCount || 0;
            document.getElementById('cpMediaCount').textContent = mediaCount || 0;
            document.getElementById('reportRowLabel').textContent = window.fuT('Report group');
        } else {
            groupRows.forEach(el => el.classList.add('hidden'));
            dmRows.forEach(el => el.classList.remove('hidden'));
            const other = conv.otherUser || {};
            document.getElementById('cpAvatar').src = getAvatar(other);
            document.getElementById('cpNameText').textContent = getDisplayName(other);
            document.getElementById('cpEditIcon').style.display = 'none';
            document.getElementById('cpSubtext').textContent = '@' + (other.username || '');
            document.getElementById('cpUploadBadge').classList.add('hidden');
            document.getElementById('editGroupRow').style.display = 'none';
            document.getElementById('permissionsRow').style.display = 'none';
            const { count: mediaCount } = await sb.from('messages').select('id', { count: 'exact', head: true })
                .eq('conversation_id', conv.id).in('message_type', ['image', 'video', 'document', 'link',
                'media']);
            document.getElementById('cpMediaCount').textContent = mediaCount || 0;
            document.getElementById('reportRowLabel').textContent = window.fuT('Report');

            const blockBtn = document.getElementById('blockRowBtn');
            blockBtn.style.display = 'flex';
            const otherId = conv.otherUser?.id;
            if (otherId) {
                const blocked = await isUserBlocked(otherId);
                document.getElementById('blockRowLabel').textContent = blocked ? 'Unblock user' : 'Block user';
                blockBtn.onclick = () => blocked ? unblockUser(otherId) : blockUser(otherId);
            }
        }
        document.getElementById('cpMuteToggle').checked = (conv.muted_by || []).includes(currentUserId);
    }

    window.triggerGroupAvatarUpload = function() {
        const conv = currentConv();
        if (!conv) return;
        if (!conv.is_group && !conv.is_note) { openPartnerProfile(); return; }
        if (conv.is_group && !conv.is_note && !cpIsAdmin) { openPartnerProfile(); return; }

        let inp = document.getElementById('groupAvatarFileInput');
        if (!inp) {
            inp = document.createElement('input');
            inp.type = 'file';
            inp.accept = 'image/*';
            inp.id = 'groupAvatarFileInput';
            inp.style.display = 'none';
            document.body.appendChild(inp);
        }
        inp.onchange = async () => {
            if (!inp.files || !inp.files.length) return;
            const conv2 = currentConv();
            const field = conv2.is_note ? 'note_avatar' : 'group_avatar';
            try {
                showToast(window.fuT('Uploading photo…'), 'p');
                const result = await uploadToCloudinary(inp.files[0], 'image');
                const { error } = await sb.from('conversations').update({ [field]: result.url })
                    .eq('id', conv2.id);
                if (error) throw error;
                conv2[field] = result.url;
                document.getElementById('cpAvatar').src = result.url;
                chatPartnerAvatar.src = result.url;
                renderConversations(convSearch.value);
                showToast(window.fuT('Photo updated'), 'g');
            } catch (err) {
                showToast('Failed to update avatar: ' + err.message, 'r');
            } finally {
                inp.value = '';
            }
        };
        inp.click();
    };

    window.startEditChatName = function() {
        const conv = currentConv();
        if (!conv || (!conv.is_group && !conv.is_note)) return;
        document.getElementById('cpNameDisplay').style.display = 'none';
        const input = document.getElementById('cpNameInput');
        input.style.display = 'block';
        input.value = conv.is_note ? (conv.note_name || 'My Note') : (conv.group_name || '');
        input.focus();
    };
    window.saveChatName = async function() {
        const input = document.getElementById('cpNameInput');
        const disp = document.getElementById('cpNameDisplay');
        const newName = input.value.trim();
        input.style.display = 'none';
        disp.style.display = 'flex';
        const conv = currentConv();
        const currentName = conv?.is_note ? conv.note_name : conv?.group_name;
        if (!conv || !newName || newName === currentName) return;
        const field = conv.is_note ? 'note_name' : 'group_name';
        const { error } = await sb.from('conversations').update({ [field]: newName }).eq('id', conv.id);
        if (error) { showToast(window.fuT('Failed to rename'), 'r'); return; }
        conv[field] = newName;
        document.getElementById('cpNameText').textContent = newName;
        chatPartnerName.textContent = newName;
        renderConversations(convSearch.value);
        showToast(window.fuT('Name updated'), 'g');
    };

    window.toggleMuteChat = async function(muted) {
        const conv = currentConv();
        if (!conv) return;
        let list = new Set(conv.muted_by || []);
        if (muted) list.add(currentUserId);
        else list.delete(currentUserId);
        const arr = Array.from(list);
        const { error } = await sb.from('conversations').update({ muted_by: arr }).eq('id', conv.id);
        if (!error) { conv.muted_by = arr;
            showToast(muted ? 'Notifications muted' : 'Notifications unmuted', 'g'); } else document.getElementById(
            'cpMuteToggle').checked = !muted;
    };

    // ═══ B1: modern confirm modal with icons (CHANGE M2) ═══
    const CONFIRM_ICONS = {
        block: '<circle cx="12" cy="12" r="10"/><line x1="4.9" y1="4.9" x2="19.1" y2="19.1"/>',
        trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
        logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
        user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/>',
        info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'
    };

    window.fuConfirm = function({ title, message, confirmText = 'Confirm', cancelText = 'Cancel', danger = false, icon = 'info' }) {
        return new Promise(resolve => {
            const old = document.getElementById('fuSaasConfirm');
            if (old) old.remove();
            const m = document.createElement('div');
            m.id = 'fuSaasConfirm';
            m.className = 'saas-modal';
            m.innerHTML = `
                <div class="saas-backdrop"></div>
                <div class="saas-card" role="dialog" aria-modal="true">
                    <div class="saas-ico ${danger ? 'danger' : ''}">
                        <svg viewBox="0 0 24 24">${CONFIRM_ICONS[icon] || CONFIRM_ICONS.info}</svg>
                    </div>
                    <h3>${escapeHtml(title)}</h3>
                    <p>${escapeHtml(message)}</p>
                    <div class="saas-actions">
                        <button class="saas-btn ghost" data-r="0">${escapeHtml(cancelText)}</button>
                        <button class="saas-btn ${danger ? 'danger' : 'primary'}" data-r="1">${escapeHtml(confirmText)}</button>
                    </div>
                </div>`;
            document.body.appendChild(m);
            let finished = false;
            const done = v => {
                if (finished) return;
                finished = true;
                document.removeEventListener('keydown', onKey);
                m.classList.remove('open');
                setTimeout(() => m.remove(), 220);
                resolve(v);
            };
            const onKey = e => { if (e.key === 'Escape') done(false); };
            document.addEventListener('keydown', onKey);
            m.addEventListener('click', e => {
                if (e.target.classList.contains('saas-backdrop')) return done(false);
                const b = e.target.closest('[data-r]');
                if (b) done(b.dataset.r === '1');
            });
            requestAnimationFrame(() => m.classList.add('open'));
        });
    };

    window.blockUser = async function(targetUserId) {
        const ok = await window.fuConfirm({
            icon: 'block',
            title: 'Block this user?',
            message: 'They won’t be able to message you, and you won’t see their messages. You can unblock them anytime from Settings → Blocked Users.',
            confirmText: 'Block',
            danger: true
        });
        if (!ok) return;
        try {
            const { error } = await sb.from('user_blocks').insert({ blocker_id: currentUserId, blocked_id: targetUserId });
            if (error) throw error;
            showToast(window.fuT('User blocked'), 'g');
            closeChatProfileModal();
            await loadConversations();
            renderConversations(convSearch.value);
        } catch (err) {
            if (err.code === '23505') { showToast(window.fuT('Already blocked'), 'o'); return; }
            showToast(window.fuT('Failed to block user'), 'r');
        }
    };

    window.unblockUser = async function(targetUserId) {
        const ok = await window.fuConfirm({
            icon: 'user',
            title: 'Unblock this user?',
            message: 'They’ll be able to message you again.',
            confirmText: 'Unblock'
        });
        if (!ok) return;
        try {
            const { error } = await sb.from('user_blocks').delete()
                .eq('blocker_id', currentUserId).eq('blocked_id', targetUserId);
            if (error) throw error;
            showToast(window.fuT('User unblocked'), 'g');
            closeChatProfileModal();
        } catch (err) { showToast(window.fuT('Failed to unblock user'), 'r'); }
    };
    // ═══ end CHANGE M2 ═══

    async function isUserBlocked(targetUserId) {
        const { data } = await sb.from('user_blocks').select('id')
            .eq('blocker_id', currentUserId).eq('blocked_id', targetUserId).maybeSingle();
        return !!data;
    }

    window.handleBlockRowClick = function() { /* wired in populateChatProfileModal */ };

    window.openEditGroupInfo = function() {
        const conv = currentConv();
        if (!conv || !conv.is_group || conv.is_note) return;
        const canEdit = cpIsAdmin || conv.permissions?.edit_group_info === 'everyone';
        if (!canEdit) { showToast(window.fuT('Only admins can edit this group'), 'o'); return; }
        document.getElementById('editGroupNameInput').value = conv.group_name || '';
        document.getElementById('editGroupDescInput').value = conv.group_description || '';
        document.getElementById('editGroupInfoScreen').classList.add('open');
    };

    window.closeEditGroupInfo = function() {
        document.getElementById('editGroupInfoScreen').classList.remove('open');
    };

    window.saveGroupInfo = async function() {
        const conv = currentConv();
        if (!conv) return;
        const newName = document.getElementById('editGroupNameInput').value.trim();
        const newDesc = document.getElementById('editGroupDescInput').value.trim();
        if (!newName) { showToast(window.fuT('Group name cannot be empty'), 'o'); return; }

        const oldName = conv.group_name;
        const oldDesc = conv.group_description || '';

        try {
            const { error } = await sb.rpc('update_group_info', {
                p_conversation_id: conv.id,
                p_name: newName,
                p_description: newDesc
            });
            if (error) throw error;

            conv.group_name = newName;
            conv.group_description = newDesc;
            closeEditGroupInfo();
            renderConversations(convSearch.value);
            document.getElementById('cpNameText').textContent = newName;
            chatPartnerName.textContent = newName;

            const myName = getDisplayName(currentUserProfile || {}) || 'You';
            if (oldName !== newName) {
                await postSystemMessage(conv.id, `${myName} changed the group name to "${newName}"`);
            }
            if (oldDesc !== newDesc) {
                await postSystemMessage(conv.id, `${myName} updated the group description`);
            }
            showToast(window.fuT('Group updated'), 'g');
        } catch (err) {
            showToast(err.message || 'Failed to update group', 'r');
        }
    };

    window.openGroupPermissions = async function() {
        const conv = currentConv();
        if (!conv || !conv.is_group || conv.is_note) return;
        if (!cpIsAdmin) { showToast(window.fuT('Only admins can manage permissions'), 'o'); return; }

        const perms = conv.permissions || {};
        const list = document.getElementById('permissionsList');
        list.innerHTML = PERMISSION_DEFS.map(p => `
                    <div class="perm-row">
                        <div class="perm-info">
                            <div class="perm-label">${p.label}</div>
                            <div class="perm-desc">${p.desc}</div>
                        </div>
                        <div class="perm-toggle-group">
                            <button class="perm-opt ${perms[p.key] !== 'everyone' ? 'active' : ''}" onclick="updatePermission('${p.key}','admins')">Admins</button>
                            <button class="perm-opt ${perms[p.key] === 'everyone' ? 'active' : ''}" onclick="updatePermission('${p.key}','everyone')">Everyone</button>
                        </div>
                    </div>
                `).join('') + `
                    <div class="perm-row" style="margin-top:10px;border-top:1px solid var(--brd);padding-top:16px;">
                        <div class="perm-info">
                            <div class="perm-label">Approve new members</div>
                            <div class="perm-desc">Admins must approve join requests</div>
                        </div>
                        <label class="switch">
                            <input type="checkbox" id="approveMembersToggle" ${perms.approve_new_members ? 'checked' : ''} onchange="updatePermission('approve_new_members', this.checked)">
                            <span class="slider"></span>
                        </label>
                    </div>
                `;
        document.getElementById('groupPermissionsScreen').classList.add('open');
    };

    window.closeGroupPermissions = function() {
        document.getElementById('groupPermissionsScreen').classList.remove('open');
    };

    window.updatePermission = async function(key, value) {
        const conv = currentConv();
        if (!conv) return;
        const updated = { ...(conv.permissions || {}), [key]: value };
        try {
            const { error } = await sb.from('conversations').update({ permissions: updated }).eq('id', conv.id);
            if (error) throw error;
            conv.permissions = updated;
            openGroupPermissions();
        } catch (err) {
            showToast(window.fuT('Failed to update permission'), 'r');
        }
    };

    window.openAddMembersScreen = async function() {
        const conv = currentConv();
        if (!conv || !conv.is_group || conv.is_note) return;
        const canAdd = cpIsAdmin || conv.permissions?.add_members === 'everyone';
        if (!canAdd) { showToast(window.fuT('Only admins can add members here'), 'o'); return; }

        amSelectedIds = new Set();
        amAllUsersProfileCache = {};
        amAddAsAdmin = false;
        document.getElementById('amAddAsAdminToggle').checked = false;
        document.getElementById('amAddAsAdminToggle2').checked = false;
        document.getElementById('amDoneBtn').textContent = window.fuT('Add (0)');
        document.getElementById('amDoneBtn').disabled = true;
        document.getElementById('amAllUsersSearchInput').value = '';
        document.getElementById('amAllUsersList').innerHTML =
            '<div class="fu-empty-tab" data-i18n=&#83;&#101;&#97;&#114;&#99;&#104;&#32;&#102;&#111;&#114;&#32;&#97;&#110;&#121;&#111;&#110;&#101;&#32;&#111;&#110;&#32;&#70;&#114;&#101;&#101;&#85;&#112;&#112;&#101;&#114;&#32;&#116;&#111;&#32;&#97;&#100;&#100;&#32;&#116;&#104;&#101;&#109;&#46;>Search for anyone on FreeUpper to add them.</div>';
        switchAddMembersTab('people');

        groupMembersCache = await loadGroupMembers(conv.id);
        const existingMemberIds = new Set(groupMembersCache.map(m => m.user_id));
        const { data: friends } = await sb
            .from('friends')
            .select('friend_id, profiles!friends_friend_id_fkey(id, username, display_name, avatar_url)')
            .eq('user_id', currentUserId);

        amFriendsCache = (friends || [])
            .map(f => f.profiles)
            .filter(p => p && !existingMemberIds.has(p.id));

        renderAddMembersList(amFriendsCache);
        document.getElementById('addMembersScreen').classList.add('open');
    };

    window.closeAddMembersScreen = function() {
        document.getElementById('addMembersScreen').classList.remove('open');
    };

    window.switchAddMembersTab = function(tab) {
        document.querySelectorAll('.am-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
        document.getElementById('amPeoplePanel').classList.toggle('hidden', tab !== 'people');
        document.getElementById('amAllUsersPanel').classList.toggle('hidden', tab !== 'allusers');
        document.getElementById('amInvitePanel').classList.toggle('hidden', tab !== 'invite');
        if (tab === 'invite') loadInviteLink();
    };

    function renderAddMembersList(list) {
        const container = document.getElementById('amFriendsList');
        if (!list.length) {
            container.innerHTML =
                '<p style="text-align:center;color:var(--muted);padding:30px 20px;font-size:.85rem;">No friends available to add.</p>';
            return;
        }
        container.innerHTML = list.map(p => `
                    <div class="am-friend-row ${amSelectedIds.has(p.id) ? 'selected' : ''}" onclick="toggleAmSelect('${p.id}')">
                        <img src="${getAvatar(p)}" ${avatarErrAttr()}>
                        <div class="am-friend-info">
                            <div class="am-friend-name">${escapeHtml(getDisplayName(p))}</div>
                            <div class="am-friend-handle">@${escapeHtml(p.username || '')}</div>
                        </div>
                        <div class="am-friend-check"><svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg></div>
                    </div>
                `).join('');
    }

    window.filterAddMembersList = function(query) {
        const q = query.trim().toLowerCase();
        const filtered = !q ? amFriendsCache : amFriendsCache.filter(p =>
            (p.display_name || p.username || '').toLowerCase().includes(q) ||
            (p.username || '').toLowerCase().includes(q)
        );
        renderAddMembersList(filtered);
    };

    window.toggleAmSelect = function(userId) {
        if (amSelectedIds.has(userId)) amSelectedIds.delete(userId);
        else amSelectedIds.add(userId);
        const activeTab = document.querySelector('.am-tab.active')?.dataset.tab;
        if (activeTab === 'allusers') {
            runAmAllUsersSearch(document.getElementById('amAllUsersSearchInput').value.trim());
        } else {
            filterAddMembersList(document.getElementById('amSearchInput').value);
        }
        const btn = document.getElementById('amDoneBtn');
        btn.textContent = `Add (${amSelectedIds.size})`;
        btn.disabled = amSelectedIds.size === 0;
    };

    window.onAmAllUsersSearchInput = function(value) {
        clearTimeout(amAllUsersSearchDebounce);
        const q = value.trim();
        const list = document.getElementById('amAllUsersList');
        if (!q) {
            list.innerHTML = '<div class="fu-empty-tab" data-i18n=&#83;&#101;&#97;&#114;&#99;&#104;&#32;&#102;&#111;&#114;&#32;&#97;&#110;&#121;&#111;&#110;&#101;&#32;&#111;&#110;&#32;&#70;&#114;&#101;&#101;&#85;&#112;&#112;&#101;&#114;&#32;&#116;&#111;&#32;&#97;&#100;&#100;&#32;&#116;&#104;&#101;&#109;&#46;>Search for anyone on FreeUpper to add them.</div>';
            return;
        }
        list.innerHTML = Array.from({ length: 3 }).map(() => `
            <div class="u-skeleton">
                <div class="u-skeleton-av"></div>
                <div class="u-skeleton-lines"><div class="u-skeleton-name"></div><div class="u-skeleton-sub"></div></div>
            </div>
        `).join('');
        amAllUsersSearchDebounce = setTimeout(() => runAmAllUsersSearch(q), 280);
    };

    async function runAmAllUsersSearch(q) {
        const myToken = ++amAllUsersSearchToken;
        const list = document.getElementById('amAllUsersList');
        const existingMemberIds = new Set(groupMembersCache.map(m => m.user_id));
        try {
            const { data, error } = await sb
                .from('profiles')
                .select('id, display_name, username, avatar_url, verified_status')
                .neq('id', currentUserId)
                .or(`display_name.ilike.%${q}%,username.ilike.%${q}%`)
                .limit(30);
            if (myToken !== amAllUsersSearchToken) return;
            if (error) throw error;

            const results = (data || []).filter(p => !existingMemberIds.has(p.id));
            results.forEach(p => { amAllUsersProfileCache[p.id] = p; });

            if (!results.length) {
                list.innerHTML = '<div class="fu-empty-tab">No users found.</div>';
                return;
            }
            list.innerHTML = results.map(p => `
                <div class="am-friend-row ${amSelectedIds.has(p.id) ? 'selected' : ''}" onclick="toggleAmSelect('${p.id}')">
                    <img src="${getAvatar(p)}" ${avatarErrAttr()}>
                    <div class="am-friend-info">
                        <div class="am-friend-name">${escapeHtml(getDisplayName(p))} ${getVerifiedBadge(p.verified_status)}</div>
                        <div class="am-friend-handle">@${escapeHtml(p.username || '')}</div>
                    </div>
                    <div class="am-friend-check"><svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg></div>
                </div>
            `).join('');
        } catch (err) {
            if (myToken === amAllUsersSearchToken) {
                list.innerHTML = '<div class="fu-empty-tab">Search failed. Please try again.</div>';
            }
        }
    }

    window.confirmAddMembers = async function() {
        const conv = currentConv();
        if (!conv || amSelectedIds.size === 0) return;

        const rows = Array.from(amSelectedIds).map(uid => ({
            conversation_id: conv.id, user_id: uid, role: amAddAsAdmin ? 'admin' : 'member'
        }));
        try {
            const { error } = await sb.from('conversation_members').insert(rows);
            if (error) {
                if (error.code === '23505') {
                    showToast(window.fuT('One or more selected users are already in this group'), 'o');
                    closeAddMembersScreen();
                    openMembersScreen(conv.id);
                    return;
                }
                throw error;
            }

            const allProfiles = { ...amAllUsersProfileCache };
            amFriendsCache.forEach(p => { allProfiles[p.id] = p; });
            const names = Array.from(amSelectedIds)
                .map(id => allProfiles[id])
                .filter(Boolean)
                .map(p => getDisplayName(p));
            const myName = getDisplayName(currentUserProfile || {}) || 'You';
            await postSystemMessage(conv.id, `${myName} added ${names.join(', ')} to the group`);

            closeAddMembersScreen();
            showToast(`${amSelectedIds.size} member${amSelectedIds.size > 1 ? 's' : ''} added`, 'g');
            openMembersScreen(conv.id);
        } catch (err) {
            showToast(err.message || 'Failed to add members', 'r');
        }
    };

    async function loadInviteLink() {
        const conv = currentConv();
        if (!conv) return;
        const canInvite = cpIsAdmin || conv.permissions?.invite_via_link === 'everyone';
        if (!canInvite) {
            document.getElementById('amInviteLinkText').textContent = window.fuT('Only admins can generate invite links');
            document.getElementById('amQrImg').src = '';
            return;
        }
        try {
            const { data: code, error } = await sb.rpc('get_or_create_invite_code', { p_conversation_id: conv.id });
            if (error) throw error;
            currentInviteLink = `https://www.freeupper.com/join/${code}`;
            document.getElementById('amInviteLinkText').textContent = currentInviteLink;
            document.getElementById('amQrImg').src =
                `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(currentInviteLink)}`;
            document.getElementById('amApprovalNote').textContent =
                conv.permissions?.approve_new_members ? ' (pending admin approval)' : '';
        } catch (err) {
            document.getElementById('amInviteLinkText').textContent = err.message || 'Failed to generate link';
        }
    }

    window.copyInviteLink = async function() {
        if (!currentInviteLink) return;
        try {
            await navigator.clipboard.writeText(currentInviteLink);
            showToast(window.fuT('Link copied'), 'g');
        } catch (err) { showToast(window.fuT('Failed to copy'), 'r'); }
    };

    window.shareInviteLink = async function() {
        if (!currentInviteLink) return;
        const conv = currentConv();
        try {
            if (navigator.share) {
                await navigator.share({ title: conv?.group_name || 'FreeUpper Group', text: 'Join my group on FreeUpper',
                    url: currentInviteLink });
            } else {
                await navigator.clipboard.writeText(currentInviteLink);
                showToast(window.fuT('Link copied to clipboard'), 'g');
            }
        } catch (err) {
            if (err.name !== 'AbortError') showToast(window.fuT('Share failed'), 'r');
        }
    };

    const REPORT_REASONS = [
        'Spam',
        'Harassment or bullying',
        'Hate speech',
        'Nudity or sexual content',
        'Violence or dangerous content',
        'Scam or fraud',
        'Impersonation',
        'Something else'
    ];
    let selectedReportReason = null;

    // ═══ B2: report — enable submit when reason OR details typed ═══
    function syncReportBtn() {
        const typed = document.getElementById('reportDetailsInput').value.trim().length > 0;
        const ready = !!selectedReportReason || typed;
        const b = document.getElementById('reportSubmitBtn');
        b.disabled = !ready;
        b.classList.toggle('ready', ready);
    }
    window.onReportDetailsInput = syncReportBtn;

    window.openReportModal = function() {
        const conv = currentConv();
        if (!conv) return;
        selectedReportReason = null;
        document.getElementById('reportDetailsInput').value = '';
        document.getElementById('reportContextLabel').textContent =
            conv.is_group ? 'Why are you reporting this group?' : 'Why are you reporting this chat?';
        document.getElementById('reportReasonsList').innerHTML = REPORT_REASONS.map(r => `
            <div class="report-reason-row" onclick="selectReportReason(this, '${r.replace(/'/g, "\\'")}')">
                <div class="rr-radio"></div>
                <span>${r}</span>
            </div>`).join('');
        syncReportBtn();
        document.getElementById('reportModal').classList.add('open');
    };

    window.closeReportModal = function() {
        document.getElementById('reportModal').classList.remove('open');
    };

    window.selectReportReason = function(el, reason) {
        document.querySelectorAll('.report-reason-row').forEach(r => r.classList.remove('selected'));
        el.classList.add('selected');
        selectedReportReason = reason;
        syncReportBtn();
    };

    window.submitReport = async function() {
        const conv = currentConv();
        if (!conv) return;
        const details = document.getElementById('reportDetailsInput').value.trim();
        const reason = selectedReportReason || (details ? 'Something else' : null);
        if (!reason) { showToast(window.fuT('Please select a reason'), 'o'); return; }
        try {
            const { error } = await sb.from('chat_reports').insert({
                reporter_id: currentUserId,
                conversation_id: conv.id,
                reported_user_id: conv.is_group ? null : (conv.otherUser?.id || null),
                reason: reason,
                details: details || null
            });
            if (error) throw error;
            closeReportModal();
            showToast(window.fuT('Report submitted. Thank you.'), 'g');
        } catch (err) {
            showToast(window.fuT('Failed to submit report'), 'r');
        }
    };

    // Drag-down-to-dismiss for any .saas-sheet
    function bindSheetSwipe(sheetId, onClose) {
        const sheet = document.getElementById(sheetId);
        const panel = sheet && sheet.querySelector('.saas-panel');
        if (!panel) return;
        let startY = 0, dy = 0, tracking = false, dragging = false;
        panel.addEventListener('touchstart', e => {
            if (e.touches.length !== 1) return;
            startY = e.touches[0].clientY; dy = 0; tracking = true; dragging = false;
        }, { passive: true });
        panel.addEventListener('touchmove', e => {
            if (!tracking) return;
            const d = e.touches[0].clientY - startY;
            if (!dragging) {
                if (d > 6 && panel.scrollTop <= 0) dragging = true; else return;
            }
            dy = Math.max(0, d);
            panel.style.transition = 'none';
            panel.style.transform = 'translateY(' + dy + 'px)';
            e.preventDefault();
        }, { passive: false });
        const end = () => {
            if (!tracking) return;
            tracking = false;
            if (!dragging) return;
            dragging = false;
            panel.style.transition = '';
            if (dy > 110) {
                panel.style.transform = 'translateY(100%)';
                onClose();
                setTimeout(() => { panel.style.transform = ''; }, 320);
            } else {
                panel.style.transform = '';
            }
        };
        panel.addEventListener('touchend', end);
        panel.addEventListener('touchcancel', end);
    }
    bindSheetSwipe('reportModal', () => window.closeReportModal());
    // ═══ end B2 ═══

    window.openDisappearingScreen = function() {
        const conv = currentConv();
        if (!conv) return;
        const current = conv.disappearing_duration || 0;
        document.getElementById('disappearingOptionsList').innerHTML = DISAPPEARING_OPTIONS.map(o => `
                    <div class="disap-option-row ${current === o.seconds ? 'selected' : ''}" onclick="setDisappearingDuration(${o.seconds})">
                        <span>${o.label}</span>
                        <div class="rr-radio"></div>
                    </div>
                `).join('');
        document.getElementById('disappearingScreen').classList.add('open');
    };

    window.closeDisappearingScreen = function() {
        document.getElementById('disappearingScreen').classList.remove('open');
    };

    window.setDisappearingDuration = async function(seconds) {
        const conv = currentConv();
        if (!conv) return;
        try {
            const { error } = await sb.from('conversations').update({ disappearing_duration: seconds }).eq('id',
                conv.id);
            if (error) throw error;
            conv.disappearing_duration = seconds;

            const myName = getDisplayName(currentUserProfile || {}) || 'You';
            const label = DISAPPEARING_OPTIONS.find(o => o.seconds === seconds)?.label || 'Off';
            await postSystemMessage(conv.id, seconds === 0 ?
                `${myName} turned off disappearing messages` :
                `${myName} set disappearing messages to ${label}`);

            const badgeEl = document.getElementById('disapHeaderBadge');
            if (badgeEl) badgeEl.classList.toggle('hidden', !(seconds > 0));

            closeDisappearingScreen();
            showToast(window.fuT('Disappearing messages updated'), 'g');
        } catch (err) {
            showToast(window.fuT('Failed to update setting'), 'r');
        }
    };

    window.openGroupMembersFromProfile = function() {
        const conv = currentConv();
        if (conv) openMembersScreen(conv.id);
    };

    window.openMembersScreen = async function(convId) {
        const members = await loadGroupMembers(convId);
        groupMembersCache = members;
        const isCallerOwner = members.some(m => m.user_id === currentUserId && m.role === 'owner');
        document.getElementById('fuMembersList').innerHTML = members.map(m => renderMemberRow(m, isCallerOwner))
            .join('');
        document.getElementById('fuMembersScreen').classList.add('open');
    };

    window.closeMembersScreen = function() {
        document.getElementById('fuMembersScreen').classList.remove('open');
    };

    async function loadGroupMembers(convId) {
        const { data: memberRows, error: memErr } = await sb
            .from('conversation_members')
            .select('user_id, role')
            .eq('conversation_id', convId);
        if (memErr) {
            console.error('members fetch error:', memErr);
            showToast(window.fuT('Failed to load members'), 'r');
            return [];
        }
        const userIds = (memberRows || []).map(m => m.user_id);
        let profileMap = {};
        if (userIds.length) {
            const { data: profiles, error: profErr } = await sb
                .from('profiles')
                .select('id, username, display_name, display_username, avatar_url, verified_status')
                .in('id', userIds);
            if (profErr) console.error('profiles fetch error:', profErr);
            (profiles || []).forEach(p => { profileMap[p.id] = p; });
        }
        return (memberRows || []).map(m => ({
            user_id: m.user_id,
            role: m.role,
            profiles: profileMap[m.user_id] || null
        }));
    }

    function renderMemberRow(member, isCallerOwner) {
        const p = member.profiles || {};
        const isOwner = member.role === 'owner';
        const isAdmin = member.role === 'admin';
        const isSelf = member.user_id === currentUserId;

        let actionHtml = '';
        if (isCallerOwner && !isOwner && !isSelf) {
            actionHtml = isAdmin ?
                `<button class="member-action-btn" onclick="demoteMember('${member.user_id}')">Remove admin</button>` :
                `<button class="member-action-btn" onclick="promoteMember('${member.user_id}')">Make admin</button>`;
        }

        return `
                    <div class="member-row">
                        <img class="member-avatar" src="${getAvatar(p)}" ${avatarErrAttr()} onclick="window.Router.openProfile('${p.id}')">
                        <div class="member-info" onclick="window.Router.openProfile('${p.id}')">
                            <div class="member-name">${escapeHtml(getDisplayName(p))} ${getVerifiedBadge(p.verified_status)} ${isSelf ? ' (You)' : ''}</div>
                            <div class="member-role">${isOwner ? 'Owner' : (isAdmin ? 'Admin' : 'Member')}</div>
                        </div>
                        ${actionHtml}
                    </div>
                `;
    }

    window.promoteMember = async function(userId) {
        const conv = currentConv();
        if (!conv) return;
        try {
            const { error } = await sb.rpc('set_member_role', {
                p_conversation_id: conv.id, p_target_user_id: userId, p_new_role: 'admin'
            });
            if (error) throw error;
            const member = groupMembersCache.find(m => m.user_id === userId);
            const name = member ? getDisplayName(member.profiles || {}) : 'A member';
            await postSystemMessage(conv.id, `${name} was made an admin`);
            showToast(window.fuT('Member promoted to admin'), 'g');
            openMembersScreen(conv.id);
        } catch (err) {
            showToast(err.message || 'Failed to promote member', 'r');
        }
    };

    window.demoteMember = async function(userId) {
        const conv = currentConv();
        if (!conv) return;
        try {
            const { error } = await sb.rpc('set_member_role', {
                p_conversation_id: conv.id, p_target_user_id: userId, p_new_role: 'member'
            });
            if (error) throw error;
            const member = groupMembersCache.find(m => m.user_id === userId);
            const name = member ? getDisplayName(member.profiles || {}) : 'A member';
            await postSystemMessage(conv.id, `${name} is no longer an admin`);
            showToast(window.fuT('Admin removed'), 'g');
            openMembersScreen(conv.id);
        } catch (err) {
            showToast(err.message || 'Failed to update member', 'r');
        }
    };

    // ═══ B3: removeMemberFromGroup uses SaaS confirm ═══
    window.removeMemberFromGroup = async function(userId, name) {
        if (!(await window.fuConfirm({
            icon: 'user', title: 'Remove member?',
            message: `${name} will be removed from this group.`,
            confirmText: 'Remove', danger: true
        }))) return;
        const conv = currentConv();
        if (!conv) return;
        try {
            const { error } = await sb.from('conversation_members').delete().eq('conversation_id', conv.id).eq(
                'user_id', userId);
            if (error) throw error;
            openMembersScreen(conv.id);
            showToast(`Removed ${name}`, 'g');
        } catch (err) { showToast(window.fuT('Failed to remove member'), 'r'); }
    };

    // ═══ B3: leaveGroup uses SaaS confirm ═══
    window.leaveGroup = async function() {
        const conv = currentConv();
        if (!conv) return;
        if (!(await window.fuConfirm({
            icon: 'logout', title: 'Leave group?',
            message: `You’ll stop receiving messages from “${conv.group_name || 'this group'}”.`,
            confirmText: 'Leave', danger: true
        }))) return;
        try {
            const { error } = await sb.from('conversation_members').delete().eq('conversation_id', conv.id).eq(
                'user_id', currentUserId);
            if (error) throw error;
            closeChatProfileModal();
            showToast(window.fuT('You left the group'), 'g');
            closeChatView();
            await loadConversations();
        } catch (err) { showToast(window.fuT('Failed to leave group'), 'r'); }
    };
    // ═══ end B3 ═══

    window.openChatThemeModal = function() {
        document.getElementById('fuThemeScreen').classList.add('open');
        renderThemePresetGrid();
        const conv = currentConv();
        const dot = document.getElementById('fuThemeBubbleDot');
        const c = FU_BUBBLE_COLORS.find(x => x.id === getMyBubbleColor(conv)) || FU_BUBBLE_COLORS[0];
        dot.style.background = c.preview;
    };
    window.closeChatThemeModal = function() {
        document.getElementById('fuThemeScreen').classList.remove('open');
    };

    function renderThemePresetGrid() {
        const conv = currentConv();
        const grid = document.getElementById('fuThemePresetGrid');
        grid.innerHTML = FU_WALLPAPER_PRESETS.map(t => {
            const active = (conv?.theme_url || null) === t.url;
            const bg = t.url ? `<img src="${t.url}" alt="${t.label}">` : '';
            return `
                        <div class="fu-theme-card ${active ? 'active' : ''}" onclick="applyThemePreset('${t.id}')" style="background:${t.url ? 'transparent' : 'var(--bg2)'};">
                            ${bg}
                            ${active ? '<div class="fu-check"><i class="ri-check-line"></i></div>' : ''}
                            <div class="fu-bubble-preview" style="background:var(--p);"></div>
                        </div>`;
        }).join('');
    }
    window.applyThemePreset = async function(presetId) {
        const preset = FU_WALLPAPER_PRESETS.find(p => p.id === presetId);
        await setChatWallpaper(preset.url);
        renderThemePresetGrid();
    };

    window.openWallpaperModal = function() {
        document.getElementById('fuThemeScreen').classList.remove('open');
        document.getElementById('fuWallpaperScreen').classList.add('open');
        renderWallpaperPresetGrid();
        document.getElementById('fuWallpaperColorGrid').classList.add('hidden');
    };
    window.closeWallpaperModal = function() {
        document.getElementById('fuWallpaperScreen').classList.remove('open');
        document.getElementById('fuThemeScreen').classList.add('open');
    };

    function renderWallpaperPresetGrid() {
        const conv = currentConv();
        const grid = document.getElementById('fuWallpaperPresetGrid');
        grid.innerHTML = FU_WALLPAPER_PRESETS.map(t => {
            const active = (conv?.theme_url || null) === t.url;
            const bg = t.url ? `<img src="${t.url}" alt="${t.label}">` : '';
            return `
                        <div class="fu-theme-card ${active ? 'active' : ''}" onclick="applyThemePreset('${t.id}');renderWallpaperPresetGrid();" style="background:${t.url ? 'transparent' : 'var(--bg2)'};">
                            ${bg}${active ? '<div class="fu-check"><i class="ri-check-line"></i></div>' : ''}
                        </div>`;
        }).join('');
    }
    window.showWallpaperColorGrid = function() {
        const conv = currentConv();
        const grid = document.getElementById('fuWallpaperColorGrid');
        grid.classList.remove('hidden');
        grid.innerHTML = FU_WALLPAPER_COLORS.map(hex => {
            const active = conv?.theme_url === ('solid:' + hex);
            return `<div class="fu-swatch ${active ? 'active' : ''}" style="background:${hex};" onclick="setChatWallpaper('solid:${hex}')">${active ? '<div class="fu-check"><i class="ri-check-line"></i></div>' : ''}</div>`;
        }).join('');
    };
    window.chooseWallpaperFromPhotos = function() {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = 'image/*';
        inp.onchange = async () => {
            if (!inp.files || !inp.files.length) return;
            try {
                showToast(window.fuT('Uploading wallpaper...'), 'p');
                const result = await uploadToCloudinary(inp.files[0], 'image');
                await setChatWallpaper(result.url);
                renderWallpaperPresetGrid();
            } catch (err) { showToast('Wallpaper upload failed: ' + err.message, 'r'); }
        };
        inp.click();
    };

    async function setChatWallpaper(bg) {
        const conv = currentConv();
        if (!conv) return;
        const { error } = await sb.from('conversations').update({ theme_url: bg }).eq('id', conv.id);
        if (error) { console.error('wallpaper update error:', error);
            showToast(window.fuT('Failed to update wallpaper'), 'r'); return; }
        conv.theme_url = bg;
        const idx = conversations.findIndex(c => c.id === conv.id);
        if (idx !== -1) conversations[idx].theme_url = bg;
        applyChatBackground(bg);
        showToast(window.fuT('Wallpaper updated'), 'g');
    }

    window.openBubbleColorModal = function() {
        document.getElementById('fuThemeScreen').classList.remove('open');
        document.getElementById('fuBubbleScreen').classList.add('open');
        renderBubbleColorGrid();
    };
    window.closeBubbleColorModal = function() {
        document.getElementById('fuBubbleScreen').classList.remove('open');
        document.getElementById('fuThemeScreen').classList.add('open');
    };

    function renderBubbleColorGrid() {
        const grid = document.getElementById('bubbleColorGrid');
        if (!grid) return;
        grid.innerHTML = FU_BUBBLE_COLORS.map(c => `
                    <div class="bubble-color-swatch ${c.id === getMyBubbleColor(currentConv()) ? 'selected' : ''}" data-color-id="${c.id}" style="background:${c.preview};"></div>
                `).join('');
        grid.onclick = function(e) {
            const swatch = e.target.closest('.bubble-color-swatch');
            if (!swatch) return;
            const colorId = swatch.dataset.colorId;
            if (colorId) setBubbleColor(colorId);
        };
    }

    window.setBubbleColor = async function(colorId) {
        const conv = currentConv();
        if (!conv) return;
        const updatedMap = { ...(conv.bubble_color && typeof conv.bubble_color === 'object' ? conv.bubble_color : {}), [currentUserId]: colorId };
        applyBubbleColor(colorId);
        conv.bubble_color = updatedMap;
        renderBubbleColorGrid();
        const { error } = await sb.from('conversations').update({ bubble_color: updatedMap }).eq('id', conv.id);
        if (error) {
            console.error('bubble color update error:', error);
            showToast(window.fuT('Failed to save bubble color'), 'r');
            return;
        }
        const idx = conversations.findIndex(c => c.id === conv.id);
        if (idx !== -1) conversations[idx].bubble_color = updatedMap;
        showToast(window.fuT('Bubble color updated'), 'g');
    };

    function applyBubbleColor(colorId) {
        const c = FU_BUBBLE_COLORS.find(x => x.id === colorId) || FU_BUBBLE_COLORS[0];
        messagesArea.style.setProperty('--bubble-color', c.preview);
    }

    // ═══ B5: Shared media / Links / Docs / Voice + Saved + Starred ═══
    function renderLinkPreviewItem(preview, url) {
        return `<div class="fu-link-row" data-open-url="${escapeHtml(url).replace(/"/g, '&quot;')}">
                    ${preview.image ? `<img class="fu-link-thumb" src="${preview.image}" onerror="this.style.display='none'">` : `<div class="fu-doc-ico"><i class="ri-link"></i></div>`}
                    <div class="fu-link-info">
                        <div class="fu-link-title">${escapeHtml(preview.title || url)}</div>
                        <div class="fu-link-domain">${escapeHtml(preview.domain || preview.siteName || '')}</div>
                    </div>
                </div>`;
    }

    // ═══════════════════════════════════════════════════════════════════
    // ═══ CHANGE J2: Shared media screen, Saved, Starred (device storage) ═══
    // ═══════════════════════════════════════════════════════════════════
    const SAVED_PREFIX = 'fu_saved_v1_';
    const STARRED_PREFIX = 'fu_starred_v1_';
    const MEDIA_TABS = ['media', 'links', 'docs', 'voice'];
    const STAR_ICON = '<span class="msg-star" title="Starred"><svg viewBox="0 0 24 24"><polygon points="12 2 15.1 8.6 22 9.3 16.8 14 18.2 21 12 17.5 5.8 21 7.2 14 2 9.3 8.9 8.6 12 2"/></svg></span>';
    let mediaMode = 'all';      // 'all' | 'saved'
    let mediaTab = 'media';
    let mediaView = [];
    let starSetCache = null;
    let starFilter = 'all';

    // ---------- Saved storage ----------
    function readSaved() {
        try { return JSON.parse(localStorage.getItem(SAVED_PREFIX + currentUserId) || '[]'); } catch (e) { return []; }
    }
    function writeSaved(list) {
        try { localStorage.setItem(SAVED_PREFIX + currentUserId, JSON.stringify(list.slice(0, 500))); return true; }
        catch (e) { showToast('Could not save on this device', 'r'); return false; }
    }
    function savedKey(kind, url) { return selectedConversationId + '|' + kind + '|' + url; }
    function isSaved(kind, url) { const k = savedKey(kind, url); return readSaved().some(s => s.key === k); }
    function saveItem(item) {
        const list = readSaved();
        const key = savedKey(item.kind, item.url);
        if (list.some(s => s.key === key)) return true;
        list.unshift({ ...item, key, convId: selectedConversationId, savedAt: new Date().toISOString() });
        const ok = writeSaved(list);
        updateSavedCount();
        return ok;
    }
    function removeSaved(key) { writeSaved(readSaved().filter(s => s.key !== key)); updateSavedCount(); }
    function savedForConv(kind) { return readSaved().filter(s => s.convId === selectedConversationId && s.kind === kind); }

    // ---------- Starred storage ----------
    function readStarred() {
        try { return JSON.parse(localStorage.getItem(STARRED_PREFIX + currentUserId) || '[]'); } catch (e) { return []; }
    }
    function writeStarred(list) {
        starSetCache = null;
        try { localStorage.setItem(STARRED_PREFIX + currentUserId, JSON.stringify(list.slice(0, 1000))); return true; }
        catch (e) { showToast('Could not star on this device', 'r'); return false; }
    }
    function starredSet() {
        if (!starSetCache) starSetCache = new Set(readStarred().map(s => s.msgId));
        return starSetCache;
    }
    function isStarred(msgId) { return starredSet().has(msgId); }
    function starredIdsForConv() {
        return new Set(readStarred().filter(s => s.convId === selectedConversationId).map(s => s.msgId));
    }
    function updateSavedCount() {
        const s = document.getElementById('cpSavedCount');
        if (s) s.textContent = readSaved().filter(x => x.convId === selectedConversationId).length;
        const t = document.getElementById('cpStarredCount');
        if (t) t.textContent = readStarred().filter(x => x.convId === selectedConversationId).length;
    }

    // ---------- What can be saved from a message ----------
    function messageSaveItems(msg) {
        if (!msg || (msg.metadata && msg.metadata.view_once)) return [];
        const out = [];
        const mi = msg.metadata && msg.metadata.media_items;
        if (msg.message_type === 'media' && mi && mi.length) {
            mi.forEach(it => out.push({ kind: 'media', url: it.url, mediaType: it.type, msgId: msg.id, at: msg.created_at }));
        } else if (msg.message_type === 'image' || msg.message_type === 'video') {
            const urls = msg.media_urls && msg.media_urls.length ? msg.media_urls : (msg.media_url ? [msg.media_url] : []);
            urls.forEach(u => out.push({ kind: 'media', url: u, mediaType: msg.message_type, msgId: msg.id, at: msg.created_at }));
        } else if (msg.message_type === 'document' && msg.media_url) {
            const meta = msg.metadata || {};
            const name = meta.name || safeDecode(msg.media_url.split('?')[0].split('/').pop() || 'Document');
            out.push({ kind: 'doc', url: msg.media_url, name, ext: meta.ext || docExt(name), msgId: msg.id, at: msg.created_at });
        } else if (msg.message_type === 'voice' && msg.media_url) {
            out.push({ kind: 'voice', url: msg.media_url, dur: msg.voice_duration || 0, msgId: msg.id,
                who: resolveMsgSenderName(msg.sender_id), at: msg.created_at });
        }
        extractUrls(msg.text || '').slice(0, 5).forEach(u => {
            const p = (msg.link_previews || []).find(l => l.url === u) || {};
            let domain = p.domain || '';
            if (!domain) { try { domain = new URL(u).hostname.replace(/^www\./, ''); } catch (e) {} }
            out.push({ kind: 'link', url: u, title: p.title || u, image: p.image || '', domain, msgId: msg.id, at: msg.created_at });
        });
        return out;
    }

    // Toggle: saves, or un-saves if everything in the message is already saved
    window.saveMessageToChat = function(msgId) {
        const items = messageSaveItems(messages.find(m => m.id === msgId));
        if (!items.length) { showToast('Nothing to save in this message', 'o'); return; }
        const allSaved = items.every(i => isSaved(i.kind, i.url));
        if (allSaved) {
            items.forEach(i => removeSaved(savedKey(i.kind, i.url)));
            showToast('Removed from saved', 'o');
        } else {
            items.forEach(i => saveItem(i));
            showToast('Saved', 'g');
        }
    };

    window.saveDocFromViewer = function(url, msgId) {
        const msg = messages.find(m => m.id === msgId);
        const meta = (msg && msg.metadata) || {};
        const name = meta.name || safeDecode(url.split('?')[0].split('/').pop() || 'Document');
        if (isSaved('doc', url)) {
            removeSaved(savedKey('doc', url));
            showToast('Removed from saved', 'o');
        } else if (saveItem({ kind: 'doc', url, name, ext: meta.ext || docExt(name), msgId, at: msg && msg.created_at })) {
            showToast('Saved', 'g');
        }
    };

    // ---------- Star a message ----------
    window.toggleStarMessage = function(msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (!msg || (msg.metadata && msg.metadata.view_once)) return;
        let list = readStarred();
        const exists = list.some(s => s.msgId === msgId);
        if (exists) list = list.filter(s => s.msgId !== msgId);
        else list.unshift({ msgId, convId: selectedConversationId, starredAt: new Date().toISOString() });
        if (!writeStarred(list)) return;
        updateSavedCount();
        const st = messagesArea.scrollTop;
        renderMessages();
        messagesArea.scrollTop = st;
        showToast(exists ? 'Removed from starred' : 'Message starred', 'g');
    };

    // ---------- Shared Media / Links / Docs / Voice (also used by Saved) ----------
    window.openMediaLinksDocsModal = function(mode) {
        mediaMode = mode === 'saved' ? 'saved' : 'all';
        document.getElementById('fuMediaTitle').textContent = mediaMode === 'saved' ? 'Saved' : 'Shared Content';
        document.getElementById('fuMediaScreen').classList.add('open');
        window.switchMediaTab('media');
    };
    window.closeMediaLinksDocsModal = function() {
        document.getElementById('fuMediaScreen').classList.remove('open');
        updateSavedCount();
    };
    window.openSavedScreen = function() { window.openMediaLinksDocsModal('saved'); };
    window.closeSavedScreen = function() { window.closeMediaLinksDocsModal(); };

    async function prepSenderNames(rows) {
        const c = currentConv();
        if (c && c.is_group) await ensureGroupSenderNames(c.id, [...new Set(rows.map(r => r.sender_id))]);
    }

    function savedItems(tab) {
        const kind = { media: 'media', links: 'link', docs: 'doc', voice: 'voice' }[tab];
        return savedForConv(kind);
    }

    async function decryptSharedRows(convId, rows) {
        let out = rows || [];
        if (isPrivateTextConversation(convId) &&
            out.some(row => row.encryption_version === 1 || row.encryption_version === 2)) {
            const security = await privateTextApi();
            out = await security.decrypt({ sb, userId: currentUserId, conversationId: convId, rows: out });
            for (const row of out) {
                prepareEncryptedMediaRow(row);
                const items = row.metadata?.media_items || [];
                if (!row.metadata?.view_once)
                    await Promise.allSettled(items.map(item => hydrateEncryptedItem(item)));
                prepareEncryptedMediaRow(row);
            }
        }
        return out.filter(row => !row.decryption_error);
    }

    async function fetchSharedItems(convId, tab) {
        if (tab === 'media') {
            const { data, error } = await sb.from('messages')
                .select('id, sender_id, conversation_id, created_at, message_type, media_url, media_urls, metadata, encryption_version, encrypted_payload, text')
                .eq('conversation_id', convId).in('message_type', ['image', 'video', 'media'])
                .order('created_at', { ascending: false });
            if (error) throw error;
            const decryptedData = await decryptSharedRows(convId, data || []);
            await prepSenderNames(decryptedData);
            const out = [];
            decryptedData.forEach(m => {
                if (m.metadata && m.metadata.view_once) return;
                const who = resolveMsgSenderName(m.sender_id);
                if (m.message_type === 'media') {
                    const vo = !!(m.metadata && m.metadata.view_once);
                    ((m.metadata && m.metadata.media_items) || []).forEach(it =>
                        out.push({ kind: 'media', url: it.url, mediaType: it.type, vo, msgId: m.id, who, at: m.created_at }));
                } else {
                    const urls = m.media_urls && m.media_urls.length ? m.media_urls : (m.media_url ? [m.media_url] : []);
                    urls.forEach(u => out.push({ kind: 'media', url: u, mediaType: m.message_type, vo: false, msgId: m.id, who, at: m.created_at }));
                }
            });
            return out;
        }
        if (tab === 'links') {
            let rows;
            const res = await sb.from('messages').select('id, text, link_previews, created_at')
                .eq('conversation_id', convId).not('text', 'is', null)
                .order('created_at', { ascending: false }).limit(200);
            if (res.error) {
                const r2 = await sb.from('messages').select('id, text, created_at')
                    .eq('conversation_id', convId).not('text', 'is', null)
                    .order('created_at', { ascending: false }).limit(200);
                rows = r2.data;
            } else rows = res.data;
            const re = /(https?:\/\/[^\s"'<>]+)/gi;
            const seen = new Set(), out = [];
            (rows || []).forEach(m => {
                ((m.text || '').match(re) || []).forEach(u => {
                    if (seen.has(u)) return;
                    seen.add(u);
                    const p = (m.link_previews || []).find(l => l.url === u || l.url === u.replace(/\/$/, '')) || {};
                    let domain = p.domain || p.siteName || '';
                    if (!domain) { try { domain = new URL(u).hostname.replace(/^www\./, ''); } catch (e) {} }
                    out.push({ kind: 'link', url: u, title: p.title || u, image: p.image || '', domain, msgId: m.id, at: m.created_at });
                });
            });
            return out;
        }
        if (tab === 'docs') {
            const { data, error } = await sb.from('messages').select('id, sender_id, conversation_id, media_url, metadata, created_at, message_type, encryption_version, encrypted_payload, text')
                .eq('conversation_id', convId).eq('message_type', 'document')
                .order('created_at', { ascending: false });
            if (error) throw error;
            return (await decryptSharedRows(convId, data || [])).filter(m => m.media_url).map(m => {
                const name = (m.metadata && m.metadata.name) || safeDecode(m.media_url.split('?')[0].split('/').pop() || 'Document');
                return { kind: 'doc', url: m.media_url, name, ext: (m.metadata && m.metadata.ext) || docExt(name), msgId: m.id, at: m.created_at };
            });
        }
        // voice
        const { data, error } = await sb.from('messages')
            .select('id, sender_id, conversation_id, media_url, voice_duration, created_at, message_type, encryption_version, encrypted_payload, text')
            .eq('conversation_id', convId).eq('message_type', 'voice')
            .order('created_at', { ascending: false });
        if (error) throw error;
        const decryptedVoice = await decryptSharedRows(convId, data || []);
        await prepSenderNames(decryptedVoice);
        return decryptedVoice.filter(m => m.media_url).map(m => ({
            kind: 'voice', url: m.media_url, dur: m.voice_duration || 0, msgId: m.id,
            who: resolveMsgSenderName(m.sender_id), at: m.created_at
        }));
    }

    function renderMediaItems(tab, items, removable) {
        const rm = i => removable ? `<button class="sv-x" data-mt-rm="${i}" aria-label="Remove">×</button>` : '';
        const icons = { pdf: 'ri-file-pdf-2-line', doc: 'ri-file-word-2-line', docx: 'ri-file-word-2-line',
            xls: 'ri-file-excel-2-line', xlsx: 'ri-file-excel-2-line', ppt: 'ri-file-ppt-2-line',
            pptx: 'ri-file-ppt-2-line', zip: 'ri-file-zip-line', txt: 'ri-file-text-line' };
        if (tab === 'media') {
            return `<div class="fu-media-grid">${items.map((s, i) => `
            <div class="fu-media-cell" data-mt-open="${i}">
                ${s.mediaType === 'video'
                    ? `<video src="${s.url}" preload="metadata" muted></video><span class="dur"><i class="ri-play-fill"></i></span>`
                    : `<img src="${s.url}" loading="lazy" alt="">`}
                ${s.vo ? '<span class="dur" style="left:6px;right:auto;">🔒</span>' : ''}
                ${rm(i)}
            </div>`).join('')}</div>`;
        }
        if (tab === 'links') {
            return items.map((s, i) => `
            <div class="fu-link-row" data-mt-open="${i}">
                ${s.image ? `<img class="fu-link-thumb" src="${s.image}" onerror="this.style.display='none'" alt="">` : `<div class="fu-doc-ico"><i class="ri-link"></i></div>`}
                <div class="fu-link-info">
                    <div class="fu-link-title">${escapeHtml(s.title || s.url)}</div>
                    <div class="fu-link-domain">${escapeHtml(s.domain || '')}</div>
                </div>
                ${rm(i)}
            </div>`).join('');
        }
        if (tab === 'docs') {
            return items.map((s, i) => `
            <div class="fu-doc-row" data-mt-open="${i}">
                <div class="fu-doc-ico"><i class="${icons[(s.ext || '').toLowerCase()] || 'ri-file-3-line'}"></i></div>
                <div class="fu-doc-info"><div class="fu-doc-title">${escapeHtml(s.name || 'Document')}</div><div class="fu-doc-meta">Tap to open</div></div>
                ${rm(i)}
            </div>`).join('');
        }
        // voice
        return items.map((s, i) => {
            const vid = 'mv_' + s.msgId;
            return `
        <div class="vn-row">
            <button class="vn-play" onclick="event.stopPropagation();toggleVoicePlay(this,'${s.url}','${vid}')">
                <svg class="ic-play" viewBox="0 0 24 24"><polygon points="6 3 20 12 6 21 6 3"/></svg>
                <svg class="ic-pause" viewBox="0 0 24 24" style="display:none;"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
            </button>
            <div class="vn-mid">
                <div class="vn-wave" id="vwave-${vid}">${renderVoiceWaveformBars(vid)}</div>
                <div class="vn-meta"><span>${escapeHtml(s.who || '')}</span><span>${s.at ? escapeHtml(formatDate(s.at)) : ''}</span></div>
            </div>
            <span class="vn-dur" id="vdur-${vid}">${formatVoiceTime(s.dur || 0)}</span>
            ${rm(i)}
        </div>`;
        }).join('');
    }

    window.switchMediaTab = async function(tab) {
        mediaTab = tab;
        document.querySelectorAll('#fuMediaTabs .fu-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
        document.getElementById('fuMediaTabIndicator').style.setProperty('--i', MEDIA_TABS.indexOf(tab));
        stopCurrentVoice();
        const conv = currentConv();
        const box = document.getElementById('fuMediaTabContent');
        if (!conv) return;
        box.innerHTML = '<div class="fu-empty-tab">Loading…</div>';
        let items;
        try {
            items = mediaMode === 'saved' ? savedItems(tab) : await fetchSharedItems(conv.id, tab);
        } catch (err) {
            console.warn('shared items failed:', err);
            box.innerHTML = '<div class="fu-empty-tab">Could not load. Please try again.</div>';
            return;
        }
        if (tab !== mediaTab) return;   // user switched tabs meanwhile
        mediaView = items;
        const label = { media: 'media', links: 'links', docs: 'documents', voice: 'voice notes' }[tab];
        box.innerHTML = items.length
            ? renderMediaItems(tab, items, mediaMode === 'saved')
            : (mediaMode === 'saved'
                ? '<div class="fu-empty-tab">Nothing saved here yet.<br>Open an item and tap Save, or long-press a message and choose Save.</div>'
                : `<div class="fu-empty-tab">No ${label} shared yet.</div>`);
    };

    document.getElementById('fuMediaTabContent').addEventListener('click', function(e) {
        const rm = e.target.closest('[data-mt-rm]');
        if (rm) {
            e.stopPropagation();
            const s = mediaView[+rm.dataset.mtRm];
            if (s && s.key) { removeSaved(s.key); window.switchMediaTab(mediaTab); showToast('Removed from saved', 'o'); }
            return;
        }
        const row = e.target.closest('[data-mt-open]');
        if (!row) return;
        const i = +row.dataset.mtOpen, s = mediaView[i];
        if (!s) return;
        if (s.kind === 'media') {
            if (s.vo) { showToast('View-once media', 'o'); return; }
            if (mediaMode === 'saved') {
                openMediaLightbox(mediaView.map(x => ({ url: x.url, type: x.mediaType })), i, null, 'Saved', s.savedAt);
            } else {
                openMediaLightbox([{ url: s.url, type: s.mediaType }], 0, s.msgId, s.who || '', s.at);
            }
        } else if (s.kind === 'link') openInAppBrowser(s.url);
        else if (s.kind === 'doc') openDocument(s.url, s.msgId);
    });

    // ---------- Starred screen ----------
    const STAR_FILTERS = [['all', 'All'], ['text', 'Text'], ['media', 'Media'], ['voice', 'Voice'], ['docs', 'Docs']];
    const STAR_KIND_LABEL = { text: 'Text', media: 'Media', voice: 'Voice note', docs: 'Document' };
    const STAR_BIG = '<svg viewBox="0 0 24 24"><polygon points="12 2 15.1 8.6 22 9.3 16.8 14 18.2 21 12 17.5 5.8 21 7.2 14 2 9.3 8.9 8.6 12 2"/></svg>';

    function starKind(m) {
        if (m.message_type === 'voice') return 'voice';
        if (m.message_type === 'document') return 'docs';
        if (['image', 'video', 'media'].includes(m.message_type)) return 'media';
        return 'text';
    }
    function starredMessages() {
        const ids = starredIdsForConv();
        return messages.filter(m => ids.has(m.id) && !m.is_system).slice().reverse();
    }
    function dayLabel(d) {
        const now = new Date();
        if (d.toDateString() === now.toDateString()) return 'Today';
        const y = new Date(now); y.setDate(now.getDate() - 1);
        if (d.toDateString() === y.toDateString()) return 'Yesterday';
        return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
    }
    function senderAvatarFor(m) {
        if (m.sender_id === currentUserId) return getAvatar(currentUserProfile || {});
        const conv = currentConv();
        if (conv && conv.is_group) {
            const i = groupSenderNameCache[m.sender_id];
            return (i && i.avatar) || DEFAULT_AVATAR;
        }
        return getAvatar((conv && conv.otherUser) || {});
    }
    function starPreviewHtml(m) {
        const t = m.text || '';
        const cap = t ? `<div class="st-text">${escapeHtml(t.length > 260 ? t.slice(0, 260) + '…' : t)}</div>` : '';
        const k = starKind(m);
        if (k === 'media') {
            const mi = (m.metadata && m.metadata.media_items) || [];
            const thumbs = mi.length
                ? mi.map(it => it.type === 'video' ? (it.thumb || videoThumbUrl(it.url)) : it.url)
                : (m.media_urls && m.media_urls.length ? m.media_urls : (m.media_url ? [m.media_url] : []))
                    .map(u => m.message_type === 'video' ? videoThumbUrl(u) : u);
            const shown = thumbs.slice(0, 3), extra = thumbs.length - shown.length;
            return `<div class="st-thumbs">${shown.map((u, i) => `<div><img src="${u}" loading="lazy" alt="">${extra > 0 && i === 2 ? `<span class="st-more">+${extra}</span>` : ''}</div>`).join('')}</div>${cap}`;
        }
        if (k === 'voice') {
            return `<div class="st-line"><span class="st-line-ico"><svg viewBox="0 0 24 24"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg></span><div><b>Voice note</b><small>${formatVoiceTime(m.voice_duration || 0)}</small></div></div>`;
        }
        if (k === 'docs') {
            const meta = m.metadata || {};
            const name = meta.name || safeDecode((m.media_url || '').split('?')[0].split('/').pop() || 'Document');
            return `<div class="st-line"><span class="st-line-ico"><svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span><div><b>${escapeHtml(name)}</b><small>${escapeHtml((meta.ext || docExt(name)).toUpperCase())}</small></div></div>${cap}`;
        }
        if (m.message_type === 'poll' && m.poll_data) {
            let q = 'Poll';
            try { const p = typeof m.poll_data === 'string' ? JSON.parse(m.poll_data) : m.poll_data; q = p.question || q; } catch (e) {}
            return `<div class="st-line"><span class="st-line-ico"><svg viewBox="0 0 24 24"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg></span><div><b>${escapeHtml(q)}</b><small>Poll</small></div></div>`;
        }
        return cap;
    }

    function renderStarredScreen() {
        const all = starredMessages();
        const counts = { all: all.length };
        STAR_FILTERS.slice(1).forEach(([k]) => { counts[k] = all.filter(m => starKind(m) === k).length; });
        document.getElementById('stCount').textContent = all.length;
        const fEl = document.getElementById('stFilters');
        fEl.style.display = all.length ? '' : 'none';
        fEl.innerHTML = STAR_FILTERS.map(([k, l]) =>
            `<button class="st-chip ${starFilter === k ? 'active' : ''}" data-st-f="${k}">${l}<em>${counts[k]}</em></button>`).join('');
        const body = document.getElementById('stBody');
        const list = starFilter === 'all' ? all : all.filter(m => starKind(m) === starFilter);
        if (!list.length) {
            body.innerHTML = `<div class="st-empty"><div class="st-empty-ico">${STAR_BIG}</div>
                <h3>${all.length ? 'Nothing here' : 'No starred messages'}</h3>
                <p>${all.length ? 'No starred messages in this category.' : 'Long-press any message and tap Star to keep it here for quick access.'}</p></div>`;
            return;
        }
        let html = '', last = null;
        list.forEach(m => {
            const d = window.FreeUpperTime.parseTimestamp(m.created_at);
            const label = d ? dayLabel(d) : '';
            if (label !== last) { last = label; html += `<div class="st-day">${escapeHtml(label)}</div>`; }
            html += `
            <div class="st-card" data-st-go="${m.id}">
                <div class="st-top">
                    <img class="st-av" src="${senderAvatarFor(m)}" alt="" ${avatarErrAttr()}>
                    <div class="st-who"><b>${escapeHtml(resolveMsgSenderName(m.sender_id))}</b><span>${escapeHtml(formatTime(m.created_at))}</span></div>
                    <button class="st-unstar" data-st-un="${m.id}" aria-label="Remove star">${STAR_BIG}</button>
                </div>
                <div class="st-body">${starPreviewHtml(m)}</div>
                <div class="st-foot"><span class="st-kind">${STAR_KIND_LABEL[starKind(m)]}</span><span class="st-go">Go to message ›</span></div>
            </div>`;
        });
        body.innerHTML = html;
    }

    window.openStarredScreen = function() {
        starFilter = 'all';
        document.getElementById('fuStarredScreen').classList.add('open');
        lockBody();
        renderStarredScreen();
    };
    window.closeStarredScreen = function() {
        document.getElementById('fuStarredScreen').classList.remove('open');
        unlockBody();
        updateSavedCount();
    };

    function goToStarred(msgId) {
        window.closeStarredScreen();
        window.closeChatProfileModal();
        setTimeout(() => {
            const el = messagesArea.querySelector('[data-msg-id="' + msgId + '"]');
            if (!el) { showToast('Message not found', 'o'); return; }
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.add('flash-hit');
            setTimeout(() => el.classList.remove('flash-hit'), 1600);
        }, 280);
    }

    document.getElementById('stFilters').addEventListener('click', function(e) {
        const c = e.target.closest('[data-st-f]');
        if (c) { starFilter = c.dataset.stF; renderStarredScreen(); }
    });
    document.getElementById('stBody').addEventListener('click', function(e) {
        const un = e.target.closest('[data-st-un]');
        if (un) { e.stopPropagation(); window.toggleStarMessage(un.dataset.stUn); renderStarredScreen(); return; }
        const card = e.target.closest('[data-st-go]');
        if (card) goToStarred(card.dataset.stGo);
    });
    // ═══ end CHANGE J2 ═══

    window.togglePinMessage = async function(msgId) {
        const conv = currentConv();
        if (!conv) return;
        const nowPinning = conv.pinned_message_id !== msgId;
        const newVal = nowPinning ? msgId : null;
        const { error } = await sb.from('conversations').update({ pinned_message_id: newVal }).eq('id', conv.id);
        if (error) { showToast(window.fuT('Failed to pin message'), 'r'); return; }
        conv.pinned_message_id = newVal;
        renderPinnedBar();
        showToast(nowPinning ? 'Message pinned' : 'Message unpinned', 'g');
    };

    function renderPinnedBar() {
        const conv = currentConv();
        let bar = document.getElementById('pinnedMsgBar');
        if (!conv || !conv.pinned_message_id) {
            if (bar) bar.style.display = 'none';
            return;
        }
        const msg = messages.find(m => m.id === conv.pinned_message_id);
        const label = msg ? (msg.text || mediaLabel(msg.message_type)) : 'Pinned message';
        if (!bar) {
            bar = document.getElementById('pinnedMsgBar');
            if (!bar) {
                bar = document.createElement('div');
                bar.id = 'pinnedMsgBar';
                bar.style.cssText = 'display:flex;align-items:center;gap:10px;padding:8px 14px;background:var(--bg3);border-bottom:1px solid var(--brd);cursor:pointer;';
                document.querySelector('.chat-view-header').insertAdjacentElement('afterend', bar);
            }
        }
        bar.style.display = 'flex';
        bar.onclick = () => {
            const el = messagesArea.querySelector(`[data-msg-id="${conv.pinned_message_id}"]`);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        };
        bar.innerHTML = `
            <i class="ri-pushpin-2-fill" style="color:var(--p);flex-shrink:0;"></i>
            <div style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:.82rem;">${escapeHtml(label)}</div>
            <button onclick="event.stopPropagation();togglePinMessage('${conv.pinned_message_id}')" style="background:none;border:none;color:var(--muted);cursor:pointer;"><svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" fill="none" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
        `;
    }

    window.openFuGroupPreviewScreen = async function(groupId) {
        document.getElementById('fuGroupPreviewScreen').classList.add('open');
        const body = document.getElementById('fuGroupPreviewBody');
        body.innerHTML = '<div class="fu-empty-tab" data-i18n=&#76;&#111;&#97;&#100;&#105;&#110;&#103;&#8230;>Loading…</div>';

        const { data: member } = await sb.from('conversation_members')
            .select('id').eq('conversation_id', groupId).eq('user_id', currentUserId).maybeSingle();
        const isMember = !!member;

        const preview = await fetchFuGroupPreview(groupId);
        if (!preview) { body.innerHTML = '<div class="fu-empty-tab">This group could not be found.</div>'; return; }

        if (isMember) {
            closeFuGroupPreviewScreen();
            selectConversation(groupId);
            return;
        }

        body.innerHTML = `
            <div class="fu-hero">
                <div class="fu-avatar-glow" style="cursor:default;"><img src="${preview.avatar}" ${avatarErrAttr()}></div>
                <h3>${escapeHtml(preview.name)}</h3>
                <div class="fu-sub">${preview.memberCount} member${preview.memberCount !== 1 ? 's' : ''}</div>
            </div>
            ${preview.description ? `<p style="padding:0 20px;font-size:.85rem;color:var(--muted);line-height:1.5;">${escapeHtml(preview.description)}</p>` : ''}
            <div style="padding:20px;">
                <button class="cg-create-btn" style="width:100%;padding:13px;border-radius:100px;" onclick="joinFuGroupFromPreview('${groupId}')">Join Group</button>
            </div>
        `;
    };

    window.closeFuGroupPreviewScreen = function() {
        document.getElementById('fuGroupPreviewScreen').classList.remove('open');
    };

    window.joinFuGroupFromPreview = async function(groupId) {
        try {
            const { error } = await sb.from('conversation_members')
                .insert({ conversation_id: groupId, user_id: currentUserId, role: 'member' });
            if (error) throw error;
            const myName = getDisplayName(currentUserProfile || {}) || 'A member';
            await postSystemMessage(groupId, `${myName} joined the group`);
            closeFuGroupPreviewScreen();
            await loadConversations();
            selectConversation(groupId);
            showToast(window.fuT('Joined group'), 'g');
        } catch (err) {
            showToast(err.message || 'Failed to join group', 'r');
        }
    };

    // ═══ CHANGE 1c + 1d ═══
    window.closeChatView = function() {
        window.cancelVoiceRecording?.();
        const shouldReturnToArchived = returnToArchivedAfterChat;
        const shouldReturnToIgnored = returnToIgnoredAfterChat;
        returnToArchivedAfterChat = false;
        returnToIgnoredAfterChat = false;

        if (chatSearch.open) closeChatSearch();
        stopActivity();
        stopTypingBroadcast();
        activitySession++;
        activityConnected = false;
        activityChannelConvId = null;
        cancelReplyPreview();
        if (typingChannel) {
            try { sb.removeChannel(typingChannel); } catch (e) {}
            typingChannel = null;
        }
        typingUsersMap.clear();
        typingExpiryTimers.forEach(t => clearTimeout(t));
        typingExpiryTimers.clear();
        myTypingActive = false;
        clearAllActivity();

        selectedConversationId = null;
        selectedPartnerId = null;
        isBlockedConversation = false;
        messages = [];
        renderTypingIndicator(false);
        messagesArea.innerHTML = `
                    <div class="no-messages">
                        ${emptyChatIllustration()}
                        <h3>No conversation selected</h3>
                        <p>Choose a conversation from the list or start a new one.</p>
                    </div>
                `;
        chatPartnerName.textContent = window.fuT('Select a conversation');
        chatPartnerAvatar.src = '';
        chatPartnerStatus.textContent = '';
        if (messageInputArea.dataset.defaultHtml) {
            messageInputArea.classList.remove('blocked-input');
            messageInputArea.innerHTML = messageInputArea.dataset.defaultHtml;
        }
        const composer = refreshComposerElements();
        if (composer.input) composer.input.disabled = true;
        if (composer.button) {
            composer.button.disabled = true;
            composer.button.classList.remove('visible');
        }
        document.getElementById('conversationsSidebar').classList.remove('hidden');
        renderConversations(convSearch.value);
        applyChatBackground(null);
        const pbar = document.getElementById('pinnedMsgBar');
        if (pbar) pbar.style.display = 'none';
        if (shouldReturnToArchived) window.openArchivedChatsScreen();
        if (shouldReturnToIgnored) window.openIgnoredChatsScreen();
    };

    window.openPartnerProfile = function() {
        if (selectedPartnerId) {
            window.Router.openProfile(selectedPartnerId);
            return;
        }
        const conv = currentConv();
        if (conv && conv.is_group) {
            openChatProfile();
        }
    };

    const COMPOSER_MAX_CHARS = 10000;
    const IS_TOUCH = window.matchMedia('(pointer: coarse)').matches;
    const byId = (id) => document.getElementById(id);

    function composerCap() {
        return byId('messageInputArea').classList.contains('expanded') ? Math.round(window.innerHeight * 0.55) : 180;
    }

    document.addEventListener('input', function(e) {
        if (!e.target || e.target.id !== 'messageInput') return;
        if (e.target.value.length > COMPOSER_MAX_CHARS) e.target.value = e.target.value.slice(0, COMPOSER_MAX_CHARS);
        e.target.style.height = 'auto';
        e.target.style.height = Math.min(e.target.scrollHeight, composerCap()) + 'px';
        const hasText = e.target.value.trim().length > 0;
        const btn = byId('sendBtn'), mic = byId('micBtn'), eb = byId('expandBtn');
        if (btn) btn.classList.toggle('visible', hasText);
        if (mic) mic.classList.toggle('visible', !hasText);
        if (eb) eb.classList.toggle('show', e.target.scrollHeight > 50 || byId('messageInputArea').classList.contains('expanded'));

        if (selectedConversationId && hasText) {
            startTypingBroadcast();
            if (typingTimeout) clearTimeout(typingTimeout);
            typingTimeout = setTimeout(() => stopTypingBroadcast(), 2000);
        } else {
            stopTypingBroadcast();
        }
    });

    document.addEventListener('keydown', function(e) {
        if (e.target && e.target.id === 'messageInput') {
            const expanded = byId('messageInputArea').classList.contains('expanded');
            if (e.key === 'Enter') {
                if (IS_TOUCH) {
                    /* phones/iPad: Enter = new line, the send button sends */
                } else if (expanded) {
                    if (e.ctrlKey || e.metaKey) { e.preventDefault(); window.sendMessage(); }
                } else if (!e.shiftKey) {
                    e.preventDefault();
                    window.sendMessage();
                }
            }
        }
    });

    document.addEventListener('click', function(e) {
        const btn = e.target.closest('#sendBtn');
        if (btn && !btn.disabled) window.sendMessage();
    });

    let gestureListenersBound = false;

    function bindGestureListenersOnce() {
        if (gestureListenersBound) return;
        gestureListenersBound = true;
        document.addEventListener('touchstart', handleGlobalTouchStart, { passive: true });
        document.addEventListener('touchmove', handleGlobalTouchMove, { passive: true });
        document.addEventListener('touchend', handleGlobalTouchEnd);
    }

    document.addEventListener('DOMContentLoaded', bindGestureListenersOnce);

    function lockBody() { document.body.classList.add('modal-lock'); }

    function unlockBody() { document.body.classList.remove('modal-lock'); }

    // ═══ CHANGE N.1: report sheet must not unlock on close ═══
    const modalPairs = [
        ['openChatProfile', 'closeChatProfileModal'],
        ['openChatThemeModal', 'closeChatThemeModal'],
        ['openWallpaperModal', 'closeWallpaperModal'],
        ['openBubbleColorModal', 'closeBubbleColorModal'],
        ['openMediaLinksDocsModal', 'closeMediaLinksDocsModal'],
        ['openMembersScreen', 'closeMembersScreen'],
        ['openEditGroupInfo', 'closeEditGroupInfo'],
        ['openGroupPermissions', 'closeGroupPermissions'],
        ['openAddMembersScreen', 'closeAddMembersScreen'],
        ['openDisappearingScreen', 'closeDisappearingScreen'],
        ['openCreateGroupModal', 'closeCreateGroupModal'],
        ['openFuGroupPreviewScreen', 'closeFuGroupPreviewScreen'],
    ];
    // ═══ end CHANGE N.1 ═══

    modalPairs.forEach(([openName, closeName]) => {
        const origOpen = window[openName];
        const origClose = window[closeName];
        if (typeof origOpen === 'function') {
            window[openName] = function(...args) { lockBody(); return origOpen.apply(this, args); };
        }
        if (typeof origClose === 'function') {
            window[closeName] = function(...args) { unlockBody(); return origClose.apply(this, args); };
        }
    });

    window.openPollModal = function() {
        lockBody();
        openPollModal();
    };
    const origPollClose = window.closePollModal;
    window.closePollModal = function() {
        unlockBody();
        if (typeof origPollClose === 'function') {
            origPollClose();
        }
    };

    function isIosDevice() {
        return /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;
    }
    function isStandalonePWA() {
        return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    }
    window.dismissIosA2hsBanner = function() {
        const banner = document.getElementById('iosA2hsBanner');
        if (banner) banner.classList.remove('show');
        try { localStorage.setItem('fu_a2hs_dismissed', '1'); } catch (e) {}
    };
    function maybeShowIosA2hsBanner() {
        if (!isIosDevice() || isStandalonePWA()) return;
        let dismissed = false;
        try { dismissed = localStorage.getItem('fu_a2hs_dismissed') === '1'; } catch (e) {}
        if (dismissed) return;
        const banner = document.getElementById('iosA2hsBanner');
        if (banner) banner.classList.add('show');
    }

    async function setupFreeUpperNotifications() {
        try {
            if (isIosDevice() && !isStandalonePWA()) {
                maybeShowIosA2hsBanner();
                return;
            }

            if (!("Notification" in window) || !window.FreeUpperFCM) {
                return;
            }

            const permission = await window.FreeUpperNotificationPermission.start();

            if (permission !== "granted") {
                return;
            }

            const registration = await navigator.serviceWorker.register("/firebase-messaging-sw.js");
            await navigator.serviceWorker.ready;
            console.log('Service worker active:', registration.active);

            const token = await window.FreeUpperFCM.getToken(window.FreeUpperFCM.messaging, {
                vapidKey: "BHmk5m_sPqAlX_JlLtLfHS0oPQgQFLtuANDGZhtBNEeamb760XLZxfYGdatnjrWUmDU7zfwTIRaUM8IRsa7rYUw",
                serviceWorkerRegistration: registration
            });
            if (!token) return;

            await sb.from('push_tokens').upsert(
                { user_id: currentUserId, token, platform: 'web', updated_at: new Date().toISOString() },
                { onConflict: 'token' }
            );

            window.FreeUpperFCM.onMessage(
                window.FreeUpperFCM.messaging,
                async (payload) => {
                    const data = payload.data || {};
                    const notification = payload.notification || {};

                    const unreadCount = Number(data.unread_count);

                    if (
                        Number.isFinite(unreadCount) &&
                        unreadCount >= 0 &&
                        typeof navigator.setAppBadge === "function"
                    ) {
                        try {
                            if (unreadCount > 0) {
                                await navigator.setAppBadge(Math.floor(unreadCount));
                            } else if (typeof navigator.clearAppBadge === "function") {
                                await navigator.clearAppBadge();
                            }
                        } catch (error) {
                            console.error("FreeUpper FCM badge error:", error);
                        }
                    }

                    const title = data.title || notification.title || "FreeUpper";
                    const body = data.body || notification.body || "You have a new notification.";

                    showToast(`<b>${escapeHtml(title)}:</b>&nbsp;${escapeHtml(body)}`, "p");
                }
            );
        } catch (err) {
            console.error('FreeUpper notification setup failed:', err);
        }
    }

    const URL_RE = /\b((?:https?:\/\/|www\.)[^\s<"'`]+)/gi;
    function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

    function decorateText(raw) {
        let html = escapeHtml(raw);
        html = html.replace(URL_RE, function(m) {
            let url = m, trail = '';
            const t = url.match(/[).,!?:;]+$/);
            if (t) { trail = t[0]; url = url.slice(0, -trail.length); }
            const href = /^www\./i.test(url) ? 'https://' + url : url;
            return '<a class="msg-link" data-url="' + href + '" href="' + href + '">' + url + '</a>' + trail;
        });
        const term = chatSearch.open && chatSearch.term;
        if (term) {
            const re = new RegExp(escapeRegex(escapeHtml(term)), 'gi');
            html = html.split(/(<[^>]+>)/).map((seg, i) =>
                i % 2 ? seg : seg.replace(re, x => '<mark class="srch">' + x + '</mark>')).join('');
        }
        return html;
    }
    function captionHtml(t) { return '<div class="msg-caption">' + renderMessageText(t) + '</div>'; }
    function hasMediaBubble(msg, text) {
        // View-once rows must not expose a large media preview.
        if (msg.metadata && msg.metadata.view_once) return false;
        return ['document', 'image', 'video', 'media'].includes(msg.message_type);
    }

    function fetchLinkPreview(url) {
        if (!linkPreviewCache[url]) linkPreviewCache[url] = doFetchLinkPreview(url);
        return linkPreviewCache[url];
    }
    async function doFetchLinkPreview(url) {
        let result = null;
        try {
            const { data, error } = await sb.functions.invoke('link-preview', { body: { url } });
            if (!error && data && (data.title || data.image)) result = data;
        } catch (e) {}
        if (!result) {
            try {
                const r = await fetch('https://api.microlink.io/?url=' + encodeURIComponent(url));
                const j = await r.json();
                if (j.status === 'success' && j.data) {
                    const d = j.data;
                    let domain = '';
                    try { domain = new URL(url).hostname.replace(/^www\./, ''); } catch (e) {}
                    result = {
                        title: d.title || domain, description: d.description || '',
                        image: (d.image && d.image.url) || (d.logo && d.logo.url) || '',
                        domain, siteName: d.publisher || ''
                    };
                }
            } catch (e) {}
        }
        return result;
    }

    const NO_EMBED = /(^|\.)(facebook\.com|fb\.com|fb\.watch|instagram\.com|x\.com|twitter\.com|linkedin\.com|tiktok\.com|whatsapp\.com|wa\.me|google\.com|paypal\.com|github\.com|amazon\.[a-z.]+|netflix\.com|reddit\.com|pinterest\.com|snapchat\.com|t\.me|discord\.com|medium\.com)$/i;
    let brCurrentUrl = '';

    function toEmbedUrl(u) {
        try {
            const x = new URL(u), h = x.hostname.replace(/^www\./, '');
            if (h === 'youtube.com' && x.pathname === '/watch' && x.searchParams.get('v'))
                return 'https://www.youtube.com/embed/' + x.searchParams.get('v');
            if (h === 'youtu.be') return 'https://www.youtube.com/embed/' + x.pathname.slice(1);
            if (h === 'vimeo.com' && /^\/\d+/.test(x.pathname)) return 'https://player.vimeo.com/video' + x.pathname;
        } catch (e) {}
        return u;
    }

    window.openInAppBrowser = function(url) {
        let host;
        try {
            const u = new URL(url);
            if (!/^https?:$/.test(u.protocol)) return;
            url = u.href; host = u.hostname.replace(/^www\./, '');
        } catch (e) { return; }
        brCurrentUrl = url;
        byId('brDomain').textContent = host;
        byId('brLock').style.display = url.startsWith('https') ? 'inline' : 'none';
        const frame = byId('brFrame'), blocked = byId('brBlocked'), prog = byId('brProgress');
        const embed = toEmbedUrl(url);
        if (embed === url && NO_EMBED.test(host)) {
            frame.src = 'about:blank';
            byId('brBlockedMsg').textContent = host + " doesn't allow itself to be opened inside other apps. Open it in your phone's browser instead.";
            blocked.classList.remove('hidden');
        } else {
            blocked.classList.add('hidden');
            prog.style.width = '30%';
            frame.onload = () => { prog.style.width = '100%'; setTimeout(() => { prog.style.width = '0'; }, 300); };
            frame.src = embed;
        }
        byId('fuBrowserScreen').classList.add('open');
        lockBody();
    };
    window.closeInAppBrowser = function() {
        byId('brFrame').src = 'about:blank';
        byId('fuBrowserScreen').classList.remove('open');
        unlockBody();
    };
    window.brReload = function() { const f = byId('brFrame'); if (f.src && f.src !== 'about:blank') f.src = f.src; };
    window.brOpenExternal = function() { if (brCurrentUrl) window.open(brCurrentUrl, '_blank', 'noopener,noreferrer'); };
    window.brOpenChrome = function() {
        const u = brCurrentUrl; if (!u) return;
        if (/iphone|ipad|ipod/i.test(navigator.userAgent))
            location.href = u.replace(/^https:\/\//, 'googlechromes://').replace(/^http:\/\//, 'googlechrome://');
        else if (/android/i.test(navigator.userAgent))
            location.href = 'intent://' + u.replace(/^https?:\/\//, '') + '#Intent;scheme=' + (u.startsWith('https') ? 'https' : 'http') + ';package=com.android.chrome;end';
        else window.open(u, '_blank', 'noopener,noreferrer');
    };
    window.brCopy = async function() {
        try { await navigator.clipboard.writeText(brCurrentUrl); showToast(window.fuT('Link copied'), 'g'); }
        catch (e) { showToast(window.fuT('Failed to copy'), 'r'); }
    };
    window.brShare = async function() {
        try { if (navigator.share) await navigator.share({ url: brCurrentUrl }); else window.brCopy(); } catch (e) {}
    };
    messagesArea.addEventListener('keydown', function(e) {
        const rq = e.target.closest('[data-reply-jump]');
        if (rq && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); jumpToMessage(rq.dataset.replyJump); }
    });
    messagesArea.addEventListener('click', function(e) {
        const rq = e.target.closest('[data-reply-jump]');
        if (rq) { e.stopPropagation(); jumpToMessage(rq.dataset.replyJump); return; }
        const a = e.target.closest('a.msg-link');
        if (a) { e.preventDefault(); e.stopPropagation(); openInAppBrowser(a.dataset.url); return; }
        const lp = e.target.closest('[data-open-url]');
        if (lp) { e.stopPropagation(); openInAppBrowser(lp.getAttribute('data-open-url')); }
    });

    function fmtBytes(n) {
        if (n === undefined || n === null) return '';
        if (n < 1024) return n + ' B';
        if (n < 1048576) return Math.round(n / 1024) + ' KB';
        return (n / 1048576).toFixed(1) + ' MB';
    }
    function safeDecode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
    function docExt(name) { return ((name || '').split('?')[0].split('.').pop() || '').toLowerCase(); }

    function docCardHtml(msg, textContent) {
        const meta = msg.metadata || {};
        const name = meta.name || safeDecode((msg.media_url || '').split('?')[0].split('/').pop() || 'Document');
        const ext = meta.ext || docExt(name);
        const cls = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'ppt', 'pptx', 'txt'].includes(ext) ? ext : 'other';
        const sub = [meta.pages ? meta.pages + (meta.pages > 1 ? ' pages' : ' page') : '', fmtBytes(meta.size), ext]
            .filter(Boolean).join(' • ');
        const open = msg.uploading ? '' : `onclick="openDocument('${msg.media_url}','${msg.id}')"`;
        return `
                <div class="wa-doc" ${open}>
                    ${meta.thumb ? `<div class="wa-doc-thumb" style="background-image:url('${meta.thumb}')"></div>` : ''}
                    <div class="wa-doc-row">
                        <div class="wa-doc-ico ${cls}">${escapeHtml(ext.slice(0, 4).toUpperCase())}</div>
                        <div class="wa-doc-info">
                            <div class="wa-doc-name">${escapeHtml(name)}</div>
                            <div class="wa-doc-sub">${escapeHtml(sub)}${msg.uploading ? ' • Sending…' : ''}</div>
                        </div>
                    </div>
                </div>` + (textContent ? captionHtml(textContent) : '');
    }

    async function loadDocBuffer(src) {
        if (src instanceof Blob) return await src.arrayBuffer();
        const r = await fetch(src);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.arrayBuffer();
    }

    async function renderDocumentInto(container, src, ext) {
        container.innerHTML = '<div class="doc-msg" data-i18n=&#76;&#111;&#97;&#100;&#105;&#110;&#103;&#8230;>Loading…</div>';
        const url = typeof src === 'string' ? src : '';
        try {
            if (ext === 'pdf') {
                if (!window.pdfjsLib || typeof window.pdfjsLib.getDocument !== 'function') {
                    throw new Error('PDF preview engine did not load');
                }
                // Set the worker explicitly. The previous named-global check can be false
                // even when the UMD build exposes window.pdfjsLib.
                if (window.pdfjsLib.GlobalWorkerOptions) {
                    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
                        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
                }
                const pdf = await window.pdfjsLib.getDocument({
                    data: await loadDocBuffer(src),
                    useWorkerFetch: false,
                    isEvalSupported: false
                }).promise;
                container.innerHTML = '';
                const cw = Math.max(240, (container.clientWidth || window.innerWidth) - 16);
                const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
                for (let i = 1; i <= Math.min(pdf.numPages, 40); i++) {
                    const page = await pdf.getPage(i);
                    const base = page.getViewport({ scale: 1 });
                    const scale = Math.min((cw / base.width) * dpr, 2);
                    const vp = page.getViewport({ scale });
                    const c = document.createElement('canvas');
                    c.className = 'doc-canvas';
                    c.width = Math.ceil(vp.width);
                    c.height = Math.ceil(vp.height);
                    c.style.width = Math.round(vp.width / dpr) + 'px';
                    c.style.maxWidth = '100%';
                    c.style.height = 'auto';
                    container.appendChild(c);
                    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
                }
                return true;
            }
            if (ext === 'docx') {
                const buf = await loadDocBuffer(src);
                container.innerHTML = '';
                await docx.renderAsync(buf, container, null, { className: 'docx', inWrapper: true, breakPages: true });
                const sec = container.querySelector('section.docx'), wrap = container.querySelector('.docx-wrapper');
                if (sec && wrap) {
                    const k = ((container.clientWidth || window.innerWidth) - 16) / sec.offsetWidth;
                    if (k < 1) wrap.style.zoom = k;
                }
                return true;
            }
            if (['xlsx', 'xls', 'csv'].includes(ext)) {
                const wb = XLSX.read(await loadDocBuffer(src), { type: 'array' });
                const html = XLSX.utils.sheet_to_html(wb.Sheets[wb.SheetNames[0]]);
                container.innerHTML = '<div class="sheet-wrap">' + DOMPurify.sanitize(html) + '</div>';
                return true;
            }
            if (ext === 'txt') {
                const text = new TextDecoder().decode(await loadDocBuffer(src));
                const pre = document.createElement('pre');
                pre.className = 'doc-text'; pre.textContent = text.slice(0, 200000);
                container.innerHTML = ''; container.appendChild(pre);
                return true;
            }
        } catch (err) {
            console.warn('doc render failed:', {
                extension: ext,
                sourceType: src instanceof Blob ? 'blob' : 'url',
                error: err?.message || String(err)
            });
            container.dataset.previewError = err?.message || 'Document preview failed';
        }
        const unsupported = !['pdf', 'docx', 'xlsx', 'xls', 'csv', 'txt'].includes(ext);
        const detail = container.dataset.previewError ||
            (unsupported ? 'This file type cannot be previewed here.' : 'The file could not be loaded for preview.');
        container.replaceChildren();
        const fallback = document.createElement('div');
        fallback.className = 'doc-msg';
        const icon = document.createElement('div');
        icon.style.fontSize = '3.5rem';
        icon.textContent = '📄';
        const heading = document.createElement('div');
        heading.style.marginTop = '10px';
        heading.style.fontWeight = '700';
        heading.style.color = '#fff';
        heading.textContent = 'Preview not available';
        const reason = document.createElement('div');
        reason.style.marginTop = '6px';
        reason.style.color = 'var(--muted, #aaa)';
        reason.textContent = detail;
        fallback.append(icon, heading, reason);
        if (url) {
            if (ext === 'pdf') {
                const openButton = document.createElement('button');
                openButton.className = 'doc-dl';
                openButton.type = 'button';
                openButton.textContent = 'Open PDF';
                openButton.addEventListener('click', () => {
                    const opened = window.open(url, '_blank', 'noopener,noreferrer');
                    if (!opened) window.location.href = url;
                });
                fallback.appendChild(openButton);
            }
            const button = document.createElement('button');
            button.className = 'doc-dl';
            button.type = 'button';
            button.textContent = 'Download';
            button.addEventListener('click', () => window.downloadMedia(url));
            fallback.appendChild(button);
        }
        container.appendChild(fallback);
        return false;
    }

    async function buildDocMeta(file) {
        const ext = docExt(file.name);
        const meta = { name: file.name, size: file.size, ext, mime: file.type };
        let thumbBlob = null;
        if (ext === 'pdf') {
            try {
                const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
                meta.pages = pdf.numPages;
                const page = await pdf.getPage(1);
                const b = page.getViewport({ scale: 1 });
                const vp = page.getViewport({ scale: 480 / b.width });
                const c = document.createElement('canvas');
                c.width = vp.width; c.height = Math.round(vp.width * 0.62);
                await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
                thumbBlob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.82));
            } catch (e) { console.warn('pdf thumb failed', e); }
        }
        return { meta, thumbBlob };
    }

    // ═══ B3: doc viewer delete button uses deleteFromDocViewer ═══
    window.openDocument = async function(url, msgId) {
        const msg = messages.find(m => m.id === msgId);
        const docItem = msg?.metadata?.media_items?.[0];
        if (docItem?.encrypted) {
            try { url = await hydrateEncryptedItem(docItem); prepareEncryptedMediaRow(msg); }
            catch (e) { showToast(window.fuT('Unable to decrypt this document'), 'r'); return; }
        }
        const meta = (msg && msg.metadata) || {};
        const fileName = meta.name || safeDecode((url.split('?')[0].split('/').pop()) || 'Document');
        const ext = meta.ext || docExt(fileName);
        const isMine = msg && msg.sender_id === currentUserId;
        let modal = byId('fuDocViewer');
        if (modal) modal.remove();
        modal = document.createElement('div');
        modal.id = 'fuDocViewer';
        modal.className = 'fu-screen';
        modal.innerHTML = `
            <div class="fu-screen-header">
                <button onclick="closeDocViewer()"><i class="ri-arrow-left-line"></i></button>
                <h3 style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(fileName)}</h3>
                <button onclick="saveDocFromViewer('${url}','${msgId}')"><i class="ri-bookmark-line"></i></button>
                <button onclick="downloadMedia('${url}')"><i class="ri-download-2-line"></i></button>
                ${isMine ? `<button onclick="deleteFromDocViewer('${msgId}')"><i class="ri-delete-bin-line"></i></button>` : ''}
            </div>
            <div class="fu-body" id="fuDocViewerBody" style="padding:0;background:#1a1a1a;"></div>`;
        document.body.appendChild(modal);
        lockBody();
        requestAnimationFrame(() => modal.classList.add('open'));
        renderDocumentInto(byId('fuDocViewerBody'), url, ext);
    };
    // ═══ end B3 ═══
    window.closeDocViewer = function() {
        const modal = byId('fuDocViewer');
        if (!modal) return;
        modal.classList.remove('open');
        unlockBody();
        setTimeout(() => modal.remove(), 250);
    };

    // ═══ B4: downloadMedia uses blob fetch for reliable download ═══
    window.downloadMedia = async function(url) {
        if (!url) return;
        const name = safeDecode(url.split('?')[0].split('/').pop() || 'file');
        try {
            const r = await fetch(url);
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const obj = URL.createObjectURL(await r.blob());
            const a = document.createElement('a');
            a.href = obj; a.download = name;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(obj), 4000);
            showToast('Download started', 'g');
        } catch (e) {
            const a = document.createElement('a');
            a.href = url; a.download = ''; a.target = '_blank'; a.rel = 'noopener';
            document.body.appendChild(a); a.click(); a.remove();
        }
    };
    // ═══ end B4 ═══

    window.openAttachModal = function() {
        const modal = document.getElementById('attachModal');
        if (!modal) {
            console.error('FreeUpper: #attachModal was not found.');
            showToast(window.fuT('Attachment menu is unavailable'), 'r');
            return;
        }
        if (!selectedConversationId) {
            showToast(window.fuT('Open a chat first'), 'o');
            return;
        }
        if (isBlockedConversation || !canSendMessages) {
            showToast(window.fuT('You cannot send attachments in this chat'), 'o');
            return;
        }
        modal.classList.add('open');
        lockBody();
    };
    window.closeAttachModal = function() {
        const modal = document.getElementById('attachModal');
        if (modal) {
            modal.classList.remove('open');
        }
        unlockBody();
    };

    window.handleAttach = function(type) {
        closeAttachModal();
        if (isBlockedConversation || !canSendMessages) return;
        if (type === 'poll') { openPollModal(); return; }
        if (type === 'voice') { startVoiceRecording(); return; }
        fileInput.removeAttribute('capture');
        if (type === 'media' || type === 'camera') {
            fileInput.accept = 'image/*,video/*';
            fileInput.multiple = type === 'media';
            if (type === 'camera') fileInput.setAttribute('capture', 'environment');
            fileInput.dataset.type = 'media';
        } else {
            fileInput.accept = '.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.ppt,.pptx,application/pdf,text/plain';
            fileInput.multiple = false;
            fileInput.dataset.type = 'document';
        }
        fileInput.click();
    };

    fileInput.addEventListener('change', async function() {
        if (isBlockedConversation || !canSendMessages) { this.value = ''; return; }
        const files = Array.from(this.files);
        const type = this.dataset.type || 'media';
        this.value = '';
        this.removeAttribute('capture');
        if (!files.length) return;
        if (type === 'media-add') { addToComposer(files); return; }
        await openComposer(files, type === 'document' ? 'document' : 'media');
    });

    window.openComposer = async function(files, kind) {
        composerItems = [];
        composerViewOnce = false;
        byId('cmpViewOnceCheck').checked = false;
        byId('cmpVoToggle').classList.remove('active');
        byId('cmpVoToggle').style.display = '';

        if (kind === 'document') {
            const f = files[0];
            if (f.size > MAX_FILE_SIZE) { showToast(f.name + ' is too large (max 25MB)', 'o'); return; }
            const { meta, thumbBlob } = await buildDocMeta(f);
            composerItems = [{ kind: 'doc', file: f, url: URL.createObjectURL(f), meta, thumbBlob }];
            byId('cmpVoToggle').style.display = 'none';
        } else {
            addToComposerRaw(files);
        }
        if (!composerItems.length) return;
        composerIdx = 0;
        byId('cmpCaption').value = '';
        const conv = currentConv();
        byId('cmpTo').textContent = conv ? forwardRowName(conv) : '';
        byId('fuComposer').classList.add('open');
        lockBody();
        renderComposer();
    };
    function addToComposerRaw(files) {
        files.forEach(f => {
            const k = f.type.startsWith('image') ? 'image' : f.type.startsWith('video') ? 'video' : null;
            if (k) composerItems.push({ kind: k, file: f, url: URL.createObjectURL(f) });
        });
    }
    function addToComposer(files) {
        addToComposerRaw(files);
        composerIdx = composerItems.length - 1;
        if (composerViewOnce && privateViewOnceEnabled() && composerItems.length > 1) {
            composerViewOnce = false;
            byId('cmpViewOnceCheck').checked = false;
            byId('cmpVoToggle').classList.remove('active');
            showToast(window.fuT('Private view once supports a single item'), 'o');
        }
        renderComposer();
    }
    function renderComposer() {
        syncTimerLabel();
        const it = composerItems[composerIdx];
        if (!it) return;
        const stage = byId('cmpStage');
        const isDoc = it.kind === 'doc';
        stage.classList.toggle('doc', isDoc);
        byId('cmpAddBtn').style.visibility = isDoc ? 'hidden' : 'visible';
        byId('cmpTitle').textContent = isDoc ? it.meta.name :
            (composerItems.length > 1 ? (composerIdx + 1) + ' of ' + composerItems.length : '');
        stage.innerHTML = '';
        if (it.kind === 'image') stage.innerHTML = `<img src="${it.url}" alt="">`;
        else if (it.kind === 'video') stage.innerHTML = `<video src="${it.url}" controls playsinline autoplay muted loop></video>`;
        else renderDocumentInto(stage, it.file, it.meta.ext);
        byId('cmpThumbs').innerHTML = (!isDoc && composerItems.length > 1) ? composerItems.map((x, i) => `
            <div class="cmp-thumb ${i === composerIdx ? 'active' : ''}" onclick="composerGo(${i})">
                ${x.kind === 'image' ? `<img src="${x.url}">` : `<video src="${x.url}" muted></video>`}
                <button class="cmp-thumb-x" onclick="event.stopPropagation();composerRemove(${i})">×</button>
            </div>`).join('') : '';
    }
    window.composerGo = function(i) { composerIdx = i; renderComposer(); };
    window.composerRemove = function(i) {
        composerItems.splice(i, 1);
        if (!composerItems.length) { closeComposer(); return; }
        composerIdx = Math.min(composerIdx, composerItems.length - 1);
        renderComposer();
    };
    window.composerAddMore = function() {
        fileInput.accept = 'image/*,video/*';
        fileInput.multiple = true;
        fileInput.removeAttribute('capture');
        fileInput.dataset.type = 'media-add';
        fileInput.click();
    };
    window.closeComposer = function() {
        byId('fuComposer').classList.remove('open');
        unlockBody();
        composerItems = [];
        composerViewOnce = false;
        byId('cmpStage').innerHTML = '';
        byId('cmpVoToggle').classList.remove('active');
        byId('cmpViewOnceCheck').checked = false;
    };

    document.addEventListener('change', function(e) {
        if (e.target && e.target.id === 'cmpViewOnceCheck') {
            if (e.target.checked && (
                !composerItems.length ||
                composerItems.some(x => !['image', 'video'].includes(x.kind)) ||
                (privateViewOnceEnabled() && composerItems.length !== 1))) {
                e.target.checked = false;
                showToast(window.fuT('View once supports one photo or video'), 'o');
                return;
            }
            composerViewOnce = e.target.checked;
            byId('cmpVoToggle').classList.toggle('active', composerViewOnce);
            showToast(composerViewOnce ? window.fuT('Set to view once') :
                window.fuT('View once turned off'), 'p');
        }
    });

    // ═══ TIMED MEDIA + VIEW-ONCE TEXT ═══
    let composerTimer = null; // null = Do Not Delete, 'once', or seconds
    const TIMER_OPTIONS = [
        { v: 'once', label: 'View Once' },
        { v: 3, label: '3 Seconds' },
        { v: 10, label: '10 Seconds' },
        { v: 30, label: '30 Seconds' },
        { v: null, label: 'Do Not Delete' }
    ];
    function viewOnceMeta(timer) {
        if (timer === null || timer === undefined) return {};
        return timer === 'once' ? { view_once: true } : { view_once: true, view_seconds: timer };
    }
    function syncTimerLabel() {
        const b = byId('cmpVoToggle'), l = byId('cmpTimerLabel');
        if (!b || !l) return;
        if (!composerViewOnce) composerTimer = null;
        l.textContent = composerTimer === 'once' ? '1' : composerTimer ? composerTimer + 's' : 'Keep';
        b.classList.toggle('active', composerViewOnce);
    }
    window.closeComposerTimerMenu = function() { byId('fuTimerMenu')?.remove(); };
    window.openComposerTimerMenu = function(e) {
        if (e) e.stopPropagation();
        if (byId('fuTimerMenu')) { window.closeComposerTimerMenu(); return; }
        const toggle = byId('cmpVoToggle');
        if (!toggle) return;
        const r = toggle.getBoundingClientRect();
        const m = document.createElement('div');
        m.id = 'fuTimerMenu';
        m.className = 'fu-timer-menu';
        m.style.bottom = (window.innerHeight - r.top + 10) + 'px';
        m.style.right = Math.max(12, window.innerWidth - r.right) + 'px';
        m.style.pointerEvents = 'auto';
        m.innerHTML = '<div class="ftm-title">Choose how long the media will be kept after opening.</div>' +
            TIMER_OPTIONS.map(o => {
                const on = composerViewOnce ? composerTimer === o.v : o.v === null;
                return '<button type="button" class="ftm-item" data-v="' + (o.v === null ? 'keep' : o.v) +
                    '"><span class="ftm-check">' + (on ? '✓' : '') + '</span>' + o.label + '</button>';
            }).join('');
        m.addEventListener('click', ev => {
            const it = ev.target.closest('.ftm-item');
            if (!it) return;
            const raw = it.dataset.v;
            composerTimer = raw === 'keep' ? null : raw === 'once' ? 'once' : Number(raw);
            composerViewOnce = composerTimer !== null;
            byId('cmpViewOnceCheck').checked = composerViewOnce;
            syncTimerLabel();
            window.closeComposerTimerMenu();
        });
        document.body.appendChild(m);
        setTimeout(() => document.addEventListener('click', window.closeComposerTimerMenu, { once: true }), 0);
    };

    function renderViewOnceTextChip(msg) {
        const mine = msg.sender_id === currentUserId;
        const sending = String(msg.id).startsWith('temp-');
        const opened = getConsumedIndicesForMsg(msg.id).has(0);
        const label = sending ? 'Sending…' : (opened && !mine) ? 'Opened' : 'View once message';
        const inert = sending || (opened && !mine);
        const action = inert ? '' : mine
            ? `onclick="event.stopPropagation();showToast('Sent as view once','o')"`
            : `onclick="event.stopPropagation();openViewOnceText('${msg.id}')"`;
        return `<div class="vo-chip ${opened && !mine ? 'opened' : ''}" ${action} role="button"><span class="vo-ring">1</span><span class="vo-label">${label}</span></div>`;
    }

    function showViewOnceTextModal(text) {
        byId('fuVoTextModal')?.remove();
        const m = document.createElement('div');
        m.id = 'fuVoTextModal';
        m.className = 'fu-confirm-modal open';
        m.innerHTML = '<div class="fu-confirm-card"><h3>View once message</h3><p class="fu-vo-text"></p>' +
            '<div class="fu-confirm-actions"><button class="fu-confirm-danger">Close</button></div></div>';
        m.querySelector('.fu-vo-text').textContent = text;
        m.querySelector('button').onclick = () => m.remove();
        document.body.appendChild(m);
    }

    window.openViewOnceText = async function(msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (!msg || msg.sender_id === currentUserId || getConsumedIndicesForMsg(msgId).has(0)) return;
        const ok = await window.fuConfirm({
            icon: 'info', title: 'Open view once message?',
            message: 'You can read this message only once. After you close it, it will be gone.',
            confirmText: 'Open'
        });
        if (!ok) return;
        const convId = selectedConversationId;
        try {
            const { data, error } = await sb.rpc('claim_view_once', { p_message_id: msgId, p_media_index: 0 });
            if (error) throw error;
            if (convId !== selectedConversationId) return;
            if (!data || data.status !== 'opened') {
                markViewOnceConsumed(msgId, 0);
                showToast('This message has already been opened', 'o');
                return;
            }
        } catch (err) {
            console.warn('view-once text open failed:', err);
            showToast('Unable to open message', 'r');
            return;
        }
        if (convId !== selectedConversationId) return;
        showViewOnceTextModal(msg.text || '');
        markViewOnceConsumed(msgId, 0);
    };

    window.sendViewOnceText = function() {
        const convId = selectedConversationId;
        const conv = currentConv();
        if (!convId || isBlockedConversation || !canSendMessages || editingMessageId) return;
        if (conv && conv.is_note) { showToast('View once is not available in My Note', 'o'); return; }
        if (isPrivateTextConversation(convId)) {
            showToast('View-once text is not available in private chats yet. Send it as a regular encrypted message.', 'o');
            return;
        }
        const input = byId('messageInput');
        const text = input ? input.value.trim() : '';
        if (!text) return;
        const replyTo = replyTargetMessage ? replyTargetMessage.id : null;
        input.value = '';
        input.style.height = 'auto';
        collapseComposer();
        byId('sendBtn')?.classList.remove('visible');
        byId('micBtn')?.classList.add('visible');
        cancelReplyPreview();
        stopTypingBroadcast();
        sendMessageToConv(text, 'text', null, replyTo, null, null, null,
            { view_once: true, view_once_text: true }, convId).then(() => {
            sb.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', convId);
            loadConversations();
        });
    };

    // long-press (or right-click) the send button → "Send view once"
    let vtTimer = null, vtSuppress = false;
    function closeSendOnceMenu() { byId('fuSendOnceMenu')?.remove(); }
    function showSendOnceMenu() {
        closeSendOnceMenu();
        const btn = byId('sendBtn');
        if (!btn) return;
        const r = btn.getBoundingClientRect();
        const m = document.createElement('div');
        m.id = 'fuSendOnceMenu';
        m.className = 'fu-timer-menu';
        m.style.bottom = (window.innerHeight - r.top + 10) + 'px';
        m.style.right = Math.max(12, window.innerWidth - r.right) + 'px';
        m.innerHTML = '<button type="button" class="ftm-item"><span class="ftm-check">1</span>Send view once</button>';
        m.firstChild.addEventListener('click', () => { closeSendOnceMenu(); window.sendViewOnceText(); });
        document.body.appendChild(m);
        setTimeout(() => document.addEventListener('click', closeSendOnceMenu, { once: true }), 0);
    }
    document.addEventListener('pointerdown', e => {
        const b = e.target.closest && e.target.closest('#sendBtn');
        if (!b || b.disabled || editingMessageId) return;
        clearTimeout(vtTimer);
        vtTimer = setTimeout(() => {
            vtSuppress = true;
            setTimeout(() => { vtSuppress = false; }, 700);
            if (navigator.vibrate) navigator.vibrate(12);
            showSendOnceMenu();
        }, 450);
    });
    ['pointerup', 'pointercancel'].forEach(t => document.addEventListener(t, () => clearTimeout(vtTimer)));
    document.addEventListener('contextmenu', e => {
        if (e.target.closest && e.target.closest('#sendBtn')) { e.preventDefault(); showSendOnceMenu(); }
    });
    document.addEventListener('click', e => {
        if (vtSuppress && e.target.closest && e.target.closest('#sendBtn')) {
            e.stopImmediatePropagation();
            e.preventDefault();
            vtSuppress = false;
        }
    }, true);

    (function injectTimerStyles() {
        const s = document.createElement('style');
        s.textContent = `
.cmp-vo-toggle{font-family:inherit}
.fu-timer-menu{position:fixed;z-index:1200;width:min(300px,calc(100vw - 24px));padding:12px 6px 6px;border-radius:26px;background:rgba(44,44,46,.96);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);color:#fff;box-shadow:0 18px 50px rgba(0,0,0,.5)}
.ftm-title{padding:4px 16px 8px;font-size:.95rem;line-height:1.35;color:#fff}
.ftm-item{display:flex;align-items:center;gap:10px;width:100%;padding:13px 16px;background:none;border:0;color:#fff;font:inherit;font-size:1.05rem;font-weight:600;text-align:left;cursor:pointer;border-radius:16px}
.ftm-item:active{background:rgba(255,255,255,.12)}
.ftm-check{width:22px;text-align:center;font-weight:800;flex-shrink:0}
.fu-vo-text{color:var(--text)!important;white-space:pre-wrap;overflow-wrap:anywhere;text-align:left;max-height:50vh;overflow:auto;font-size:1rem!important}`;
        document.head.appendChild(s);
    })();
    // The timer is a body-level fixed menu. Keep it interactive while the
    // composer screen is modal-locked (the generic lock disables other body children).
    const timerMenuPointerStyle = document.createElement('style');
    timerMenuPointerStyle.textContent = 'body.modal-lock > .fu-timer-menu{pointer-events:auto!important;z-index:1200}';
    document.head.appendChild(timerMenuPointerStyle);

    // ═══ end TIMED MEDIA + VIEW-ONCE TEXT ═══

    window.sendComposer = async function() {
        if (!composerItems.length) return;
        const caption = byId('cmpCaption').value.trim();
        const items = composerItems.slice();
        const convId = selectedConversationId;
        const viewOnce = composerViewOnce;
        const replyTo = replyTargetMessage?.id || null;
        if (!convId || isBlockedConversation || !canSendMessages) return;
        if (convId !== selectedConversationId) return;
        closeComposer();
        cancelReplyPreview();

        if (items[0].kind === 'doc') {
            await sendDocumentItem(items[0], caption, convId, replyTo);
        } else {
            await sendMixedMediaItems(items, caption, viewOnce, convId, replyTo);
        }
        await sb.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', convId);
        loadConversations();
    };

    const pendingUploads = new Map();
    const uploadControllers = new Map();
    function setTempUploadProgress(id, pct, convId) {
        const m = pendingUploads.get(id);
        if (!m || m.conversation_id !== convId || !Number.isFinite(pct)) return;
        m.uploadPct = Math.max(0, Math.min(100, pct));
        if (selectedConversationId !== convId) return;
        const el = messagesArea.querySelector('[data-msg-id="' + CSS.escape(id) + '"] .upl-pct');
        if (el) el.textContent = m.uploadPct + '%';
    }
    function uploadRowHtml(msg) {
        const label = typeof msg.uploadPct === 'number' ? msg.uploadPct + '%' : msg.metadata?.private_asset ? 'Sending…' : 'Preparing…';
        return '<div class="upl-row" aria-busy="true"><span class="upl-ring"></span><span class="upl-pct">' + label + '</span></div>';
    }
    window.cancelMediaUpload = function(id) { uploadControllers.get(id)?.abort(); };

    async function sendMixedMediaItems(items, caption, viewOnce, convId = selectedConversationId,
        replyTo = replyTargetMessage?.id || null) {
        if (!convId || !items.length) return;
        if (viewOnce && privateViewOnceEnabled() && !isPrivateTextConversation(convId)) {
            return sendPrivateViewOnceItem(items, caption, convId, replyTo);
        }
        const voMeta = viewOnce ? viewOnceMeta(composerTimer) : {};
        const tempItems = items.map(item => ({ url: item.url, type: item.kind }));
        const tempMeta = { media_items: tempItems, ...voMeta };

        const tempId = pushTemp({
            conversation_id: convId, reply_to: replyTo,
            message_type: 'media', media_url: tempItems[0].url,
            media_urls: tempItems.map(item => item.url), metadata: tempMeta, text: caption
        });
        const controller = new AbortController();
        uploadControllers.set(tempId, controller);
        const hasVideo = items.some(i => i.kind === 'video');
        const hasImage = items.some(i => i.kind === 'image');
        const operation = startActivity(hasVideo && hasImage ? 'media' : hasVideo ? 'video' : 'photo', 'preparing', items.length > 1, convId);
        const sizes = items.map(i => i.file.size || 1);
        const totalSize = sizes.reduce((a, b) => a + b, 0);
        const pcts = items.map(() => 0);
        const progressFor = idx => pct => {
            if (controller.signal.aborted) return;
            pcts[idx] = pct;
            setActivityStage('uploading', operation);
            setTempUploadProgress(tempId, Math.round(pcts.reduce((sum, v, k) => sum + v * sizes[k], 0) / totalSize), convId);
        };
        let encryptedContent = null;
        try {
            if (isPrivateTextConversation(convId)) {
                const descriptors = await Promise.all(items.map((item, idx) =>
                    uploadEncryptedFile(item.file, item.kind, progressFor(idx), controller.signal)));
                if (controller.signal.aborted) return;
                descriptors.forEach((descriptor, idx) => {
                    if (items[idx].url) encryptedMediaObjectUrls.set(descriptor.assetId, items[idx].url);
                });
                encryptedContent = { fu: 2, kind: 'media', caption: caption || '',
                    replyTo: replyTo || null, items: descriptors,
                    ...(viewOnce ? { viewOnce: true } : {}) };
                const decoded = await sendEncryptedContent(convId, encryptedContent);
                dropTemp(tempId);
                if (selectedConversationId === convId &&
                    !messages.some(m => m.id === decoded.id)) messages.push(decoded);
                return;
            }
            const uploaded = await Promise.all(items.map(async (item, idx) => {
                const uploadKind = item.kind === 'video' ? 'video' : 'image';
                const result = await uploadToCloudinary(item.file, uploadKind, progressFor(idx), controller.signal);
                return {
                    url: result.url, type: item.kind,
                    thumb: item.kind === 'video' ? videoThumbUrl(result.url) : result.url,
                    name: item.file.name || '', size: item.file.size || 0
                };
            }));
            if (controller.signal.aborted) return;
            dropTemp(tempId);
            const urls = uploaded.map(item => item.url);
            const finalMeta = { media_items: uploaded, ...voMeta };

            await sendMessageToConv(caption, 'media', urls[0], replyTo, null, urls, null, finalMeta, convId);
        } catch (err) {
            controller.abort(); // abort sibling XHRs; their progress cannot revive the indicator
            dropTemp(tempId);
            if (encryptedContent && err.name !== 'AbortError' && selectedConversationId === convId) {
                messages.push({ id: tempId, conversation_id: convId, sender_id: currentUserId,
                    created_at: new Date().toISOString(), message_type: 'media', text: caption,
                    metadata: tempMeta, media_url: tempItems[0].url, failed: true,
                    _encryptedContent: encryptedContent });
            } else if (err.name !== 'AbortError') showToast('Media upload failed: ' + err.message, 'r');
        } finally {
            uploadControllers.delete(tempId);
            stopActivity(operation);
            if (selectedConversationId === convId) renderMessages();
        }
    }

    async function sendPrivateViewOnceItem(items, caption, convId = selectedConversationId, replyTo = null) {
        if (!await verifyPrivateViewOnceCapability() || items.length !== 1 ||
            !['image', 'video'].includes(items[0]?.kind)) {
            showToast(window.fuT('Only one private photo or video is allowed'), 'o');
            return;
        }
        const conv = conversations.find(c => c.id === convId);
        if (!conv || conv.is_group || conv.is_note) {
            showToast(window.fuT('Private view once is currently available in direct chats only'), 'o');
            return;
        }
        const item = items[0];
        const tempId = pushTemp({
            conversation_id: convId, reply_to: replyTo, text: caption, message_type: 'media', media_url: null, media_urls: null,
            metadata: { view_once: true, private_asset: true,
                media_items: [{ type: item.kind }] }
        });
        const operation = startActivity(item.kind === 'video' ? 'video' : 'photo', 'uploading', false, convId);
        try {
            // No database message exists before the server uploads the file.
            // The Edge Function publishes message + private asset in one transaction.
            const form = new FormData();
            form.append('conversation_id', convId);
            form.append('caption', caption);
            if (replyTo) form.append('reply_to', replyTo);
            form.append('file', item.file);
            const { data, error } = await sb.functions.invoke('chat-private-upload', { body: form });
            if (error || data?.status !== 'published' || !data.message_id) {
                throw error || new Error('Private-media publication failed');
            }
            dropTemp(tempId);
            // Fetch the committed message rather than constructing one from
            // optimistic metadata; realtime can race with the server response.
            if (selectedConversationId === convId) {
                const { data: stored, error: readError } = await sb.from('messages')
                    .select('*').eq('id', data.message_id).maybeSingle();
                if (selectedConversationId !== convId) return;
                if (!readError && stored) {
                    const i = messages.findIndex(m => m.id === stored.id);
                    if (i !== -1) messages[i] = stored;
                    else messages.push(stored);
                }
                renderMessages();
            }
        } catch (err) {
            dropTemp(tempId);
            if (selectedConversationId === convId) renderMessages();
            console.warn('Private view-once send failed', err);
            showToast(err.message || window.fuT('Private media could not be sent'), 'r');
        } finally { stopActivity(operation); }
    }

    function pushTemp(extra) {
        const tempId = 'temp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
        const msg = Object.assign({
            id: tempId, conversation_id: selectedConversationId, sender_id: currentUserId, created_at: new Date().toISOString(),
            uploading: true, message_reactions: [], message_reads: [], reply_to: null, poll_data: null
        }, extra);
        pendingUploads.set(tempId, msg);
        if (selectedConversationId === msg.conversation_id) {
            messages.push(msg); renderMessages(); scrollToBottom();
        }
        return tempId;
    }
    function dropTemp(id) { pendingUploads.delete(id); messages = messages.filter(m => m.id !== id); }

    async function sendImageGroup(imgs, caption, convId = selectedConversationId, replyTo = replyTargetMessage?.id || null) {
        const tempId = pushTemp({
            message_type: 'image', media_url: imgs[0].url, text: caption,
            media_urls: imgs.length > 1 ? imgs.map(i => i.url) : null
        });
        try {
            if (isPrivateTextConversation(convId)) {
                const descriptors = await Promise.all(imgs.map(i => uploadEncryptedFile(i.file, 'image')));
                descriptors.forEach((d, idx) => { if (imgs[idx].url) encryptedMediaObjectUrls.set(d.assetId, imgs[idx].url); });
                const decoded = await sendEncryptedContent(convId, { fu: 2, kind: 'image',
                    caption: caption || '', replyTo: replyTo || null, items: descriptors });
                dropTemp(tempId);
                if (selectedConversationId === convId && !messages.some(m => m.id === decoded.id)) messages.push(decoded);
                return;
            }
            const results = await Promise.all(imgs.map(i => uploadToCloudinary(i.file, 'image')));
            const urls = results.map(r => r.url);
            dropTemp(tempId);
            await sendMessageToConv(caption, 'image', urls[0], replyTo, null, urls.length > 1 ? urls : null, null, null, convId);
        } catch (err) {
            dropTemp(tempId); if (selectedConversationId === convId) renderMessages();
            showToast('Upload failed: ' + err.message, 'r');
        }
    }
    async function sendVideoItem(v, caption, convId = selectedConversationId, replyTo = replyTargetMessage?.id || null) {
        const tempId = pushTemp({ message_type: 'video', media_url: v.url, text: caption });
        try {
            if (isPrivateTextConversation(convId)) {
                const descriptor = await uploadEncryptedFile(v.file, 'video');
                if (v.url) encryptedMediaObjectUrls.set(descriptor.assetId, v.url);
                const decoded = await sendEncryptedContent(convId, { fu: 2, kind: 'video',
                    caption: caption || '', replyTo: replyTo || null, items: [descriptor] });
                dropTemp(tempId);
                if (selectedConversationId === convId && !messages.some(m => m.id === decoded.id)) messages.push(decoded);
                return;
            }
            const r = await uploadToCloudinary(v.file, 'video');
            dropTemp(tempId);
            await sendMessageToConv(caption, 'video', r.url, replyTo, null, null, null, null, convId);
        } catch (err) {
            dropTemp(tempId); if (selectedConversationId === convId) renderMessages();
            showToast('Upload failed: ' + err.message, 'r');
        }
    }
    async function sendDocumentItem(it, caption, convId = selectedConversationId, replyTo = replyTargetMessage?.id || null) {
        const tempId = pushTemp({ message_type: 'document', media_url: it.url, metadata: it.meta, text: caption });
        try {
            if (isPrivateTextConversation(convId)) {
                const descriptor = await uploadEncryptedFile(it.file, 'document');
                if (it.thumbBlob) {
                    try {
                        const thumb = await uploadEncryptedFile(
                            new File([it.thumbBlob], 'thumb.jpg', { type: it.thumbBlob.type || 'image/jpeg' }), 'image');
                        descriptor.thumb = { assetId: thumb.assetId, url: thumb.url, key: thumb.key,
                            noncePrefix: thumb.noncePrefix, chunkSize: thumb.chunkSize,
                            size: thumb.size, mime: thumb.mime };
                    } catch (e) { /* thumbnail is optional */ }
                }
                const decoded = await sendEncryptedContent(convId, { fu: 2, kind: 'document',
                    caption: caption || '', replyTo: replyTo || null, items: [descriptor] });
                dropTemp(tempId);
                if (selectedConversationId === convId && !messages.some(m => m.id === decoded.id)) messages.push(decoded);
                return;
            }
            const up = await uploadToCloudinary(it.file, 'raw');
            let thumb = null;
            if (it.thumbBlob) { try { thumb = (await uploadToCloudinary(it.thumbBlob, 'image')).url; } catch (e) {} }
            dropTemp(tempId);
            await sendMessageToConv(caption, 'document', up.url, replyTo, null, null, null,
                Object.assign({}, it.meta, thumb ? { thumb } : {}), convId);
        } catch (err) {
            dropTemp(tempId); if (selectedConversationId === convId) renderMessages();
            showToast('Document upload failed: ' + err.message, 'r');
        }
    }

    window.toggleComposerExpand = function() {
        byId('messageInputArea').classList.toggle('expanded');
        const inp = byId('messageInput');
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.focus();
    };
    function collapseComposer() {
        byId('messageInputArea').classList.remove('expanded');
        const eb = byId('expandBtn');
        if (eb) eb.classList.remove('show');
    }

    window.openGroupSearch = function() {
        if (!selectedConversationId) { showToast(window.fuT('Open a chat first'), 'o'); return; }
        if (byId('fuProfileScreen').classList.contains('open')) closeChatProfileModal();
        chatSearch = { open: true, term: '', matchIds: [], idx: -1 };
        byId('chatView').classList.add('searching');
        const inp = byId('chatSearchInput');
        inp.value = '';
        byId('csnCount').textContent = '';
        setTimeout(() => inp.focus(), 60);
    };
    window.onChatSearchInput = function(v) {
        const term = v.trim();
        const q = term.toLowerCase();
        chatSearch.term = term;
        chatSearch.matchIds = q ? messages.filter(m => !m.is_system && !(m.metadata && m.metadata.view_once) && (m.text || '').toLowerCase().includes(q)).map(m => m.id) : [];
        chatSearch.idx = chatSearch.matchIds.length - 1;
        renderMessages();
        focusSearchMatch();
    };
    function focusSearchMatch() {
        const n = chatSearch.matchIds.length;
        byId('csnCount').textContent = chatSearch.term ? (n ? (chatSearch.idx + 1) + ' of ' + n : 'No results') : '';
        byId('csnUp').disabled = !n || chatSearch.idx <= 0;
        byId('csnDown').disabled = !n || chatSearch.idx >= n - 1;
        messagesArea.querySelectorAll('.search-current').forEach(e => e.classList.remove('search-current'));
        if (!n) return;
        const el = messagesArea.querySelector('[data-msg-id="' + chatSearch.matchIds[chatSearch.idx] + '"]');
        if (el) { el.classList.add('search-current'); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
    }
    window.chatSearchStep = function(dir) {
        const i = chatSearch.idx + dir;
        if (i < 0 || i >= chatSearch.matchIds.length) return;
        chatSearch.idx = i;
        focusSearchMatch();
    };
    window.closeChatSearch = function() {
        chatSearch = { open: false, term: '', matchIds: [], idx: -1 };
        byId('chatView').classList.remove('searching');
        if (!isBlockedConversation) renderMessages();
    };

    // ═══ CHANGE I: background fallback preserves gradient ═══
    function applyChatBackground(bg) {
        const isSolid = bg && bg.startsWith('solid:');
        if (isSolid) {
            messagesArea.style.backgroundImage = 'none';
            messagesArea.style.backgroundColor = bg.replace('solid:', '');
        } else {
            messagesArea.style.backgroundColor = '';
            if (bg) {
                messagesArea.style.backgroundImage = `url(${bg})`;
                messagesArea.style.backgroundSize = 'cover';
                messagesArea.style.backgroundPosition = 'center';
                messagesArea.style.backgroundRepeat = 'no-repeat';
            } else {
                ['backgroundImage', 'backgroundSize', 'backgroundPosition', 'backgroundRepeat']
                    .forEach(p => { messagesArea.style[p] = ''; });
            }
        }
        messagesArea.style.backgroundAttachment = 'scroll';
        document.querySelectorAll('.chat-view-header, .message-input-area').forEach(el => {
            el.classList.remove('wp-glass');
            el.style.removeProperty('--wp-img');
            el.style.removeProperty('--wp-color');
        });
    }
    // ═══ end CHANGE I ═══

    function pollStats(poll) {
        const n = poll.options.length;
        const v = poll.voters;
        let counts;
        if (v) {
            counts = Array(n).fill(0);
            Object.values(v).forEach(i => { if (counts[i] !== undefined) counts[i]++; });
        } else {
            counts = poll.options.map(o => o.votes || 0);
        }
        return { counts, total: counts.reduce((a, b) => a + b, 0) };
    }

    // ═══ B7: fixed poll bubble layout ═══
    function renderPollHtml(msg, textContent) {
        const poll = typeof msg.poll_data === 'string' ? JSON.parse(msg.poll_data) : msg.poll_data;
        const { counts, total } = pollStats(poll);
        const mine = pollVotesByMessage.get(msg.id);
        const expired = poll.expiresAt && new Date(poll.expiresAt) < new Date();
        const CHECK = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
        const BARS = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>';
        const opts = poll.options.map((o, i) => {
            const pct = total ? Math.round(counts[i] / total * 100) : 0;
            return `
            <div class="poll3-opt ${mine === i ? 'sel' : ''}" ${expired ? 'style="cursor:default"' : `onclick="handlePollOptionClick('${msg.id}',${i})"`}>
                <div class="poll3-radio">${CHECK}</div>
                <div class="poll3-main">
                    <div class="poll3-line"><span>${escapeHtml(o.text)}</span><span class="poll3-count">${counts[i]}</span></div>
                    <div class="poll3-bar"><i style="width:${pct}%"></i></div>
                </div>
            </div>`;
        }).join('');
        const end = poll.expiresAt
            ? (expired ? ' · Poll ended' : ' · Ends ' + new Date(poll.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))
            : '';
        return `
        <div class="poll3">
            <div class="poll3-head">
                <div class="poll3-ico">${BARS}</div>
                <div style="min-width:0;"><div class="poll3-q">${escapeHtml(poll.question)}</div><div class="poll3-hint">${expired ? 'Poll ended' : 'Select one'}</div></div>
            </div>
            ${opts}
            <div class="poll3-foot">${total} vote${total !== 1 ? 's' : ''}${end}</div>
            <button class="poll3-view" onclick="event.stopPropagation();showPollVoters('${msg.id}')">View votes</button>
        </div>` + (textContent ? captionHtml(textContent) : '');
    }
    // ═══ end B7 ═══

    // ═══ B7: full-screen poll votes screen ═══
    function ensurePollVotesScreen() {
        let s = document.getElementById('fuPollVotesScreen');
        if (!s) {
            s = document.createElement('div');
            s.id = 'fuPollVotesScreen';
            s.className = 'fu-screen pv-screen';
            s.innerHTML = `
                <div class="fu-screen-header">
                    <button onclick="closePollVotesScreen()"><i class="ri-arrow-left-line"></i></button>
                    <h3>Poll votes</h3>
                </div>
                <div class="fu-body" id="pvBody"></div>`;
            document.body.appendChild(s);
        }
        return s;
    }
    window.closePollVotesScreen = function() {
        const s = document.getElementById('fuPollVotesScreen');
        if (s) s.classList.remove('open');
        unlockBody();
    };

    window.showPollVoters = async function(msgId) {
        const msg = messages.find(m => m.id === msgId);
        if (!msg) return;
        const poll = typeof msg.poll_data === 'string' ? JSON.parse(msg.poll_data) : msg.poll_data;
        if (!poll || !Array.isArray(poll.options)) return;

        const scr = ensurePollVotesScreen();
        const body = scr.querySelector('#pvBody');
        body.innerHTML = '<div class="fu-empty-tab">Loading votes…</div>';
        lockBody();
        requestAnimationFrame(() => scr.classList.add('open'));

        const { data, error } = await sb.from('chat_poll_votes')
            .select('user_id, option_index').eq('message_id', msgId);
        if (error) { body.innerHTML = '<div class="fu-empty-tab">Could not load votes.</div>'; return; }

        const rows = data || [];
        const total = rows.length;
        const ids = [...new Set(rows.map(r => r.user_id))];
        const pm = {};
        if (ids.length) {
            const { data: profs } = await sb.from('profiles')
                .select('id, display_name, username, avatar_url').in('id', ids);
            (profs || []).forEach(p => { pm[p.id] = p; });
        }

        const perOption = poll.options.map((o, i) => rows.filter(r => r.option_index === i).map(r => r.user_id));
        const top = Math.max(0, ...perOption.map(a => a.length));
        const end = poll.expiresAt
            ? (new Date(poll.expiresAt) < new Date() ? ' · Poll ended' : ' · Ends ' + new Date(poll.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))
            : '';

        body.innerHTML = `
            <div class="pv-hero">
                <small>Poll</small>
                <h2>${escapeHtml(poll.question)}</h2>
                <p>${total} vote${total !== 1 ? 's' : ''}${end}</p>
            </div>` + poll.options.map((o, i) => {
                const who = perOption[i];
                const pct = total ? Math.round(who.length / total * 100) : 0;
                const voters = who.length ? who.map(id => {
                    const p = pm[id] || {};
                    return `<div class="pv-voter">
                        <img src="${getAvatar(p)}" alt="" ${avatarErrAttr()}>
                        <div><b>${escapeHtml(id === currentUserId ? 'You' : getDisplayName(p))}</b>${p.username ? `<span>@${escapeHtml(p.username)}</span>` : ''}</div>
                    </div>`;
                }).join('') : '<div class="pv-none">No votes yet</div>';
                return `
                <div class="pv-card">
                    <div class="pv-head">
                        <div class="pv-opt">${escapeHtml(o.text)}</div>
                        ${who.length && who.length === top ? '<span class="pv-lead">Leading</span>' : ''}
                        <div class="pv-num"><b>${who.length}</b><small>${pct}%</small></div>
                    </div>
                    <div class="pv-bar"><i style="width:${pct}%"></i></div>
                    ${voters}
                </div>`;
            }).join('');
    };
    // ═══ end B7 ═══

    const SIDE_PANELS = ['fuProfileScreen', 'fuThemeScreen', 'fuWallpaperScreen', 'fuBubbleScreen', 'disappearingScreen'];
    function closeSidePanels() {
        let any = false;
        SIDE_PANELS.forEach(id => {
            const el = byId(id);
            if (el && el.classList.contains('open')) { el.classList.remove('open'); any = true; }
        });
        if (any) unlockBody();
        return any;
    }
    document.addEventListener('click', function(e) {
        if (window.innerWidth < 769) return;
        if (!SIDE_PANELS.some(id => byId(id) && byId(id).classList.contains('open'))) return;
        if (e.target.closest('.fu-screen, .poll-modal, .fu-action-sheet-backdrop, .fu-confirm-modal, .fu-lb, .mfs, #tw')) return;
        closeSidePanels();
    }, true);
    document.addEventListener('keydown', function(e) {
        if (e.key !== 'Escape') return;
        if (!closeSidePanels() && chatSearch.open) closeChatSearch();
    });

    async function initChat() {
        const user = getCurrentUser();
        if (!user || !user.isLoggedIn) {
            showToast(window.fuT('Please sign in to view messages'), 'o');
            if (window.AuthUser && window.AuthUser.openModal) {
                window.AuthUser.openModal('signup', () => { window.location.reload(); });
            }
            return;
        }
        currentUserId = user.id;

        syncFreeUpperUnreadBadge();

        messageInputArea.dataset.defaultHtml = messageInputArea.innerHTML;

        const { data: profile } = await sb.from('profiles').select('id, username, display_name, display_username, avatar_url, bio, verified_status, is_private, is_online, last_seen_at').eq('id', currentUserId).single();
        currentUserProfile = profile || {};
        const headerAvatar = document.getElementById('myHeaderAvatar');
        if (headerAvatar) {
            // The header belongs to the authenticated user, not the chat partner.
            // Prefer the fresh profile record; fall back to the signed-in Auth metadata.
            const authAvatar = user.user_metadata?.avatar_url || user.user_metadata?.picture ||
                user.user_metadata?.avatar || '';
            headerAvatar.onerror = () => {
                headerAvatar.onerror = null;
                headerAvatar.src = DEFAULT_AVATAR;
            };
            headerAvatar.src = currentUserProfile.avatar_url ||
                currentUserProfile.avatar || authAvatar || DEFAULT_AVATAR;
            headerAvatar.alt = 'My profile photo';
        }

        await sb.from('profiles').update({ is_online: true, last_seen_at: new Date().toISOString() }).eq('id', currentUserId);
        presenceHeartbeatInterval = setInterval(() => {
            sb.from('profiles').update({ is_online: true, last_seen_at: new Date().toISOString() }).eq('id', currentUserId).then(()=>{}).catch(()=>{});
        }, 25000);
        document.addEventListener('visibilitychange', () => {
            const online = document.visibilityState === 'visible';
            sb.from('profiles').update({ is_online: online, last_seen_at: new Date().toISOString() }).eq('id', currentUserId).then(()=>{}).catch(()=>{});
            if (online) syncFreeUpperUnreadBadge();
            else if (myTypingActive) stopTypingBroadcast();
        });
        window.addEventListener('pagehide', () => {
            sb.from('profiles').update({ is_online: false, last_seen_at: new Date().toISOString() }).eq('id', currentUserId);
            stopTypingBroadcast();
            stopActivity();
            clearAllActivity();
            uploadControllers.forEach(controller => controller.abort());
        });

        setupFreeUpperNotifications();

        await Promise.all([loadMutualFollowers(), loadMyBlockList()]);
        await loadConversations();
        // Encryption is on by default: provision this device silently.
        void ensurePrivateTextDevice();
        subscribeToMessages();
        subscribeToConversations();
        subscribeToPartnerPresence();

        // ═══ CHANGE H: realtime seen ticks + fallback polls ═══
        subscribeToReads();
        setInterval(refreshSentReceipts, 5000);
        setInterval(() => {
            const c = currentConv();
            if (c && !c.is_group && !c.is_note) renderPartnerStatus(c);
        }, 20000);
        // ═══ end CHANGE H ═══

        const path = window.location.pathname;
        const match = path.match(/\/join\/([a-z0-9]+)/i);
        if (match) {
            const code = match[1];
            try {
                const { data, error } = await sb.rpc('join_group_via_code', { p_invite_code: code });
                if (error) throw error;
                if (data.status === 'joined') {
                    showToast(window.fuT('You joined the group!'), 'g');
                    const myName = getDisplayName(currentUserProfile || {}) || 'A member';
                    await postSystemMessage(data.conversation_id, `${myName} joined the group`);
                    await loadConversations();
                    selectConversation(data.conversation_id);
                } else if (data.status === 'already_member') {
                    showToast(window.fuT('You are already in this group'), 'o');
                    await loadConversations();
                    selectConversation(data.conversation_id);
                } else if (data.status === 'pending_approval') {
                    showToast(window.fuT('Join request sent — waiting for admin approval'), 'p');
                }
                window.history.replaceState({}, '', '/messages');
            } catch (err) {
                showToast(err.message || 'Invalid invite link', 'r');
                window.history.replaceState({}, '', '/messages');
            }
        } else {
            const params = new URLSearchParams(window.location.search);
            const conversationId = params.get('conversation');
            const uid = params.get('uid');

            if (conversationId) {
                const existing = conversations.find(c => c.id === conversationId);
                if (existing) {
                    await selectConversation(existing.id);
                } else {
                    await loadConversations();
                    const loaded = conversations.find(c => c.id === conversationId);
                    if (loaded) {
                        await selectConversation(loaded.id);
                    } else {
                        showToast(window.fuT('Conversation not found'), 'o');
                    }
                }
                history.replaceState({}, '', window.location.pathname);
            } else if (uid) {
                const existing = conversations.find(c => c.otherUserId === uid);
                if (existing) {
                    await selectConversation(existing.id);
                } else {
                    const { data, error } = await sb.from('profiles').select('id').eq('id', uid).single();
                    if (!error && data) await startConversationWith(uid);
                }
                history.replaceState({}, '', window.location.pathname);
            } else if (!selectedConversationId) {
                messagesArea.innerHTML = `
                    <div class="no-messages">
                        ${emptyChatIllustration()}
                        <h3>No conversation selected</h3>
                        <p>Choose a conversation from the list or start a new one.</p>
                    </div>
                `;
            }
        }
    }

    waitForSupabase(function(client) {
        sb = client;
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', initChat);
        } else {
            initChat();
        }
    });

})();
