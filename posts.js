// =====================================================================
// posts.js
// FreeUpper Data/API Layer — v4.2.0 (comment image_url support)
// =====================================================================
//
// PURPOSE
// -----------------------------------------------------------------
// This is the ONLY file that talks to Supabase for post + comment data.
//
//   index-algorithm.js   → never queries Supabase, only scores objects
//   index-feed.js        → calls THIS file's functions, never sb directly
//                            (except profiles.interests — owned elsewhere)
//   index-render.js      → never queries anything, pure coordinator
//   index-interactions.js→ never queries anything, pure notifier
//   index.html           → calls index-feed.js, which calls this file
//
// CHANGELOG
// -----------------------------------------------------------------
// v4.2.0
//   - mapComment() now surfaces the database column `image_url` as
//     `comment.imageUrl` (empty string when absent), so comment rows
//     can carry an optional attached image from the same Cloudinary
//     pipeline used by posts.
//   - addComment() now accepts a fifth argument `imageUrl` and writes
//     it to `comments.image_url` on insert. A comment may now be
//     either text, image, or both — the empty-check is now
//     `!text && !mediaUrl` instead of `!text`.
//   - COMMENT_SELECT unchanged (uses `*`, so image_url flows through
//     automatically once the column exists).
//
//   ⚠️  REQUIRES DB MIGRATION: `comments.image_url` (text, nullable)
//       must exist before addComment() will succeed with an image.
//       Text-only comments continue to work without the column, but
//       the insert will still fail because PostgREST validates the
//       whole payload — apply the migration before deploying this
//       build to production.
//
// v4.1.4
//   - mapPost()'s thumbnailUrl fallback no longer falls through to
//     row.media_url or media[0].url for VIDEOS. For a video, media_url
//     is the MP4 itself, and an <img src="…mp4"> is a broken image,
//     not a thumbnail. Videos now return '' when no stored poster
//     exists, which lets profile.html fall back to a real <video>
//     element for pre-thumbnail posts.
//   - Images are unaffected: they still fall through to media_url /
//     media[0].url, because for an image, media_url IS the thumbnail.
//   - createPost() and loadPostPreview() are unchanged from v4.1.3.
//     Both already write/read thumbnail_url correctly.
//
// v4.1.3
//   - createPost() now writes thumbnail_url explicitly, sourced from
//     fields.thumbnailUrl, then media[0].thumbnailUrl, then
//     media[0].thumbnail_url.
//
// FEATURE CHECKLIST (everything discussed, confirmed present below):
// -----------------------------------------------------------------
//   ✅ Feed loading (candidates, with repost context, pagination)
//   ✅ Single post load / preview
//   ✅ Create / delete post
//   ✅ Comments: load, add (with parent_id for replies)
//   ✅ Comments: image attachment (optional, via image_url)
//   ✅ Comments: reply_count tracked on parent
//   ✅ Comments: edit (ownership-checked via edit_comment RPC)
//   ✅ Comments: delete (ownership-checked via delete_comment RPC —
//                author OR post-owner may delete)
//   ✅ Comments: like/unlike
//   ✅ Comments: report (shared reports table, target_type: 'comment')
//   ✅ Comments: pin/unpin (post-owner only, one pinned per post)
//   ✅ Post like/unlike, bookmark, repost (+ comment), share, view
//   ✅ Post hide/unhide, comments on/off, report, delete
//   ✅ Realtime subscriptions (full table set + legacy repost-only)
//
// DEPENDENCIES: window.sb (Supabase client) must be loaded first.
//
// =====================================================================

