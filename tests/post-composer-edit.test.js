import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const create = await readFile(new URL('../create.html', import.meta.url), 'utf8');
const posts = await readFile(new URL('../posts.js', import.meta.url), 'utf8');
const home = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const migration = await readFile(new URL('../supabase/migrations/20261214180000_edit_post_with_composer.sql', import.meta.url), 'utf8');

test('homepage Edit Post opens the shared create composer with the post id', () => {
  assert.match(home, /navWindow\.location\.href\s*=\s*'\/create\?edit='\s*\+\s*encodeURIComponent\(postId\)/);
  assert.match(home, /post\.user_id !== cu\.id/);
  assert.match(home, /post\.visibility !== 'public'/);
});

test('edit composer loads the original post and restores text and media', () => {
  assert.ok(create.includes("params.get('edit')"));
  assert.ok(create.includes("PostsAPI?.loadPostById(postId, { requireLive: true })"));
  assert.ok(create.includes("post.user_id !== user.id"));
  assert.ok(create.includes("document.getElementById('postTitle').value = post.title || ''"));
  assert.ok(create.includes("document.getElementById('postContent').value = post.content || ''"));
  assert.ok(create.includes("state.postMedia = (post.media || []).map"));
  assert.ok(create.includes("postHideCommentsControl').checked = !!post.commentsHidden"));
  assert.ok(create.includes("'Save Changes'"));
});

test('invalid edit URLs cannot fall through to creating a new post', () => {
  assert.ok(create.includes("invalidEditButton.disabled = true"));
  assert.ok(create.includes("btn.querySelector('.btn-text').textContent = window.fuT('Edit unavailable')"));
});

test('composer edit saves the existing post and does not publish a duplicate', () => {
  assert.ok(create.includes('PostsAPI.editPost(state.editPostId, editFields)'));
  assert.ok(create.includes('PostsAPI.createPost({'));
  const start = create.indexOf('if (state.editPostId) {');
  const end = create.indexOf('const publishedQuote', start);
  const editBranch = create.slice(start, end);
  assert.ok(editBranch.includes('location.href'));
  assert.ok(!editBranch.includes('createPost'));
  assert.ok(!editBranch.includes('notifyMentionedUsers'));
});

test('PostsAPI retains legacy text editing and adds structured composer editing', () => {
  assert.ok(posts.includes('async function editPost(postId, fields = {})'));
  assert.ok(posts.includes("if (typeof fields === 'string')"));
  assert.ok(posts.includes("sb.rpc('edit_post_with_composer'"));
  assert.ok(posts.includes('commentsHidden: !!fields.commentsHidden'));
  assert.ok(posts.includes('thumbnailUrl: item.thumbnailUrl || item.thumbnail_url ||'));
});

test('database edit is authenticated, owner-scoped, and limited to live public posts', () => {
  assert.ok(migration.includes("auth.uid()"));
  assert.ok(migration.includes("p.user_id = v_user_id"));
  assert.ok(migration.includes("p.visibility = 'public'"));
  assert.ok(migration.includes("p.publishing_state = 'published'"));
  assert.ok(migration.includes("p.is_deleted IS FALSE"));
  assert.ok(migration.includes("p.is_hidden IS FALSE"));
  assert.ok(migration.includes('protected_post_origins'));
  assert.ok(migration.includes('verification_posts'));
});

test('database edit preserves post identity, quote relationship, and interaction counters', () => {
  assert.ok(migration.includes('UPDATE public.posts AS p'));
  assert.ok(migration.includes('RETURNING p.* INTO v_post'));
  assert.ok(!/SET[\s\S]*?created_at\s*=/.test(migration));
  assert.ok(!/SET[\s\S]*?like_count\s*=/.test(migration));
  assert.ok(!/SET[\s\S]*?comment_count\s*=/.test(migration));
  assert.ok(!/SET[\s\S]*?repost_count\s*=/.test(migration));
  assert.ok(!/SET[\s\S]*?quoted_post_id\s*=/.test(migration));
});

test('database edit synchronizes hashtag and mention indexes atomically', () => {
  assert.ok(migration.includes('DELETE FROM public.post_hashtags WHERE post_id = p_post_id'));
  assert.ok(migration.includes('INSERT INTO public.post_hashtags(post_id, hashtag_id)'));
  assert.ok(migration.includes('PERFORM public.parse_mentions(p_post_id, v_mention_text)'));
  assert.ok(migration.includes('edited_at = pg_catalog.now()'));
  assert.ok(migration.includes('version = p.version + 1'));
});

test('database edit rejects protected and unsafe media and validates limits', () => {
  assert.ok(migration.includes("coalesce(media_item.value->>'url', '') !~ '^https?://'"));
  assert.ok(migration.includes("coalesce(media_item.value->>'protected', 'false') = 'true'"));
  assert.ok(migration.includes("coalesce(media_item.value->>'asset_id', '') <> ''"));
  assert.ok(migration.includes('jsonb_array_length(v_media) > 20'));
  assert.ok(migration.includes('length(v_title) > 100'));
  assert.ok(migration.includes('length(v_content) > 10000'));
});

test('edit mode restores existing mention metadata without creating new notifications', () => {
  assert.ok(create.includes('restoreFieldMentions'));
  assert.ok(create.includes('const storedMentions = Array.isArray(post.mentions) ? post.mentions : []'));
  assert.ok(create.includes('element._mentions.push({'));
});
