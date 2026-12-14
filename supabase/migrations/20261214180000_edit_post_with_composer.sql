-- Full-composer post editing. This migration is committed for review only;
-- it is not applied to production by this change.
BEGIN;

CREATE OR REPLACE FUNCTION public.edit_post_with_composer(
  p_post_id uuid,
  p_fields jsonb
)
RETURNS public.posts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_post public.posts;
  v_tags text[];
  v_media jsonb;
  v_first_media jsonb;
  v_media_url text;
  v_media_type text;
  v_thumbnail_url text;
  v_title text;
  v_content text;
  v_mention_text text;
BEGIN
  IF v_user_id IS NULL OR coalesce((auth.jwt()->>'is_anonymous')::boolean, false) THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_fields) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid post edit payload' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_fields->'media') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_fields->'tags') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_fields->'mentions') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid post edit fields' USING ERRCODE = '22023';
  END IF;

  v_title := coalesce(p_fields->>'title', '');
  v_content := coalesce(p_fields->>'content', '');
  v_media := p_fields->'media';
  v_tags := ARRAY(SELECT jsonb_array_elements_text(p_fields->'tags'));
  v_first_media := v_media->0;
  v_media_url := nullif(v_first_media->>'url', '');
  v_media_type := nullif(v_first_media->>'type', '');
  v_thumbnail_url := nullif(coalesce(v_first_media->>'thumbnailUrl', v_first_media->>'thumbnail_url'), '');

  IF length(v_title) > 100 OR length(v_content) > 10000 THEN
    RAISE EXCEPTION 'Post content exceeds the allowed length' USING ERRCODE = '22023';
  END IF;
  IF length(v_title) = 0 AND length(v_content) = 0 AND jsonb_array_length(v_media) = 0 THEN
    RAISE EXCEPTION 'Please add a title, content or media' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(v_media) > 20 THEN
    RAISE EXCEPTION 'Too many media items' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_media) AS media_item(value)
    WHERE jsonb_typeof(media_item.value) <> 'object'
       OR coalesce(media_item.value->>'url', '') !~ '^https?://'
       OR length(media_item.value->>'url') > 2048
       OR (coalesce(media_item.value->>'thumbnailUrl', '') <> '' AND
           (media_item.value->>'thumbnailUrl' !~ '^https?://' OR length(media_item.value->>'thumbnailUrl') > 2048))
       OR coalesce(media_item.value->>'type', '') NOT IN ('image', 'video')
       OR coalesce(media_item.value->>'protected', 'false') = 'true'
       OR coalesce(media_item.value->>'assetId', '') <> ''
       OR coalesce(media_item.value->>'asset_id', '') <> ''
  ) THEN
    RAISE EXCEPTION 'Unsupported or protected media cannot be edited here' USING ERRCODE = '22023';
  END IF;

  -- SECURITY DEFINER is needed to synchronize relational hashtag/mention rows
  -- atomically. The UPDATE predicate below is the authorization boundary; the
  -- function never accepts a caller-supplied owner or changes post identity.
  UPDATE public.posts AS p
  SET title = v_title,
      content = v_content,
      tags = v_tags,
      media = v_media,
      media_url = v_media_url,
      media_type = v_media_type,
      thumbnail_url = v_thumbnail_url,
      image_embedding = CASE WHEN p.media IS DISTINCT FROM v_media THEN NULL ELSE p.image_embedding END,
      mentions = p_fields->'mentions',
      comments_hidden = coalesce((p_fields->>'commentsHidden')::boolean, false),
      edited_at = pg_catalog.now(),
      updated_at = pg_catalog.now(),
      version = p.version + 1
  WHERE p.id = p_post_id
    AND p.user_id = v_user_id
    AND p.is_deleted IS FALSE
    AND p.visibility = 'public'
    AND p.publishing_state = 'published'
    AND p.is_hidden IS FALSE
    AND NOT EXISTS (
      SELECT 1 FROM privacy_v2_private.protected_post_origins o WHERE o.post_id = p.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM privacy_v2_private.verification_posts v WHERE v.post_id = p.id
    )
  RETURNING p.* INTO v_post;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Post not found, unavailable, or not owned by you' USING ERRCODE = '42501';
  END IF;

  -- Keep the relational hashtag index synchronized with posts.tags atomically.
  DELETE FROM public.post_hashtags WHERE post_id = p_post_id;
  INSERT INTO public.hashtags(tag)
  SELECT DISTINCT tag
  FROM unnest(v_tags) AS tag
  WHERE nullif(btrim(tag), '') IS NOT NULL
  ON CONFLICT (tag) DO NOTHING;

  INSERT INTO public.post_hashtags(post_id, hashtag_id)
  SELECT p_post_id, h.id
  FROM public.hashtags h
  WHERE h.tag = ANY(v_tags)
  ON CONFLICT (post_id, hashtag_id) DO NOTHING;

  -- Keep the normalized mention relation synchronized with edited title + body.
  v_mention_text := concat_ws(E'\n', v_title, v_content);
  PERFORM public.parse_mentions(p_post_id, v_mention_text);

  RETURN v_post;
END;
$function$;

REVOKE ALL ON FUNCTION public.edit_post_with_composer(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.edit_post_with_composer(uuid, jsonb) TO authenticated;

COMMIT;