(function () {
  'use strict';

  // ===================================================================
  // SUPABASE
  // ===================================================================
  if (!window.sb) {
    console.error('posts.js: Supabase client missing. Load your Supabase client first.');
    return;
  }
  const sb = window.sb;
  // Quote reads are opt-in. Video keeps its existing query path; Explore keeps its renderer.
  const quoteUIEnabled = !!window.document?.querySelector('script[data-fu-quotes]');
  // Release step only: change after production migration verification and approval.
  const QUOTE_PUBLISHING_REVIEWED = true;
  const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let quoteCapabilityPromise = null;
  async function getQuoteCapabilities(refresh = false) {
    if (!quoteUIEnabled) return { schemaVersion: 0, readEnabled: false, publishingEnabled: false };
    if (refresh || !quoteCapabilityPromise) {
      quoteCapabilityPromise = Promise.resolve(sb.rpc('quote_repost_status')).then(({ data, error }) =>
        !error && data?.schemaVersion === 1 ? data : { schemaVersion: 0, readEnabled: false, publishingEnabled: false }
      ).catch(() => ({ schemaVersion: 0, readEnabled: false, publishingEnabled: false }));
    }
    return quoteCapabilityPromise;
  }
  async function canPublishQuote() {
    if (!QUOTE_PUBLISHING_REVIEWED || !quoteUIEnabled) return false;
    return !!(await getQuoteCapabilities(true)).publishingEnabled;
  }
  function mapQuotedPost(row) {
    if (!row || row.visibility !== 'public' || row.is_hidden || row.is_deleted) return null;
    const media = normalizeMedia(row);
    if (media.some(m => m.protected)) return null;
    return { id: row.id, user_id: row.user_id, profile: normalizeProfile(row.profiles),
      title: row.title || '', content: row.content || '', visibility: 'public',
      timestamp: safeDate(row.created_at), media, unavailable: false };
  }
  async function loadQuotablePost(postId) {
    if (!quoteUIEnabled || !UUID_PATTERN.test(postId || '')) return null;
    const { data, error } = await sb.rpc('get_quotable_post', { p_post_id: postId });
    if (error) return null; // Missing migration, denied target, or network error: fail closed.
    return mapQuotedPost(data);
  }
  async function enrichQuotePosts(posts) {
    if (!quoteUIEnabled) return posts;
    const ids = posts.filter(p => p.isQuote && p.quotedPostId).map(p => p.id);
    // Bound the batch and never recursively map the embedded post as a feed post.
    for (let start = 0; start < ids.length; start += 100) {
      let result;
      try { result = await sb.rpc('load_quote_references', { p_post_ids: ids.slice(start, start + 100) }); }
      catch (_) { continue; }
      const { data, error } = result;
      if (error) continue; // Outer authored post remains visible with an unavailable embed.
      const originals = new Map((data || []).map(row => [row.post_id, mapQuotedPost(row.original)]));
      posts.forEach(post => { if (originals.get(post.id)) post.quotedPost = originals.get(post.id); });
    }
    return posts;
  }

  // ===================================================================
  // CONFIG
  // ===================================================================
  const CONFIG = {
    DEFAULT_LIMIT: 20,
    MAX_LIMIT: 150,
    DEFAULT_CATEGORY: 'General',
    DEFAULT_SOURCE: 'composer',
    REALTIME_TABLES: [
      'posts',
      'comments',
      'post_likes',
      'comment_likes',
      'reposts',
      'bookmarks',
      'shares'
    ]
  };

  // ===================================================================
  // AUTH HELPERS
  // ===================================================================
  async function getCurrentUser() {
    try {
      const { data: { user }, error } = await sb.auth.getUser();
      if (error) {
        console.warn('getCurrentUser:', error);
        return null;
      }
      return user || null;
    } catch (error) {
      console.warn('getCurrentUser exception:', error);
      return null;
    }
  }

  async function requireUser() {
    const user = await getCurrentUser();
    if (!user) {
      throw new Error('You must be logged in to perform this action.');
    }
    return user;
  }

  // Recommendation Phase 1: report a corroborated engagement after the
  // interaction write succeeds. Centralized here so every surface
  // (home/profile/search/shared/gallery) is covered exactly once;
  // the server verifies the interaction row exists. No-op when the
  // reporter is not loaded on this page.
  function reportEngaged(postId, action) {
    try {
      window.FreeUpperImpressions?.engaged(postId, { action });
    } catch (err) { /* reporting never blocks the interaction */ }
  }

  // ===================================================================
  // GUEST VIEW ID
  // -------------------------------------------------------------
  // Gives every non-authenticated browser a stable anonymous ID.
  // This is NOT a user account and contains no personal information.
  // Used only for view deduplication so guests get the same 24-hour
  // "1 view per viewer per post" rule that logged-in users get.
  // ===================================================================
  function getGuestViewId() {
    try {
      let guestId = localStorage.getItem('freeupper_guest_view_id');
      if (!guestId) {
        guestId = crypto.randomUUID();
        localStorage.setItem('freeupper_guest_view_id', guestId);
      }
      return guestId;
    } catch (error) {
      console.warn('Could not create guest view ID:', error);
      return null;
    }
  }

  // ===================================================================
  // GENERAL HELPERS
  // ===================================================================
  function normalizeLimit(limit) {
    const value = Number(limit);
    if (!Number.isFinite(value)) return CONFIG.DEFAULT_LIMIT;
    return Math.min(Math.max(Math.floor(value), 1), CONFIG.MAX_LIMIT);
  }

  function normalizeOffset(offset) {
    const value = Number(offset);
    if (!Number.isFinite(value)) return 0;
    return Math.max(Math.floor(value), 0);
  }

  function safeArray(value) {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        return [];
      }
    }
    return [];
  }

  function safeNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  function safeDate(value) {
    if (!value) return null; // Missing server event times must not look newly created.
    return value;
  }

  // ===================================================================
  // MEDIA NORMALIZATION
  // -------------------------------------------------------------
  // Untouched in v4.2.0. The read path already surfaces thumbnailUrl
  // from either the media JSON item or the legacy row.thumbnail_url
  // single-media fallback.
  // ===================================================================
  function normalizeMedia(row) {
    let media = safeArray(row.media);

    if (!media.length && row.media_url) {
      media = [{
        url: row.media_url,
        type: row.media_type || 'image',
        thumbnailUrl: row.thumbnail_url || ''
      }];
    }

    return media
      .filter(Boolean)
      .map((item) => {
        if (typeof item === 'string') {
          return { url: item, type: 'image', thumbnailUrl: '' };
        }
        // Protected-first posts store opaque registry UUIDs, not public URLs.
        // Never derive a Cloudinary URL from an asset ID. The viewer must
        // authenticate against /api/post-media for each media request.
        if (item.asset_id) {
          return {
            type: item.type || 'image',
            assetId: item.asset_id,
            thumbnailAssetId: item.thumbnail_asset_id || null,
            protected: true,
            url: '',
            thumbnailUrl: ''
          };
        }
        return {
          ...item,
          url: item.url || '',
          type: item.type || item.media_type || 'image',
          thumbnailUrl: item.thumbnailUrl || item.thumbnail_url || ''
        };
      })
      .filter(item => !!item.url || (item.protected && item.assetId));
  }

  // ===================================================================
  // PROFILE NORMALIZATION
  // ===================================================================
  function normalizeProfile(profile) {
    if (!profile) return null;
    return {
      id: profile.id || null,
      display_name: profile.display_name || 'Anonymous',
      username: profile.username || '',
      display_username: profile.display_username || profile.username || '',
      avatar_url: profile.avatar_url || '',
      verified: !!profile.verified,
      verified_status: profile.verified_status || 'none',
      is_private: !!profile.is_private,
      // Public display location only (editable in profile settings).
      // Private first-signup/home location is never selected here.
      profile_country_code: profile.profile_country_code || null,
      profile_region: profile.profile_region || null
    };
  }

  // ===================================================================
  // MAP DATABASE POST → FREEUPPER POST
  // -------------------------------------------------------------
  // This exact shape is the contract index-algorithm.js and
  // index-feed.js were written against. Do not rename fields here
  // without updating both of those files.
  //
  // thumbnailUrl fallback chain (v4.1.4):
  //   row.thumbnail_url
  //     → media[0].thumbnailUrl
  //     → (images only) row.media_url
  //     → (images only) media[0].url
  //     → ''
  //
  // Videos deliberately stop at the stored thumbnail. For a video,
  // media_url is the MP4 itself, and an <img> pointing at an MP4 is
  // a broken image, not a thumbnail. Returning '' lets the view fall
  // back to the legacy <video> element for pre-thumbnail posts.
  // ===================================================================
  function mapPost(row, interactionState = {}) {
    if (!row) return null;

    const media = normalizeMedia(row);
    // Registry-backed posts must never fall back to legacy public URLs.
    const protectedMedia = media.some(item => item.protected === true);
    const profile = normalizeProfile(row.profiles);

    return {
      // Identity
      id: row.id,
      short_code: row.short_code || null,
      shortCode: row.short_code || null,
      user_id: row.user_id,

      // Author
      profile,

      // Content
      title: row.title || '',
      description: row.description || '',
      content: row.content || '',
      category: row.category || CONFIG.DEFAULT_CATEGORY, // legacy fallback only
      tags: safeArray(row.tags),
      mentions: safeArray(row.mentions),

      // Media
      media,
      visibility: row.visibility || 'public',
      protectedMedia,
      mediaUrl: protectedMedia ? '' : (row.media_url || media[0]?.url || ''),
      mediaType: row.media_type || media[0]?.type || null,
      thumbnailUrl: (function () {
        if (protectedMedia) return '';
        var stored = row.thumbnail_url || media[0]?.thumbnailUrl || '';
        if (stored) return stored;
        // Only images can safely use their media URL as a thumbnail.
        // For videos, media_url is the actual video file.
        var mediaType = row.media_type || media[0]?.type || '';
        if (mediaType === 'image') {
          return row.media_url || media[0]?.url || '';
        }
        return '';
      })(),

      // Sound
      sound_id: row.sound_id || null,

      // Source / text template
      source: row.source || CONFIG.DEFAULT_SOURCE,
      textTemplateId: row.text_template_id || null,

      // Timestamps
      timestamp: safeDate(row.created_at),
      createdAt: safeDate(row.created_at),
      date: safeDate(row.created_at), // alias used in places index.html reads post.date

      // Counters
      views: safeNumber(row.views),
      comments: safeNumber(row.comment_count),
      likes: safeNumber(row.like_count),
      // Canonical like count for Home/Post System readers. Without this,
      // a reloaded post (loadPostById) rendered 0 likes on Home (v2.5.20).
      reactions: { like: safeNumber(row.like_count) },
      repostCount: safeNumber(row.repost_count),
      bookmarkCount: safeNumber(row.bookmark_count),
      shareCount: safeNumber(row.share_count),

      // Current user's interaction state
      likedByMe: !!interactionState.likedByMe,
      bookmarkedByMe: !!interactionState.bookmarkedByMe,
      myRepost: !!interactionState.myRepost,
      myRepostText: interactionState.myRepost ? (interactionState.myRepost.comment || '') : '',
      myRepostTime: interactionState.myRepost ? (interactionState.myRepost.created_at || null) : null,

      // Moderation
      is_hidden: !!row.is_hidden,
      commentsHidden: !!row.comments_hidden,

      // Algorithm metadata — reserved, populated by index-algorithm.js only.
      // posts.js deliberately never writes to these.
      algorithmScore: null,
      recommendationReason: null,
      rankingSignals: null,

      // Internal cache slot used by index-algorithm.js's getPostTopics().
      // posts.js never sets this — documented here so it's not
      // accidentally stripped by a future refactor.
      _topics: undefined
    };
  }

  // ===================================================================
  // MAP DATABASE COMMENT → FREEUPPER COMMENT
  // -------------------------------------------------------------
  // Shared shape for both top-level comments and replies — a reply is
  // just a comment row with parent_id set. Includes pinned/edited state
  // and the optional image attachment (image_url → imageUrl).
  //
  // v4.2.0: imageUrl added. Empty string when the comment has no
  // attached image, so callers can truthy-check safely.
  // ===================================================================
  function mapComment(row, likedByMe = false) {
    if (!row) return null;
    return {
      id: row.id,
      postId: row.post_id,
      message: row.message || '',
      imageUrl: row.image_url || '',
      parentId: row.parent_id || null,
      userId: row.user_id,
      time: safeDate(row.created_at),
      updatedAt: row.updated_at || null,
      edited: !!row.edited,
      pinned: !!row.pinned,
      approved: row.approved,
      likeCount: safeNumber(row.like_count),
      replyCount: safeNumber(row.reply_count),
      likedByMe: !!likedByMe,
      profile: normalizeProfile(row.profiles) || {},
      mentions: safeArray(row.mentions)
    };
  }

  // ===================================================================
  // SELECT STRINGS
  // ===================================================================
  const POST_PROFILE_SELECT = `
    id,
    display_name,
    username,
    display_username,
    avatar_url,
    verified,
    verified_status,
    is_private,
    profile_country_code,
    profile_region
  `;

  const POST_SELECT = `
    *,
    profiles:user_id (
      ${POST_PROFILE_SELECT}
    )
  `;

  const COMMENT_SELECT = `
    *,
    profiles:user_id (
      id, display_name, username, display_username, avatar_url, verified, verified_status
    )
  `;

  // ===================================================================
  // LOAD CURRENT USER INTERACTIONS (posts)
  // ===================================================================
  async function loadInteractionState(postIds, userId = null) {
    const ids = [...new Set((postIds || []).filter(Boolean).map(String))];

    if (!ids.length || !userId) {
      return { likedIds: new Set(), bookmarkedIds: new Set(), repostMap: new Map() };
    }

    const [likesResult, bookmarksResult, repostsResult] = await Promise.all([
      sb.from('post_likes').select('post_id').eq('user_id', userId).in('post_id', ids),
      sb.from('bookmarks').select('post_id').eq('user_id', userId).in('post_id', ids),
      sb.from('reposts').select('post_id, comment, created_at').eq('user_id', userId).in('post_id', ids)
    ]);

    if (likesResult.error) console.warn('loadInteractionState likes:', likesResult.error);
    if (bookmarksResult.error) console.warn('loadInteractionState bookmarks:', bookmarksResult.error);
    if (repostsResult.error) console.warn('loadInteractionState reposts:', repostsResult.error);

    return {
      likedIds: new Set((likesResult.data || []).map(row => row.post_id)),
      bookmarkedIds: new Set((bookmarksResult.data || []).map(row => row.post_id)),
      repostMap: new Map((repostsResult.data || []).map(row => [row.post_id, row]))
    };
  }

  // ===================================================================
  // MAP MANY POSTS WITH USER STATE
  // ===================================================================
  async function mapPostsWithInteractionState(rows) {
    if (!rows || !rows.length) return [];

    const user = await getCurrentUser();
    const postIds = rows.map(row => row.id);
    const interaction = await loadInteractionState(postIds, user?.id || null);

    const mapped = rows
      .map(row => {
        const myRepost = interaction.repostMap.get(row.id) || null;
        const post = mapPost(row, {
          likedByMe: interaction.likedIds.has(row.id),
          bookmarkedByMe: interaction.bookmarkedIds.has(row.id),
          myRepost
        });
        if (quoteUIEnabled && post) Object.assign(post, {
          isQuote: row.is_quote === true, quotedPostId: row.quoted_post_id || null,
          quotedPost: row.is_quote ? { unavailable: true } : null
        });
        return post;
      })
      .filter(Boolean);
    return enrichQuotePosts(mapped);
  }

  // ===================================================================
  // LOAD ALL POSTS / FEED CANDIDATES
  // ===================================================================
  async function loadAllPosts(offset = 0, limit = CONFIG.DEFAULT_LIMIT, source = null) {
    offset = normalizeOffset(offset);
    limit = normalizeLimit(limit);

    let query = sb
      .from('posts')
      .select(POST_SELECT)
      .eq('is_hidden', false)
      .eq('publishing_state', 'published')
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (source) {
      query = query.eq('source', source);
    }

    const { data, error } = await query;

    // Errors propagate (Home content-first, L1): a failed load must
    // never look like a genuine empty feed, or a failed refresh would
    // overwrite retained posts with []. A successful empty result
    // still returns [] below. Callers: index.html reloadPosts (keeps
    // retained posts + error/retry), index-feed.js (catch keeps its
    // pool), video-player.js loadVideoPosts (catch + toast).
    if (error) {
      console.error('loadAllPosts error:', error);
      throw error;
    }

    return mapPostsWithInteractionState(data || []);
  }

  // ===================================================================
  // LOAD FEED CANDIDATES (explicit name for clarity in the architecture)
  // ===================================================================
  async function loadFeedCandidates(options = {}) {
    const { offset = 0, limit = CONFIG.DEFAULT_LIMIT, source = null } = options;
    return loadAllPosts(offset, limit, source);
  }

  // ===================================================================
  // LOAD POSTS BY USER
  // ===================================================================
  async function loadPostsByUserId(userId, offset = 0, limit = 200) {
    if (!userId) return [];

    offset = normalizeOffset(offset);
    limit = normalizeLimit(limit);

    const { data, error } = await sb
      .from('posts')
      .select(POST_SELECT)
      .eq('user_id', userId)
      .eq('is_hidden', false)
      .eq('publishing_state', 'published')
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      console.error('loadPostsByUserId error:', error);
      return [];
    }

    return mapPostsWithInteractionState(data || []);
  }

  // One authorized profile page and its exact RLS-filtered count in one query.
  // Errors must remain errors: an offline response is not a successful empty grid.
  async function loadProfilePage(userId, {offset = 0, limit = 24} = {}) {
    if (!userId) throw new Error('Missing profile owner');
    offset = normalizeOffset(offset); limit = normalizeLimit(limit);
    const {data, count, error} = await sb.from('posts').select(POST_SELECT, {count: 'exact'})
      .eq('user_id', userId).eq('is_deleted', false).eq('is_hidden', false)
      .eq('publishing_state', 'published').order('created_at', {ascending: false}).order('id', {ascending: false})
      .range(offset, offset + limit - 1);
    if (error) throw error;
    if (typeof count !== 'number') throw new Error('Profile post count unavailable');
    return {posts: await mapPostsWithInteractionState(data || []), total: count};
  }

  // ===================================================================
  // LOAD SINGLE POST
  // ===================================================================
  async function loadPostById(postId, options = {}) {
    if (!postId) return null;

    let query = sb.from('posts').select(POST_SELECT).eq('id', postId);
    // Profile caches must not revive an owner's deleted/hidden/draft rows.
    // Existing consumers retain the original query unless they explicitly opt in.
    if (options.requireLive) query = query.eq('is_deleted', false).eq('is_hidden', false).eq('publishing_state', 'published');
    const { data, error } = await query.single();
    // A failed connection is not evidence that a cached Profile card was deleted.
    if (options.requireLive && error && error.code !== 'PGRST116') throw error;

    if (error || !data) {
      console.warn('loadPostById: post not found', postId);
      return null;
    }

    const mapped = await mapPostsWithInteractionState([data]);
    return mapped[0] || null;
  }

  // ===================================================================
  // LOAD POST PREVIEW (lightweight, for share cards / link previews)
  // -------------------------------------------------------------
  // Unchanged from v4.1.4. Its inline thumbnailUrl chain still
  // OR's through data.media_url, but that is safe here because
  // loadPostPreview() is not used by the profile grid renderers —
  // only by share-card / link-preview surfaces, which handle videos
  // via their own thumbnail logic (and never render an <img> pointing
  // at an MP4). If you later wire loadPostPreview() into a grid,
  // apply the same image-only guard that mapPost() now uses.
  // ===================================================================
  async function loadPostPreview(postId) {
    if (!postId) return null;

    const { data, error } = await sb
      .from('posts')
      .select(`
        id, title, description, content, media, media_type, thumbnail_url,
        media_url, sound_id, source, text_template_id, created_at,
        profiles:user_id ( username, display_username, display_name, avatar_url, verified, verified_status )
      `)
      .eq('id', postId)
      .single();

    if (error || !data) return null;

    const media = normalizeMedia(data);

    return {
      id: data.id,
      title: data.title || '',
      description: data.description || '',
      content: data.content || '',
      media,
      mediaType: data.media_type || media[0]?.type || null,
      thumbnailUrl: data.thumbnail_url || media[0]?.thumbnailUrl || data.media_url || media[0]?.url || '',
      mediaUrl: data.media_url || media[0]?.url || '',
      sound_id: data.sound_id || null,
      source: data.source || CONFIG.DEFAULT_SOURCE,
      textTemplateId: data.text_template_id || null,
      timestamp: safeDate(data.created_at),
      username: data.profiles?.username || '',
      displayName: data.profiles?.display_name || 'Anonymous',
      avatarUrl: data.profiles?.avatar_url || '',
      verified: !!data.profiles?.verified,
      verifiedStatus: data.profiles?.verified_status || 'none'
    };
  }

  // ===================================================================
  // REPOST FEED ITEMS
  // ===================================================================
  async function loadRepostFeedItems(offset = 0, limit = CONFIG.DEFAULT_LIMIT) {
    offset = normalizeOffset(offset);
    limit = normalizeLimit(limit);

    const { data, error } = await sb
      .from('repost_feed_items')
      .select('*')
      .order('repost_created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      console.error('loadRepostFeedItems error:', error);
      throw error;
    }

    return data || [];
  }

  // ===================================================================
  // FEED CONTEXT MAP
  // ===================================================================
  const feedContextMap = new Map();

  function getFeedContext(postId) {
    return feedContextMap.get(postId) || null;
  }

  function clearFeedContext() {
    feedContextMap.clear();
  }

  function setFeedContext(postId, type, context) {
    const existing = feedContextMap.get(postId) || {};
    existing[type] = context;
    feedContextMap.set(postId, existing);
  }

  function getFeedSortTime(post) {
    const context = getFeedContext(post.id);
    if (context?.repost?.latestTime) {
      return context.repost.latestTime;
    }
    return post.timestamp;
  }

  // ===================================================================
  // LOAD FEED WITH REPOST CONTEXT
  // -------------------------------------------------------------
  // THIS IS THE FUNCTION index-feed.js CALLS DIRECTLY:
  //   API.loadFeedWithReposts(offset, limit, source)
  // returning [{ feedType, sortTime, context, post }, ...]
  // index-feed.js then does: items.map(item => item.post)
  // to build its rawPosts pool. Do not change this return shape.
  // ===================================================================
  // Recommendation Phase 1: server-side candidate ids with seen/hidden/
  // block/age-gate exclusion (get_home_candidates). Returns null when the
  // RPC is unavailable (guest, or migration not yet applied) so callers
  // fall back to the previous chronological pool. Algorithm v6 still
  // ranks the returned pool client-side — this only changes retrieval.
  async function loadHomeCandidatePosts(offset, limit, source) {
    try {
      const user = await getCurrentUser();
      if (!user) return null; // guests: global/fresh, no server history (D9)
      // Phase 2b serving RPC: server decides Phase 1 vs candidate by
      // flag + cohort; disabled/non-cohort is exact Phase 1. Until the
      // serving migration is applied, fall back to the Phase 1 RPC.
      const rpcArgs = {
        p_limit: Math.min(Math.max(limit, 100), 150),
        p_cursor: String(offset || 0),
        p_source: source || 'composer'
      };
      let { data, error } = await sb.rpc('get_home_candidates_serving', rpcArgs);
      if (error) {
        ({ data, error } = await sb.rpc('get_home_candidates', rpcArgs));
      }
      if (error || !Array.isArray(data)) return null;
      const ids = data.map(row => row.post_id).filter(Boolean);
      if (!ids.length) return [];
      const { data: rows, error: hydrateError } = await sb
        .from('posts')
        .select(POST_SELECT)
        .in('id', ids)
        .eq('is_hidden', false)
        .eq('publishing_state', 'published');
      if (hydrateError || !rows) return null;
      const mapped = await mapPostsWithInteractionState(rows);
      const byId = new Map(mapped.map(post => [post.id, post]));
      const tierById = new Map(data.map(row => [row.post_id, row.tier]));
      return ids.map(id => byId.get(id)).filter(Boolean)
        .map(post => { post.recTier = tierById.get(post.id) ?? 0; return post; });
    } catch (err) {
      console.warn('loadHomeCandidatePosts fallback:', err);
      return null;
    }
  }

  async function loadFeedWithReposts(offset = 0, limit = CONFIG.DEFAULT_LIMIT, source = null) {
    // Home/Explore (composer) uses recommendation candidates when
    // available; other sources (studio/gallery) keep the existing path
    // until their phase. Repost context is kept, restricted to
    // candidate posts so seen originals cannot re-enter via reposts.
    const candidatePosts = source === 'composer'
      ? await loadHomeCandidatePosts(offset, limit, source)
      : null;
    // The posts fetch itself propagates errors (see loadAllPosts).
    // Repost context is enrichment: if only that fetch fails, degrade
    // to posts without repost context instead of failing a feed that
    // loaded fine — but never turn a posts failure into [].
    const [posts, repostItemsRaw] = await Promise.all([
      candidatePosts !== null ? Promise.resolve(candidatePosts) : loadAllPosts(offset, limit, source),
      loadRepostFeedItems(offset, Math.max(limit, 100)).catch(err => {
        console.warn('Repost context unavailable, serving posts without it:', err);
        return [];
      })
    ]);
    const candidateIds = candidatePosts !== null ? new Set(posts.map(p => p.id)) : null;
    const repostItems = candidateIds
      ? repostItemsRaw.filter(item => candidateIds.has(item.post_id))
      : repostItemsRaw;

    const postsById = new Map(posts.map(post => [post.id, post]));

    const neededIds = [...new Set(repostItems.map(item => item.post_id).filter(Boolean))];
    const missingIds = neededIds.filter(id => !postsById.has(id));

    let extraPosts = [];
    if (missingIds.length) {
      let query = sb
        .from('posts')
        .select(POST_SELECT)
        .in('id', missingIds)
        .eq('is_hidden', false)
        .eq('publishing_state', 'published');

      if (source) {
        query = query.eq('source', source);
      }

      const { data, error } = await query;
      if (error) {
        // Same degradation as repost context above: the main pool
        // loaded, so serve it; only repost originals outside the
        // pool are missing this round.
        console.warn('Repost originals unavailable, serving main pool:', error);
      } else if (data) {
        extraPosts = await mapPostsWithInteractionState(data);
      }
    }

    const allPostsById = new Map([...posts, ...extraPosts].map(post => [post.id, post]));

    const repostGroups = new Map();
    repostItems.forEach(item => {
      const original = allPostsById.get(item.post_id);
      if (!original) return;
      if (source && original.source !== source) return;

      if (!repostGroups.has(item.post_id)) {
        repostGroups.set(item.post_id, []);
      }
      repostGroups.get(item.post_id).push({
        id: item.repost_id,
        user: {
          id: item.reposter_id,
          display_name: item.reposter_display_name || 'Anonymous',
          username: item.reposter_username || '',
          avatar_url: item.reposter_avatar_url || '',
          verified_status: item.reposter_verified_status || 'none'
        },
        comment: item.repost_comment || '',
        time: item.repost_created_at
      });
    });

    clearFeedContext();
    const seenPostIds = new Set();
    const feedItems = [];

    repostGroups.forEach((users, postId) => {
      const originalPost = allPostsById.get(postId);
      if (!originalPost) return;

      const sorted = [...users].sort((a, b) => new Date(b.time) - new Date(a.time));
      if (!sorted.length) return;

      setFeedContext(postId, 'repost', {
        items: sorted,
        latestTime: sorted[0].time,
        count: sorted.length
      });

      seenPostIds.add(postId);
      feedItems.push(originalPost);
    });

    posts.forEach(post => {
      if (!seenPostIds.has(post.id)) {
        feedItems.push(post);
      }
    });

    // Base chronological order only — index-algorithm.js re-ranks this
    // entirely once index-feed.js hands it over. This sort is just a
    // sane default before ranking happens.
    feedItems.sort((a, b) => new Date(getFeedSortTime(b)) - new Date(getFeedSortTime(a)));

    return feedItems.map(post => ({
      feedType: feedContextMap.has(post.id) ? 'repost' : 'post',
      sortTime: getFeedSortTime(post),
      context: getFeedContext(post.id),
      post
    }));
  }

  // ===================================================================
  // COMMENTS — LOAD
  // -------------------------------------------------------------
  // Returns BOTH top-level comments and replies flat in one array,
  // differentiated by parentId (null = top-level, set = reply).
  // Includes replyCount, pinned, edited, updatedAt, and imageUrl
  // (v4.2.0) on every row.
  // ===================================================================
  async function loadComments(postId) {
    if (!postId) return [];

    const { data, error } = await sb
      .from('comments')
      .select(COMMENT_SELECT)
      .eq('post_id', postId)
      .order('created_at', { ascending: true });

    if (error) {
      console.error('loadComments error:', error);
      return [];
    }

    const user = await getCurrentUser();
    let likedIds = new Set();

    if (user && data && data.length) {
      const commentIds = data.map(row => row.id);
      const { data: likes, error: likeError } = await sb
        .from('comment_likes')
        .select('comment_id')
        .eq('user_id', user.id)
        .in('comment_id', commentIds);

      if (likeError) {
        console.warn('loadComments likes:', likeError);
      } else {
        likedIds = new Set((likes || []).map(row => row.comment_id));
      }
    }

    return (data || []).map(row => mapComment(row, likedIds.has(row.id)));
  }

  // ===================================================================
  // COMMENTS — ADD (handles top-level comments, replies, and optional image)
  // -------------------------------------------------------------
  // parentId null      → top-level comment on the post
  // parentId <comment> → reply to that comment
  //
  // v4.2.0: a fifth argument `imageUrl` may carry a Cloudinary
  // secure_url for an attached image. Text is now optional — a
  // comment is valid as long as EITHER text or imageUrl is present.
  //
  // ⚠️ Requires the `comments.image_url` column to exist. If the
  // column is missing, PostgREST will reject the insert (text-only
  // comments included, because the payload still names the column).
  // Apply the migration before deploying.
  //
  // increment_comment_count bumps post.comment_count AND, when this
  // is a reply, the parent comment's reply_count in one atomic RPC call.
  // ===================================================================
  async function addComment(postId, parentId, message, mentions = [], imageUrl = '') {
    const user = await requireUser();
    const text = String(message || '').trim();
    const mediaUrl = String(imageUrl || '').trim();

    if (!text && !mediaUrl) {
      throw new Error('Comment cannot be empty.');
    }

    const { data: post, error: postError } = await sb
      .from('posts')
      .select('comments_hidden, user_id')
      .eq('id', postId)
      .single();

    if (!postError && post && post.comments_hidden && post.user_id !== user.id) {
      throw new Error('Comments are turned off for this post.');
    }

    const { data, error } = await sb
      .from('comments')
      .insert({
        post_id: postId,
        user_id: user.id,
        parent_id: parentId || null,
        message: text,
        image_url: mediaUrl || null,
        mentions: safeArray(mentions),
        like_count: 0,
        reply_count: 0
      })
      .select(COMMENT_SELECT)
      .single();

    if (error) throw error;

    const { error: countError } = await sb.rpc('increment_comment_count', {
      p_post_id: postId,
      p_parent_id: parentId || null
    });

    if (countError) {
      console.warn('Could not increment comment count:', countError);
    }

    reportEngaged(postId, 'comment');
    return mapComment(data, false);
  }

  // ===================================================================
  // COMMENTS — EDIT
  // -------------------------------------------------------------
  // Ownership is enforced inside the edit_comment() SQL function —
  // only the comment's author may edit it. Returns only the changed
  // fields (id, message, updatedAt, edited); merge into your existing
  // rendered comment object rather than expecting a full mapComment
  // shape, since the RPC doesn't re-fetch the joined profile data.
  //
  // Note: image edits are not handled here — an edited comment keeps
  // whatever image_url it was created with. If you later want image
  // swap-on-edit, extend the edit_comment RPC and this wrapper.
  // ===================================================================
  async function editComment(commentId, message) {
    const user = await requireUser();
    const text = String(message || '').trim();

    if (!text) {
      throw new Error('Comment cannot be empty.');
    }

    const { data, error } = await sb.rpc('edit_comment', {
      p_comment_id: commentId,
      p_user_id: user.id,
      p_message: text
    });

    if (error) throw error;

    const row = Array.isArray(data) ? data[0] : data;

    return {
      id: row.id,
      message: row.message,
      updatedAt: row.updated_at,
      edited: !!row.edited
    };
  }

  // ===================================================================
  // COMMENTS — DELETE (works for a top-level comment OR a reply)
  // -------------------------------------------------------------
  // A reply is just a comment row with parent_id set, so the same
  // function handles both. Ownership is enforced inside delete_comment()
  // — the comment's author OR the post's owner may delete it.
  // ===================================================================
  async function deleteComment(commentId) {
    const user = await requireUser();

    if (!commentId) {
      throw new Error('No comment specified.');
    }

    const { error } = await sb.rpc('delete_comment', {
      p_comment_id: commentId,
      p_user_id: user.id
    });

    if (error) throw error;

    return true;
  }

  // ===================================================================
  // COMMENTS — LIKE
  // ===================================================================
  async function toggleCommentLike(commentId) {
    const user = await requireUser();

    const { data, error } = await sb.rpc('toggle_comment_like', {
      p_comment_id: commentId,
      p_user_id: user.id
    });

    if (error) throw error;

    const row = Array.isArray(data) ? data[0] : data;
    return { liked: !!row?.liked, count: safeNumber(row?.count) };
  }

  // ===================================================================
  // COMMENTS — PIN / UNPIN (post owner only, one pinned per post)
  // -------------------------------------------------------------
  // Ownership (of the POST, not the comment) is enforced inside
  // toggle_pin_comment(). Pinning a new comment automatically unpins
  // any previously pinned comment on that same post.
  // ===================================================================
  async function togglePinComment(commentId) {
    const user = await requireUser();

    const { data, error } = await sb.rpc('toggle_pin_comment', {
      p_comment_id: commentId,
      p_user_id: user.id
    });

    if (error) throw error;

    const row = Array.isArray(data) ? data[0] : data;
    return { pinned: !!row?.pinned };
  }

  // ===================================================================
  // COMMENTS — REPORT (works for a top-level comment OR a reply)
  // -------------------------------------------------------------
  // Reuses the same `reports` table as reportPost(), with
  // target_type: 'comment'. No separate table needed — a reply is
  // stored identically to a comment.
  // ===================================================================
  async function reportComment(commentId, reason) {
    const user = await requireUser();

    if (!commentId) {
      throw new Error('No comment specified.');
    }

    const { data, error } = await sb
      .from('reports')
      .insert({
        reporter_id: user.id,
        target_type: 'comment',
        target_id: commentId,
        reason: reason || 'Inappropriate content',
        status: 'pending',
        created_at: new Date().toISOString()
      })
      .select()
      .single();

    if (error) throw error;

    return data;
  }

  // ===================================================================
  // LIKE POST
  // ===================================================================
  async function toggleLike(postId) {
    const user = await requireUser();
    const { data, error } = await sb.rpc('toggle_post_like', {
      p_post_id: postId
    });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    window.GalleryAPI?.changed({kind:'post',id:postId,action:'like'});
    if (row?.liked) reportEngaged(postId, 'like');
    return { liked: !!row?.liked, count: safeNumber(row?.new_count) };
  }

  // ===================================================================
  // REPOST
  // ===================================================================
  async function toggleRepostAPI(postId, comment = '') {
    const user = await requireUser();

    const { data, error } = await sb.rpc('toggle_repost', {
      p_post_id: postId,
      p_user_id: user.id,
      p_comment: comment || ''
    });

    if (error) throw error;

    const row = Array.isArray(data) ? data[0] : data;
    clearFeedContext();
    window.GalleryAPI?.changed({kind:'post',id:postId,action:'repost'});
    if (row?.reposted) reportEngaged(postId, 'repost');

    return {
      reposted: !!row?.reposted,
      count: safeNumber(row?.count),
      comment: row?.out_comment || '',
      time: row?.out_time || null
    };
  }

  // ===================================================================
  // UPDATE REPOST COMMENT
  // ===================================================================
  async function updateRepostComment(postId, comment) {
    const user = await requireUser();

    const { data, error } = await sb
      .from('reposts')
      .update({ comment: comment || '' })
      .eq('user_id', user.id)
      .eq('post_id', postId)
      .select('comment, created_at')
      .single();

    if (error) throw error;

    const { data: post } = await sb
      .from('posts')
      .select('repost_count')
      .eq('id', postId)
      .single();

    clearFeedContext();
    window.GalleryAPI?.changed({kind:'post',id:postId,action:'repost'});

    return {
      reposted: true,
      count: safeNumber(post?.repost_count),
      comment: data.comment || '',
      time: data.created_at
    };
  }

  // ===================================================================
  // BOOKMARK
  // ===================================================================
  async function toggleBookmark(postId) {
    const user = await requireUser();

    const { data, error } = await sb.rpc('toggle_bookmark', {
      p_post_id: postId,
      p_user_id: user.id
    });

    if (error) throw error;

    const row = Array.isArray(data) ? data[0] : data;
    window.GalleryAPI?.changed({kind:'post',id:postId,action:'bookmark'});
    if (row?.bookmarked) reportEngaged(postId, 'bookmark');
    return { bookmarked: !!row?.bookmarked, count: safeNumber(row?.count) };
  }

  // ===================================================================
  // SHARE
  // ===================================================================
  async function recordShare(postId) {
    const user = await requireUser();

    const { data, error } = await sb.rpc('record_share', {
      p_post_id: postId,
      p_user_id: user.id
    });

    if (error) throw error;

    const row = Array.isArray(data) ? data[0] : data;
    if (!row?.already_shared) reportEngaged(postId, 'share');
    return { alreadyShared: !!row?.already_shared, count: safeNumber(row?.count) };
  }

  // ===================================================================
  // VIEW — index-render.js calls this from its visibility observer
  // -------------------------------------------------------------
  // Server-authoritative dedup: logged-in users are identified by
  // auth.uid() inside the RPC (p_user_id is sent but the database
  // ignores it as an identity claim — see add_view SQL), guests by a
  // stable anonymous browser ID (getGuestViewId). The RPC decides
  // whether this counts as a new view within its rolling 24-hour
  // window — the client never makes that decision itself.
  // `counted` tells the caller whether the view actually incremented
  // (true) or was deduped as a repeat view within the window (false);
  // `views` is always the server's current authoritative count either
  // way, so the UI can safely display it without guessing "+1". ──────
  // ===================================================================
  async function incrementView(postId) {
    try {
      if (!postId) {
        return { success: false, counted: false, views: null };
      }

      const user = await getCurrentUser();
      const guestId = user ? null : getGuestViewId();

      const { data, error } = await sb.rpc('add_view', {
        p_post_id: postId,
        p_user_id: user?.id || null,
        p_session_id: guestId
      });

      if (error) {
        console.error('incrementView error:', error);
        return { success: false, counted: false, views: null };
      }

      const row = Array.isArray(data) ? data[0] : data;
      const views = (row && typeof row.views === 'number') ? row.views
                  : (typeof row === 'number' ? row : null);

      return {
        success: true,
        counted: !!row?.counted,
        views
      };
    } catch (error) {
      console.error('incrementView exception:', error);
      return { success: false, counted: false, views: null };
    }
  }

  // ===================================================================
  // HIDE / UNHIDE POST
  // ===================================================================
  async function toggleHidePost(postId, hidden) {
    const user = await requireUser();

    const { data, error } = await sb
      .from('posts')
      .update({ is_hidden: !!hidden })
      .eq('id', postId)
      .eq('user_id', user.id)
      .select('is_hidden')
      .single();

    if (error) throw error;

    return { is_hidden: !!data.is_hidden };
  }

  // ===================================================================
  // COMMENTS ON / OFF (for a post)
  // ===================================================================
  async function toggleCommentsHidden(postId, hidden) {
    const user = await requireUser();

    const { data, error } = await sb
      .from('posts')
      .update({ comments_hidden: !!hidden })
      .eq('id', postId)
      .eq('user_id', user.id)
      .select('comments_hidden')
      .single();

    if (error) throw error;

    return { commentsHidden: !!data.comments_hidden };
  }

  // ===================================================================
  // HASHTAGS — find-or-create + link to a post
  // -------------------------------------------------------------
  // hashtags.tag has a unique index, so upsert with onConflict:'tag'
  // and ignoreDuplicates is safe under concurrent posts using the same
  // new hashtag — Postgres resolves the race, we just re-select ids.
  //
  // post_hashtags.(post_id, hashtag_id) is unique, so linking is also
  // safe to retry — a duplicate insert attempt is a no-op via
  // ignoreDuplicates rather than an error.
  // ===================================================================
  async function findOrCreateHashtagIds(tagNames) {
    const clean = [...new Set(
      (tagNames || [])
        .map(t => String(t || '').trim())
        .filter(Boolean)
    )];
    if (!clean.length) return [];

    // Upsert any hashtags that don't exist yet. onConflict on the
    // unique `tag` column; ignoreDuplicates so an existing row is left
    // untouched rather than erroring or overwriting created_at.
    const { error: upsertError } = await sb
      .from('hashtags')
      .upsert(
        clean.map(tag => ({ tag })),
        { onConflict: 'tag', ignoreDuplicates: true }
      );

    if (upsertError) {
      console.warn('findOrCreateHashtagIds upsert warning:', upsertError);
      // Not fatal — the rows may already exist. Continue to the select.
    }

    const { data, error } = await sb
      .from('hashtags')
      .select('id, tag')
      .in('tag', clean);

    if (error) {
      console.warn('findOrCreateHashtagIds select error:', error);
      return [];
    }

    return (data || []).map(row => row.id);
  }

  async function linkPostHashtags(postId, hashtagIds) {
    if (!postId || !hashtagIds || !hashtagIds.length) return;

    const rows = hashtagIds.map(hashtag_id => ({ post_id: postId, hashtag_id }));

    const { error } = await sb
      .from('post_hashtags')
      .upsert(rows, { onConflict: 'post_id,hashtag_id', ignoreDuplicates: true });

    if (error) {
      console.warn('linkPostHashtags error:', error);
      // Non-fatal — the post itself already succeeded. tags[] still
      // has the hashtags for display even if this linking step failed.
    }
  }

  // ===================================================================
  // CREATE POST
  // -------------------------------------------------------------
  // Does not run keyword topic-tagging at write time — that happens
  // client-side on read via index-algorithm.js's getPostTopics(),
  // cached on the post object. No server-side processing needed for
  // the algorithm to work.
  //
  // Hashtags: fields.hashtags (or fields.tags as a fallback) get
  // written to BOTH posts.tags (kept for backward compatibility with
  // existing display/search code) AND the hashtags/post_hashtags
  // relational tables (the new source of truth for autocomplete,
  // trending, and hashtag detail pages). If the relational linking
  // step fails for any reason, the post itself still succeeds —
  // tags[] is the fallback.
  //
  // Thumbnail (v4.1.3, unchanged in v4.2.0):
  //   The posts.thumbnail_url column is populated explicitly on
  //   create, using the first media item's stored thumbnail when the
  //   caller doesn't pass one at the top level. This is what lets the
  //   profile grid render a static <img> poster for video posts
  //   instead of seeking the <video> element to extract a frame.
  //
  //   Fallback order for the column value:
  //     fields.thumbnailUrl          (explicit, e.g. create.html)
  //       → media[0].thumbnailUrl    (camelCase, canonical)
  //       → media[0].thumbnail_url   (snake_case, legacy uploader)
  //       → null                     (profile grid falls back to
  //                                    the legacy <video> branch)
  //
  //   Note: createPost() never writes the MP4 URL into thumbnail_url.
  //   That guard lives in the fallback chain above — an MP4 URL in
  //   media[0].url is not copied into the thumbnail column.
  // ===================================================================
  async function createPost(fields = {}) {
    const user = await requireUser();

    const media = safeArray(fields.media);
    const firstMedia = media[0] || null;
    const hashtagNames = safeArray(fields.hashtags && fields.hashtags.length ? fields.hashtags : fields.tags);

    const payload = {
      user_id: user.id,
      title: fields.title || '',
      description: fields.description || '',
      content: fields.content || '',
      category: fields.category || CONFIG.DEFAULT_CATEGORY,
      tags: safeArray(fields.tags),
      // Keep the complete media objects, including thumbnailUrl.
      media,
      // Keep the main media URL/type for compatibility.
      media_url: fields.mediaUrl || firstMedia?.url || null,
      media_type: fields.mediaType || firstMedia?.type || null,
      // Explicitly persist the thumbnail in the dedicated column so
      // grid renderers don't have to dig into the media JSON to find it.
      thumbnail_url:
        fields.thumbnailUrl ||
        firstMedia?.thumbnailUrl ||
        firstMedia?.thumbnail_url ||
        null,
      mentions: safeArray(fields.mentions),
      comments_hidden: !!fields.commentsHidden,
      sound_id: fields.sound_id || null,
      source: fields.source || CONFIG.DEFAULT_SOURCE,
      text_template_id: fields.textTemplateId || null,
      image_embedding: fields.imageEmbedding || null
    };

    // Fail closed: legacy public uploads cannot be published as restricted posts.
    if (fields.visibility != null && fields.visibility !== 'public') {
      throw new Error('Restricted audiences are unavailable until protected media delivery is enabled.');
    }


    let data, error;
    if (fields.quotedPostId != null) {
      if (!await canPublishQuote()) throw new Error('Quote publishing is not available yet');
      if (!UUID_PATTERN.test(fields.quotedPostId) || !UUID_PATTERN.test(fields.quotePostId || '')) {
        throw new Error('Invalid quote request');
      }
      // The normal post INSERT payload and select are unchanged. Quotes use the
      // reviewed RPC, which revalidates the original and preserves existing RLS.
      const { user_id, ...quoteFields } = payload;
      for (let attempt = 0; attempt < 3; attempt++) {
        ({ data, error } = await sb.rpc('create_quote_post', {
          p_post_id: fields.quotePostId, p_quoted_post_id: fields.quotedPostId, p_fields: quoteFields
        }));
        if (!error || !['40001', '40P01'].includes(error.code) || attempt === 2) break;
        await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
      }
      if (Array.isArray(data)) data = data[0];
    } else {
      ({ data, error } = await sb.from('posts').insert(payload).select(POST_SELECT).single());
    }

    if (error) throw error;

    if (hashtagNames.length) {
      try {
        const hashtagIds = await findOrCreateHashtagIds(hashtagNames);
        await linkPostHashtags(data.id, hashtagIds);
      } catch (hashtagErr) {
        console.warn('Hashtag linking failed (post still created):', hashtagErr);
      }
    }

    if (fields.quotedPostId != null) return (await loadPostById(data.id)) || mapPost(data);
    return mapPost(data, { likedByMe: false, bookmarkedByMe: false, myRepost: null });
  }

  // ===================================================================
  // NEW: find visually similar posts to a given post
  // ===================================================================
  async function findSimilarPosts(postId, limit = 10) {
    const { data, error } = await sb.rpc('find_similar_posts', {
      p_post_id: postId,
      p_limit: limit
    });

    if (error) {
      console.error('findSimilarPosts error:', error);
      return [];
    }

    if (!data || !data.length) return [];

    const ids = data.map(row => row.id);
    const { data: posts, error: postsError } = await sb
      .from('posts')
      .select(POST_SELECT)
      .in('id', ids)
      .eq('is_hidden', false)
      .eq('publishing_state', 'published');

    if (postsError) {
      console.error('findSimilarPosts postgres error:', postsError);
      return [];
    }

    const mapped = await mapPostsWithInteractionState(posts || []);
    const similarityById = new Map(data.map(row => [row.id, row.similarity]));

    // Preserve the similarity-ranked order from the RPC, not Supabase's
    // arbitrary .in() ordering.
    return mapped
      .map(post => ({ ...post, similarityScore: similarityById.get(post.id) || 0 }))
      .sort((a, b) => b.similarityScore - a.similarityScore);
  }

  // Edit the existing post through one owner-checked atomic RPC. The RPC updates
  // composer fields and relational hashtag/mention indexes without replacing the
  // post row, so reactions, comments, reposts, bookmarks, quote identity and
  // creation time remain attached to the same post.
  async function editPost(postId, fields = {}) {
    const user = await requireUser();
    if (!postId) throw new Error('Post not found');

    // Keep the old text-only call shape working for any legacy caller.
    if (typeof fields === 'string') {
      const text = fields.trim();
      if (!text) throw new Error('Post text cannot be empty');
      const { data, error } = await sb.rpc('edit_post', {
        p_post_id: postId, p_content: text, p_visibility: 'public'
      });
      if (error) throw error;
      clearFeedContext();
      return data;
    }

    const title = String(fields.title ?? '').trim();
    const content = String(fields.content ?? '').trim();
    const media = safeArray(fields.media);
    const tags = safeArray(fields.tags).map(tag => String(tag || '').trim()).filter(Boolean);
    const mentions = safeArray(fields.mentions);
    if (title.length > 300 || content.length > 10000) throw new Error('Post content exceeds the allowed length');
    if (!title && !content && !media.length) throw new Error('Please add a title, content or media');
    if (media.length > 20) throw new Error('Too many media items');
    if (media.some(item => !item || item.protected || item.protectedFile || item.assetId || item.asset_id ||
      !item.url || !['image', 'video'].includes(item.type) || item.uploading)) {
      throw new Error('Remove unsupported or unfinished media before saving');
    }

    const { data, error } = await sb.rpc('edit_post_with_composer', {
      p_post_id: postId,
      p_fields: {
        title,
        content,
        tags,
        media: media.map(item => ({
          url: item.url,
          type: item.type,
          public_id: item.public_id || '',
          thumbnailUrl: item.thumbnailUrl || item.thumbnail_url || ''
        })),
        mentions,
        commentsHidden: !!fields.commentsHidden
      }
    });
    if (error) throw error;
    clearFeedContext();
    return mapPost(data);
  }

  // ===================================================================
  // DELETE POST
  // ===================================================================
  async function deletePost(postId) {
    await requireUser();

    const { error } = await sb.rpc('delete_post', { p_post_id: postId });

    if (error) throw error;

    clearFeedContext();
    return true;
  }

  // ===================================================================
  // REPORT POST
  // ===================================================================
  async function reportPost(postId, reason) {
    const user = await requireUser();

    const { data, error } = await sb
      .from('reports')
      .insert({
        reporter_id: user.id,
        target_type: 'post',
        target_id: postId,
        reason: reason || 'Inappropriate content',
        status: 'pending',
        created_at: new Date().toISOString()
      })
      .select()
      .single();

    if (error) throw error;

    return data;
  }

  // ===================================================================
  // REALTIME — full table set
  // ===================================================================
  let allChannel = null;
  let allCallbacks = [];

  function subscribeToAll(callback) {
    if (typeof callback === 'function') {
      allCallbacks.push(callback);
    }
    if (allChannel || window.FreeUpperScreen && !window.FreeUpperScreen.isActive()) return;

    allChannel = sb.channel('freeupper-live');

    CONFIG.REALTIME_TABLES.forEach(table => {
      allChannel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table },
        payload => {
          const event = {
            table,
            event: payload.eventType,
            payload: payload.new || payload.old || null,
            old: payload.old || null,
            new: payload.new || null
          };
          allCallbacks.forEach(fn => {
            try {
              fn(event);
            } catch (error) {
              console.warn('Realtime callback error:', error);
            }
          });
        }
      );
    });

    allChannel.subscribe(status => {
      if (status === 'SUBSCRIBED') {
        console.log('✅ FreeUpper realtime active.');
      }
    });
  }

  // ===================================================================
  // LEGACY REPOST-ONLY SUBSCRIPTION
  // ===================================================================
  let repostChannel = null;
  let repostCallbacks = [];

  function subscribe(callback) {
    if (typeof callback === 'function') {
      repostCallbacks.push(callback);
    }
    if (repostChannel || window.FreeUpperScreen && !window.FreeUpperScreen.isActive()) return;

    repostChannel = sb
      .channel('posts_reposts_changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'reposts' }, payload => {
        clearFeedContext();
        repostCallbacks.forEach(fn => {
          try {
            fn({
              eventType: payload.eventType,
              new: payload.new || null,
              old: payload.old || null
            });
          } catch (error) {
            console.warn('Repost callback error:', error);
          }
        });
      })
      .subscribe();
  }

  // ===================================================================
  // UNSUBSCRIBE
  // ===================================================================
  function unsubscribe() {
    if (repostChannel) {
      sb.removeChannel(repostChannel);
      repostChannel = null;
      repostCallbacks = [];
    }
    if (allChannel) {
      sb.removeChannel(allChannel);
      allChannel = null;
      allCallbacks = [];
    }
  }

  // ===================================================================
  // FOLLOW (standalone Post System engagement, Phase 4b)
  // Same follows-table semantics as Home's toggleFollowUser, owned by
  // the data service so consumer pages never query Supabase directly.
  // ===================================================================
  async function toggleFollow(authorId) {
    const user = await requireUser();
    if (!authorId || authorId === user.id) return { following: false };
    const { data: existing, error: readError } = await sb
      .from('follows').select('following_id')
      .eq('follower_id', user.id).eq('following_id', authorId);
    if (readError) throw readError;
    const currently = !!(existing && existing.length);
    if (currently) {
      const { error } = await sb.from('follows').delete()
        .eq('follower_id', user.id).eq('following_id', authorId);
      if (error) throw error;
    } else {
      const { error } = await sb.from('follows')
        .insert({ follower_id: user.id, following_id: authorId });
      if (error) throw error;
    }
    return { following: !currently };
  }

  // ===================================================================
  // PUBLIC API
  // ===================================================================
  window.PostsAPI = {
    async loadPostIds(ids) {
      if(!ids?.length)return [];
      const {data,error}=await sb.from('posts').select(POST_SELECT).in('id',ids.slice(0,200)).eq('is_deleted',false).eq('is_hidden',false).eq('publishing_state','published');
      if(error)throw error;
      const rows=await mapPostsWithInteractionState(data||[]);const byId=new Map(rows.map(p=>[p.id,p]));return ids.map(id=>byId.get(id)).filter(Boolean);
    },
    // Feed data
    loadAllPosts,
    loadFeedCandidates,
    loadFeedWithReposts,
    loadRepostFeedItems,

    // Feed context
    getFeedContext,
    clearFeedContext,

    // Posts
    loadPostsByUserId,
    loadProfilePage,
    loadPostById,
    loadPostPreview,
    createPost,
    getQuoteCapabilities,
    canPublishQuote,
    loadQuotablePost,
    deletePost,
    editPost,

    // Hashtags (relational, post_hashtags-backed)
    findOrCreateHashtagIds,
    linkPostHashtags,

    // Comments (+ replies — same functions handle both)
    loadComments,
    addComment,
    editComment,
    deleteComment,
    toggleCommentLike,
    togglePinComment,
    reportComment,

    // Interactions
    toggleLike,
    toggleRepostAPI,
    updateRepostComment,
    toggleBookmark,
    toggleFollow,
    recordShare,
    incrementView,

    // Moderation
    toggleHidePost,
    toggleCommentsHidden,
    reportPost,

    // Realtime
    subscribe,
    subscribeToAll,
    unsubscribe,

    // NEW: visual similarity
    findSimilarPosts
  };

  window.FreeUpperScreen?.register({
    suspend() {
      if(repostChannel){sb.removeChannel(repostChannel);repostChannel=null;}
      if(allChannel){sb.removeChannel(allChannel);allChannel=null;}
    },
    resume() { if(allCallbacks.length)subscribeToAll();if(repostCallbacks.length)subscribe(); },
    dispose:unsubscribe
  });

  console.log('✅ FreeUpper PostsAPI v4.2.0 loaded — comment image_url support enabled.');
})();
