-- Default end-to-end encryption, phase 3: media, voice, documents, polls.
--
-- Extends phases 1-2 (20261227090000, 20261227120000) from text to every
-- content-bearing message type. In a 1:1 (v1 per-device envelopes) or a
-- group (v2 epoch key) conversation, rows of type text, media, image,
-- video, voice, document, poll and poll_vote must be encrypted, and an
-- encrypted row of any of those types carries NOTHING in plaintext: text
-- (caption/question), media_url, thumbnail_url, media_urls, file_name,
-- poll_data, link_previews, voice_duration, duration, latitude and
-- longitude are all NULL, metadata is exactly '{}' (view-once flags,
-- media_items, dimensions etc. live inside the ciphertext), and
-- is_system is false. Notes stay unencrypted and keep their existing
-- path; an encrypted payload in a note (or any non-encrypted shape) is
-- rejected. Types outside the list keep their existing path.
--
-- Payload shapes are now exact-key for both versions:
--   v1 {version:1, algorithm:'A256GCM', nonce, ciphertext, keyEnvelopes
--       (1..100), senderDeviceId, signature:{algorithm:'ES256', signature}}
--   v2 {version:2, algorithm:'A256GCM', epoch, nonce, ciphertext,
--       senderDeviceId, signature:{algorithm:'ES256', signature}}
--       (unchanged from phase 2)
-- The v1 exact-key tightening is safe to validate against existing rows:
-- the only writer of encrypted_payload is chat-private-text-client.js,
-- which has attached senderDeviceId + signature:{algorithm,signature}
-- to the {version,algorithm,nonce,ciphertext,keyEnvelopes} payload since
-- its first integration commit, on insert, edit and re-wrap alike, so
-- every stored v1 row already has exactly these keys (the loose
-- {version,algorithm,ciphertext,nonce,keyEnvelopes:[{}]} shape exists
-- only in DB test fixtures). The constraint below is therefore added
-- validated, not NOT VALID; if a hand-written row ever violated it, this
-- migration would fail loudly instead of silently grandfathering it.
-- Pre-flight check (must return 0 before applying):
--   SELECT count(*) FROM public.messages
--    WHERE encryption_version = 1 AND NOT (
--      encrypted_payload ?& ARRAY['version','algorithm','nonce',
--        'ciphertext','keyEnvelopes','senderDeviceId','signature']
--      AND encrypted_payload - ARRAY['version','algorithm','nonce',
--        'ciphertext','keyEnvelopes','senderDeviceId','signature']
--        = '{}'::jsonb
--      AND (encrypted_payload->'signature') ?& ARRAY['algorithm','signature']
--      AND (encrypted_payload->'signature')
--          - ARRAY['algorithm','signature'] = '{}'::jsonb);
--
-- Per-envelope exactness is enforced by the guard trigger on new writes
-- (INSERT, or an UPDATE that changes the payload/version: edit, re-wrap,
-- plaintext upgrade), not by the constraint, so legacy envelopes are not
-- re-validated on unrelated updates. Each envelope must be exactly
-- {accountId, deviceId, keyVersion, fingerprint, ephemeralPublicKey,
-- salt, nonce, wrappedKey}; the ephemeral JWK must carry kty='EC',
-- crv='P-256', string x/y and no 'd', but extra JWK members are allowed
-- because pre-canonicalization clients stored the raw exportKey('jwk')
-- object (use/key_ops/alg/ext members included).
--
-- Legacy plaintext rows (pre-phase-3 media/voice/poll/document, older
-- text) stay readable. The phase-2 UPDATE carve-out is generalized: a
-- plaintext outcome for a listed type in an encrypted conversation is
-- rejected on INSERT, on downgrade (old row encrypted), or when
-- conversation/type/text/media/thumbnail/media_urls/file_name/poll_data/
-- voice_duration/duration/latitude/longitude/metadata/is_system change;
-- unrelated updates (e.g. link_previews backfill) still work, and
-- upgrading a legacy row to ciphertext in place works.
--
-- Internal order matters:
--   1. payload shape constraint (exact-key v1 + v2, widened types)
--   2. message guard (all listed types, envelope loop for new writes)
--   3. service_role SELECT grants (blocks, conversation_members)
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- 1. Payload shape. Exact-key checks use per-key ? checks (all keys
--    present) plus jsonb minus (nothing left over), guarded by CASE so a
--    non-object payload fails the check instead of raising "cannot delete
--    from scalar". Both branches require every plaintext column NULL,
--    metadata '{}' and is_system false, for any listed message_type.
-- ---------------------------------------------------------------------------
ALTER TABLE public.messages
  DROP CONSTRAINT IF EXISTS messages_private_e2ee_payload_shape;
ALTER TABLE public.messages ADD CONSTRAINT messages_private_e2ee_payload_shape CHECK (
  (encryption_version IS NULL AND encrypted_payload IS NULL)
  OR
  (encryption_version = 1
   AND jsonb_typeof(encrypted_payload) = 'object'
   AND CASE WHEN jsonb_typeof(encrypted_payload) = 'object' THEN
         encrypted_payload ? 'version' AND encrypted_payload ? 'algorithm'
         AND encrypted_payload ? 'nonce' AND encrypted_payload ? 'ciphertext'
         AND encrypted_payload ? 'keyEnvelopes'
         AND encrypted_payload ? 'senderDeviceId'
         AND encrypted_payload ? 'signature'
         AND encrypted_payload - ARRAY['version','algorithm','nonce',
           'ciphertext','keyEnvelopes','senderDeviceId','signature']
             = '{}'::jsonb
       ELSE false END
   AND jsonb_typeof(encrypted_payload->'version') = 'number'
   AND encrypted_payload->>'version' = '1'
   AND encrypted_payload->>'algorithm' = 'A256GCM'
   AND jsonb_typeof(encrypted_payload->'nonce') = 'string'
   AND char_length(encrypted_payload->>'nonce') > 0
   AND jsonb_typeof(encrypted_payload->'ciphertext') = 'string'
   AND char_length(encrypted_payload->>'ciphertext') > 0
   AND jsonb_typeof(encrypted_payload->'keyEnvelopes') = 'array'
   AND jsonb_array_length(encrypted_payload->'keyEnvelopes') BETWEEN 1 AND 100
   AND jsonb_typeof(encrypted_payload->'senderDeviceId') = 'string'
   AND encrypted_payload->>'senderDeviceId' ~ '^[A-Za-z0-9_-]{16,128}$'
   AND jsonb_typeof(encrypted_payload->'signature') = 'object'
   AND CASE WHEN jsonb_typeof(encrypted_payload->'signature') = 'object' THEN
         (encrypted_payload->'signature') ? 'algorithm'
         AND (encrypted_payload->'signature') ? 'signature'
         AND (encrypted_payload->'signature') - ARRAY['algorithm','signature']
             = '{}'::jsonb
       ELSE false END
   AND encrypted_payload->'signature'->>'algorithm' = 'ES256'
   AND jsonb_typeof(encrypted_payload->'signature'->'signature') = 'string'
   AND char_length(encrypted_payload->'signature'->>'signature') > 0
   AND message_type IN ('text','media','image','video','voice','document',
                        'poll','poll_vote')
   AND text IS NULL
   AND metadata = '{}'::jsonb
   AND media_url IS NULL
   AND thumbnail_url IS NULL
   AND media_urls IS NULL
   AND file_name IS NULL
   AND poll_data IS NULL
   AND link_previews IS NULL
   AND voice_duration IS NULL
   AND duration IS NULL
   AND latitude IS NULL
   AND longitude IS NULL
   AND is_system IS FALSE)
  OR
  (encryption_version = 2
   AND jsonb_typeof(encrypted_payload) = 'object'
   AND CASE WHEN jsonb_typeof(encrypted_payload) = 'object' THEN
         encrypted_payload ? 'version' AND encrypted_payload ? 'algorithm'
         AND encrypted_payload ? 'epoch' AND encrypted_payload ? 'nonce'
         AND encrypted_payload ? 'ciphertext'
         AND encrypted_payload ? 'senderDeviceId'
         AND encrypted_payload ? 'signature'
         AND encrypted_payload - ARRAY['version','algorithm','epoch','nonce',
           'ciphertext','senderDeviceId','signature'] = '{}'::jsonb
       ELSE false END
   AND jsonb_typeof(encrypted_payload->'version') = 'number'
   AND encrypted_payload->>'version' = '2'
   AND encrypted_payload->>'algorithm' = 'A256GCM'
   AND jsonb_typeof(encrypted_payload->'epoch') = 'number'
   AND encrypted_payload->>'epoch' ~ '^[1-9][0-9]{0,9}$'
   AND jsonb_typeof(encrypted_payload->'nonce') = 'string'
   AND char_length(encrypted_payload->>'nonce') > 0
   AND jsonb_typeof(encrypted_payload->'ciphertext') = 'string'
   AND char_length(encrypted_payload->>'ciphertext') > 0
   AND jsonb_typeof(encrypted_payload->'senderDeviceId') = 'string'
   AND encrypted_payload->>'senderDeviceId' ~ '^[A-Za-z0-9_-]{16,128}$'
   AND jsonb_typeof(encrypted_payload->'signature') = 'object'
   AND CASE WHEN jsonb_typeof(encrypted_payload->'signature') = 'object' THEN
         (encrypted_payload->'signature') ? 'algorithm'
         AND (encrypted_payload->'signature') ? 'signature'
         AND (encrypted_payload->'signature') - ARRAY['algorithm','signature']
             = '{}'::jsonb
       ELSE false END
   AND encrypted_payload->'signature'->>'algorithm' = 'ES256'
   AND jsonb_typeof(encrypted_payload->'signature'->'signature') = 'string'
   AND char_length(encrypted_payload->'signature'->>'signature') > 0
   AND message_type IN ('text','media','image','video','voice','document',
                        'poll','poll_vote')
   AND text IS NULL
   AND metadata = '{}'::jsonb
   AND media_url IS NULL
   AND thumbnail_url IS NULL
   AND media_urls IS NULL
   AND file_name IS NULL
   AND poll_data IS NULL
   AND link_previews IS NULL
   AND voice_duration IS NULL
   AND duration IS NULL
   AND latitude IS NULL
   AND longitude IS NULL
   AND is_system IS FALSE)
);

-- ---------------------------------------------------------------------------
-- 2. Message guard, keyed on conversation shape rather than the flag.
--    Each encrypted shape has exactly one accepted version: 1:1 must be
--    v1, group must be v2, for every listed type. A v2 payload in a 1:1,
--    a v1 payload in a group, and any encrypted payload in a note are
--    rejected. There is no is_system exemption (it is client-spoofable).
--    INSERT: a listed type (or a NULL type) in a 1:1 or group must carry
--    that shape's version, with no plaintext column alongside.
--    UPDATE: see the header for the generalized legacy carve-out.
--    v1 envelopes are exact-checked only on new writes (INSERT, or an
--    UPDATE changing payload/version), so legacy envelopes with extra
--    JWK members or other historical looseness are never re-validated
--    by an unrelated update; any payload a client writes now must be
--    exact.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_private_e2ee_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE v_user1 uuid; v_user2 uuid; v_group boolean; v_note boolean;
        v_private boolean; v_group_encrypted boolean; v_required integer;
        v_env jsonb; v_jwk jsonb;
BEGIN
  SELECT c.user1_id, c.user2_id, COALESCE(c.is_group,false), COALESCE(c.is_note,false)
    INTO v_user1, v_user2, v_group, v_note
    FROM public.conversations c WHERE c.id=NEW.conversation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conversation unavailable' USING ERRCODE='23503';
  END IF;
  v_private := NOT v_group AND NOT v_note
    AND v_user1 IS NOT NULL AND v_user2 IS NOT NULL AND v_user1 <> v_user2;
  v_group_encrypted := v_group AND NOT v_note;
  v_required := CASE WHEN v_group_encrypted THEN 2
                     WHEN v_private THEN 1 END;
  IF NEW.encryption_version IS NOT NULL THEN
    IF v_required IS NULL OR NEW.encryption_version <> v_required OR
       jsonb_typeof(NEW.encrypted_payload) <> 'object' OR
       NEW.message_type IS NULL OR
       NEW.message_type NOT IN ('text','media','image','video','voice',
                                'document','poll','poll_vote') OR
       NEW.text IS NOT NULL OR
       NEW.metadata IS DISTINCT FROM '{}'::jsonb OR NEW.media_url IS NOT NULL OR
       NEW.thumbnail_url IS NOT NULL OR NEW.media_urls IS NOT NULL OR NEW.file_name IS NOT NULL OR
       NEW.poll_data IS NOT NULL OR NEW.link_previews IS NOT NULL OR NEW.voice_duration IS NOT NULL OR
       NEW.duration IS NOT NULL OR NEW.latitude IS NOT NULL OR NEW.longitude IS NOT NULL OR
       NEW.is_system IS TRUE THEN
      RAISE EXCEPTION 'Invalid encrypted message payload' USING ERRCODE='22023';
    END IF;
    -- Per-envelope exactness for new v1 writes. The constraint already
    -- guarantees keyEnvelopes is an array of 1..100; the typeof guard
    -- keeps this loop safe if it ever runs ahead of the constraint.
    IF NEW.encryption_version = 1
       AND (TG_OP = 'INSERT'
            OR NEW.encrypted_payload IS DISTINCT FROM OLD.encrypted_payload
            OR NEW.encryption_version IS DISTINCT FROM OLD.encryption_version)
       AND jsonb_typeof(NEW.encrypted_payload->'keyEnvelopes') = 'array' THEN
      FOR v_env IN SELECT value
                     FROM jsonb_array_elements(NEW.encrypted_payload->'keyEnvelopes')
      LOOP
        v_jwk := v_env->'ephemeralPublicKey';
        IF jsonb_typeof(v_env) <> 'object'
           OR (CASE WHEN jsonb_typeof(v_env) = 'object' THEN
                NOT (v_env ? 'accountId' AND v_env ? 'deviceId'
                     AND v_env ? 'keyVersion' AND v_env ? 'fingerprint'
                     AND v_env ? 'ephemeralPublicKey' AND v_env ? 'salt'
                     AND v_env ? 'nonce' AND v_env ? 'wrappedKey')
                OR v_env - ARRAY['accountId','deviceId','keyVersion',
                     'fingerprint','ephemeralPublicKey','salt','nonce',
                     'wrappedKey'] <> '{}'::jsonb
              ELSE false END)
           OR COALESCE(v_env->>'accountId','') !~
              '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
           OR COALESCE(v_env->>'deviceId','') !~ '^[A-Za-z0-9_-]{16,128}$'
           OR COALESCE(jsonb_typeof(v_env->'keyVersion'),'') <> 'number'
           OR COALESCE(v_env->>'keyVersion','') !~ '^[1-9][0-9]{0,9}$'
           OR COALESCE(v_env->>'fingerprint','') !~ '^[a-f0-9]{64}$'
           OR COALESCE(v_env->>'salt','') !~ '^[A-Za-z0-9_-]{8,255}$'
           OR COALESCE(v_env->>'nonce','') !~ '^[A-Za-z0-9_-]{8,255}$'
           OR COALESCE(v_env->>'wrappedKey','') !~ '^[A-Za-z0-9_-]{8,255}$'
           OR v_jwk IS NULL OR jsonb_typeof(v_jwk) <> 'object'
           OR COALESCE(v_jwk->>'kty','') <> 'EC'
           OR COALESCE(v_jwk->>'crv','') <> 'P-256'
           OR COALESCE(jsonb_typeof(v_jwk->'x'),'') <> 'string'
           OR char_length(COALESCE(v_jwk->>'x','')) = 0
           OR COALESCE(jsonb_typeof(v_jwk->'y'),'') <> 'string'
           OR char_length(COALESCE(v_jwk->>'y','')) = 0
           OR v_jwk ? 'd' THEN
          RAISE EXCEPTION 'Invalid encrypted message key envelope'
            USING ERRCODE='22023';
        END IF;
      END LOOP;
    END IF;
  END IF;
  IF v_required IS NOT NULL
     AND (NEW.message_type IS NULL
          OR NEW.message_type IN ('text','media','image','video','voice',
                                  'document','poll','poll_vote'))
     AND NEW.encryption_version IS DISTINCT FROM v_required THEN
    IF TG_OP = 'INSERT'
       OR OLD.encryption_version IS NOT NULL
       OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
       OR NEW.message_type IS DISTINCT FROM OLD.message_type
       OR NEW.text IS DISTINCT FROM OLD.text
       OR NEW.media_url IS DISTINCT FROM OLD.media_url
       OR NEW.thumbnail_url IS DISTINCT FROM OLD.thumbnail_url
       OR NEW.media_urls IS DISTINCT FROM OLD.media_urls
       OR NEW.file_name IS DISTINCT FROM OLD.file_name
       OR NEW.poll_data IS DISTINCT FROM OLD.poll_data
       OR NEW.voice_duration IS DISTINCT FROM OLD.voice_duration
       OR NEW.duration IS DISTINCT FROM OLD.duration
       OR NEW.latitude IS DISTINCT FROM OLD.latitude
       OR NEW.longitude IS DISTINCT FROM OLD.longitude
       OR NEW.metadata IS DISTINCT FROM OLD.metadata
       OR NEW.is_system IS DISTINCT FROM OLD.is_system THEN
      RAISE EXCEPTION 'Messages in this conversation must be end-to-end encrypted'
        USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_private_e2ee_message ON public.messages;
CREATE TRIGGER guard_private_e2ee_message
BEFORE INSERT OR UPDATE OF conversation_id,sender_id,message_type,text,metadata,media_url,thumbnail_url,media_urls,file_name,
  poll_data,link_previews,voice_duration,duration,latitude,longitude,is_system,encryption_version,encrypted_payload
ON public.messages
FOR EACH ROW EXECUTE FUNCTION public.guard_private_e2ee_message();

-- ---------------------------------------------------------------------------
-- 3. The e2ee-devices handler reads blocks (20261227020000) and current
--    group membership (phase 2, section 7) as service_role. Re-grant
--    both explicitly so this phase is self-contained; GRANT is
--    idempotent, so each is a no-op if already granted.
-- ---------------------------------------------------------------------------
GRANT SELECT ON TABLE public.blocks TO service_role;
GRANT SELECT ON TABLE public.conversation_members TO service_role;

COMMIT;
