-- Default end-to-end encryption, phase 2: group text (group-key epochs).
--
-- Extends phase 1 (20261227090000) from private 1:1 text to group text.
-- Encryption is on by default for every group conversation
-- (is_group AND NOT is_note): no opt-in, consent, or allowlist, exactly as
-- for 1:1. Notes (is_note, with or without is_group) stay unencrypted and
-- keep their existing path. Media, voice, polls and documents keep their
-- existing (plaintext) paths until a later phase; this migration must not
-- break them in either 1:1 or group conversations.
--
-- Group text does NOT fan out per message. Each group has a sequence of
-- key epochs: one random group key per epoch, wrapped once per member
-- device into public.e2ee_group_key_wraps. A v2 group payload carries
-- only {version, algorithm, epoch, nonce, ciphertext, senderDeviceId,
-- signature}, so payload size is independent of group size and groups of
-- 5,000 members work: the device directory is paged and wraps are
-- written in batches of at most 500. 1:1 text keeps the v1 per-device
-- envelope payload unchanged.
--
-- Membership changes: an epoch row snapshots member_ids at creation.
-- When a member is removed, the latest epoch's snapshot no longer fits
-- inside current membership, state reports needsRotation, and the next
-- sender creates epoch+1 wrapped only for current members (a removed
-- member keeps only epoch keys already wrapped for them). A newly added
-- member reads full history: any current member who holds an old epoch
-- key wraps it for the new member's devices with e2ee_group_put_wraps,
-- which never overwrites a same-key_version wrap (a rotated device's
-- stale wrap is the one replaceable case) and only targets current
-- members' trusted devices.
--
-- Group membership lives in public.conversation_members and is deliberately
-- NOT frozen by the conversation guard: adding/removing members must stay
-- possible in an encrypted group. Only the conversation row's own shape
-- (user1_id/user2_id/is_group/is_note) is immutable once enabled.
--
-- Internal order matters:
--   1. conversation guard (auto-enable 1:1 and group, force off note/other)
--   2. payload shape: v1 (1:1, cap 100) and v2 (group epoch) branches
--   3. message guard: group text v2 only, 1:1 text v1 only
--   4. epoch + wrap tables (RLS on, service_role only)
--   5. group-key RPCs (SECURITY DEFINER, service_role execute only)
--   6. backfill e2ee_enabled for existing groups
--   7. service_role SELECT on conversation_members for the handler
--
-- The consent RPC stub (consent_to_private_conversation_e2ee) is left
-- 1:1-only on purpose: nothing calls it for groups, and widening a
-- SECURITY DEFINER function is not needed for this phase. The e2ee-devices
-- handler's consent-conversation action does answer group members.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- 1. Conversation guard. An encrypted shape is a 1:1 (not group, not note,
--    two distinct participants) OR a group that is not a note. Encrypted
--    shapes auto-enable on INSERT and on any guarded UPDATE that produces
--    that shape, cannot be disabled, and cannot change participants/type
--    once enabled. Note/other inserts have the flag forced off instead of
--    failing creation; enabling a note (or any non-encrypted shape) by
--    UPDATE is rejected. The column default stays false.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_private_e2ee_conversation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE v_private boolean; v_group boolean; v_encrypted boolean;
BEGIN
  v_private := NOT COALESCE(NEW.is_group,false) AND NOT COALESCE(NEW.is_note,false)
    AND NEW.user1_id IS NOT NULL AND NEW.user2_id IS NOT NULL
    AND NEW.user1_id <> NEW.user2_id;
  v_group := COALESCE(NEW.is_group,false) AND NOT COALESCE(NEW.is_note,false);
  v_encrypted := v_private OR v_group;
  IF TG_OP = 'UPDATE' AND OLD.e2ee_enabled IS TRUE AND (
    NEW.user1_id IS DISTINCT FROM OLD.user1_id OR
    NEW.user2_id IS DISTINCT FROM OLD.user2_id OR
    NEW.is_group IS DISTINCT FROM OLD.is_group OR
    NEW.is_note IS DISTINCT FROM OLD.is_note
  ) THEN
    RAISE EXCEPTION 'An encrypted conversation cannot change participants or type'
      USING ERRCODE='42501';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.e2ee_enabled IS TRUE AND NEW.e2ee_enabled IS NOT TRUE THEN
    RAISE EXCEPTION 'Messaging encryption cannot be disabled'
      USING ERRCODE='42501';
  END IF;
  IF v_encrypted THEN
    IF NEW.e2ee_enabled IS NOT TRUE THEN
      NEW.e2ee_enabled := true;
    END IF;
    NEW.e2ee_enabled_at := COALESCE(NEW.e2ee_enabled_at, clock_timestamp());
    NEW.e2ee_enabled_by := COALESCE(NEW.e2ee_enabled_by, auth.uid());
  ELSIF TG_OP = 'INSERT' THEN
    -- Note/other creation must never fail because of the encryption flag.
    NEW.e2ee_enabled := false;
    NEW.e2ee_enabled_at := NULL;
    NEW.e2ee_enabled_by := NULL;
  ELSIF NEW.e2ee_enabled IS TRUE THEN
    RAISE EXCEPTION 'End-to-end encryption is supported only for private 1:1 and group conversations'
      USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_private_e2ee_conversation ON public.conversations;
CREATE TRIGGER guard_private_e2ee_conversation
BEFORE INSERT OR UPDATE OF e2ee_enabled,user1_id,user2_id,is_group,is_note ON public.conversations
FOR EACH ROW EXECUTE FUNCTION public.guard_private_e2ee_conversation();

-- ---------------------------------------------------------------------------
-- 2. Payload shape. Two branches, keyed by encryption_version; the message
--    guard (section 3) binds each version to its conversation shape.
--
--    v1 (1:1, unchanged from phase 1): per-device keyEnvelopes. The cap
--    stays 100. An earlier draft of this phase-2 migration raised it to
--    500 for per-message group fan-out, but that draft was never applied
--    anywhere (not production, not staging) and the epoch design removes
--    group fan-out entirely, so there is nothing to revert in any live
--    database: the constraint below simply keeps the phase-1 cap of 100.
--
--    v2 (group): exact keys {version:2, algorithm:'A256GCM', epoch,
--    nonce, ciphertext, senderDeviceId, signature:{algorithm:'ES256',
--    signature}}. No keyEnvelopes: the epoch key is wrapped once per
--    device in e2ee_group_key_wraps, not per message. Exact-key checks
--    use per-key ? checks (all keys present) plus jsonb minus (nothing
--    left over),
--    guarded by CASE so a non-object payload fails the check instead of
--    raising "cannot delete from scalar".
-- ---------------------------------------------------------------------------
ALTER TABLE public.messages
  DROP CONSTRAINT IF EXISTS messages_private_e2ee_payload_shape;
ALTER TABLE public.messages ADD CONSTRAINT messages_private_e2ee_payload_shape CHECK (
  (encryption_version IS NULL AND encrypted_payload IS NULL)
  OR
  (encryption_version = 1
   AND jsonb_typeof(encrypted_payload) = 'object'
   AND encrypted_payload->>'version' = '1'
   AND encrypted_payload->>'algorithm' = 'A256GCM'
   AND jsonb_typeof(encrypted_payload->'ciphertext') = 'string'
   AND jsonb_typeof(encrypted_payload->'nonce') = 'string'
   AND jsonb_typeof(encrypted_payload->'keyEnvelopes') = 'array'
   AND jsonb_array_length(encrypted_payload->'keyEnvelopes') BETWEEN 1 AND 100
   AND message_type = 'text'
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
   AND message_type = 'text'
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
-- 3. Message guard, keyed on conversation shape rather than the flag.
--    Each encrypted shape has exactly one accepted version: 1:1 text must
--    be v1, group text must be v2. A v2 payload in a 1:1, a v1 payload in
--    a group, and any encrypted payload in a note are rejected.
--    INSERT: a text message in a 1:1 or group conversation must carry
--    that shape's version. There is no is_system exemption (it is
--    client-spoofable), so system text rows are rejected in groups too;
--    clients suppress them there. View-once text (message_type 'text'
--    with metadata) is likewise rejected until a later phase; clients
--    block it with a clear message. Media/voice/poll/document rows keep
--    their existing path.
--    UPDATE: a plaintext (or wrong-version) text outcome in an encrypted
--    shape is rejected only for a downgrade (the old row was encrypted)
--    or when text/type/system/conversation changed. Legacy plaintext
--    rows therefore stay readable and link-preview-only updates to them
--    still work, while editing legacy plaintext in place is rejected
--    (clients re-encrypt on edit, upgrading the row to the shape's
--    version). Re-wrap/edit updates that keep the shape's version work.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_private_e2ee_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE v_user1 uuid; v_user2 uuid; v_group boolean; v_note boolean;
        v_private boolean; v_group_encrypted boolean; v_required integer;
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
       NEW.message_type IS DISTINCT FROM 'text' OR NEW.text IS NOT NULL OR
       NEW.metadata IS DISTINCT FROM '{}'::jsonb OR NEW.media_url IS NOT NULL OR
       NEW.thumbnail_url IS NOT NULL OR NEW.media_urls IS NOT NULL OR NEW.file_name IS NOT NULL OR
       NEW.poll_data IS NOT NULL OR NEW.link_previews IS NOT NULL OR NEW.voice_duration IS NOT NULL OR
       NEW.duration IS NOT NULL OR NEW.latitude IS NOT NULL OR NEW.longitude IS NOT NULL OR
       NEW.is_system IS TRUE THEN
      RAISE EXCEPTION 'Invalid encrypted message payload' USING ERRCODE='22023';
    END IF;
  END IF;
  IF v_required IS NOT NULL AND (NEW.message_type = 'text' OR NEW.message_type IS NULL)
     AND NEW.encryption_version IS DISTINCT FROM v_required THEN
    IF TG_OP = 'INSERT'
       OR OLD.encryption_version IS NOT NULL
       OR NEW.text IS DISTINCT FROM OLD.text
       OR NEW.message_type IS DISTINCT FROM OLD.message_type
       OR NEW.is_system IS DISTINCT FROM OLD.is_system
       OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id THEN
      RAISE EXCEPTION 'Text messages in this conversation must be end-to-end encrypted'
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
-- 4. Group-key epoch tables. One epoch = one random group key. The epoch
--    row snapshots the member set at creation (member_ids/member_count)
--    so removal is detectable (needsRotation). Each wrap row is that
--    epoch key wrapped for one member device. The wire wrap is
--    {accountId, deviceId, keyVersion, fingerprint, wrappedKey:{...}}
--    and wrapped_key stores the nested envelope object with exactly
--    {ephemeralPublicKey, salt, nonce, wrappedKey}. The table constraint
--    checks that exact-key shape; the RPCs additionally check the wrap
--    fields against a current member's trusted device. RLS is on with
--    no policies and no grants for
--    public/anon/authenticated: only service_role (the e2ee-devices
--    handler, via the RPCs below) touches these tables.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.e2ee_group_epochs (
  conversation_id uuid NOT NULL,
  epoch integer NOT NULL CHECK (epoch >= 1),
  created_by_account uuid NOT NULL,
  created_by_device text NOT NULL
    CHECK (created_by_device ~ '^[A-Za-z0-9_-]{16,128}$'),
  member_ids uuid[] NOT NULL,
  member_count integer NOT NULL CHECK (member_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, epoch),
  CHECK (member_count = COALESCE(array_length(member_ids, 1), 0))
);

CREATE TABLE IF NOT EXISTS public.e2ee_group_key_wraps (
  conversation_id uuid NOT NULL,
  epoch integer NOT NULL CHECK (epoch >= 1),
  account_id uuid NOT NULL,
  device_id text NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  key_version integer NOT NULL CHECK (key_version >= 1),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  wrapped_key jsonb NOT NULL CHECK (
    jsonb_typeof(wrapped_key) = 'object'
    AND CASE WHEN jsonb_typeof(wrapped_key) = 'object' THEN
          wrapped_key ? 'ephemeralPublicKey' AND wrapped_key ? 'salt'
          AND wrapped_key ? 'nonce' AND wrapped_key ? 'wrappedKey'
          AND wrapped_key - ARRAY['ephemeralPublicKey','salt','nonce',
            'wrappedKey'] = '{}'::jsonb
        ELSE false END
    AND jsonb_typeof(wrapped_key->'ephemeralPublicKey') = 'object'
    AND jsonb_typeof(wrapped_key->'salt') = 'string'
    AND jsonb_typeof(wrapped_key->'nonce') = 'string'
    AND jsonb_typeof(wrapped_key->'wrappedKey') = 'string'
  ),
  created_by_account uuid NOT NULL,
  created_by_device text NOT NULL
    CHECK (created_by_device ~ '^[A-Za-z0-9_-]{16,128}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, epoch, account_id, device_id),
  FOREIGN KEY (conversation_id, epoch)
    REFERENCES public.e2ee_group_epochs(conversation_id, epoch)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS e2ee_group_key_wraps_account_idx
  ON public.e2ee_group_key_wraps(conversation_id, account_id, device_id);

ALTER TABLE public.e2ee_group_epochs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_group_key_wraps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.e2ee_group_epochs, public.e2ee_group_key_wraps
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.e2ee_group_epochs, public.e2ee_group_key_wraps
  TO service_role;

-- ---------------------------------------------------------------------------
-- 5. Group-key RPCs. All SECURITY DEFINER with an empty search_path,
--    executable by service_role only; the handler authenticates the
--    caller and checks group membership before calling, and the RPCs
--    re-check actor membership themselves where they write.
-- ---------------------------------------------------------------------------

-- Internal: the actor must be a current member acting from one of their
-- own trusted devices, so created_by_* cannot be spoofed for someone else.
CREATE OR REPLACE FUNCTION public.e2ee_group_require_actor(
  p_conversation uuid, p_actor uuid, p_actor_device text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
BEGIN
  IF p_conversation IS NULL OR p_actor IS NULL
     OR COALESCE(p_actor_device,'') !~ '^[A-Za-z0-9_-]{16,128}$'
     OR NOT EXISTS (SELECT 1 FROM public.conversation_members cm
                    WHERE cm.conversation_id = p_conversation
                      AND cm.user_id = p_actor)
     OR NOT EXISTS (SELECT 1 FROM public.e2ee_devices d
                    WHERE d.account_id = p_actor
                      AND d.device_id = p_actor_device
                      AND d.status = 'trusted') THEN
    RAISE EXCEPTION 'Group member with a trusted device required'
      USING ERRCODE='42501';
  END IF;
END;
$function$;

-- Internal: validate one batch of wraps (1..500). Each item is
-- {accountId, deviceId, keyVersion, fingerprint,
--  wrappedKey:{ephemeralPublicKey, salt, nonce, wrappedKey}}; the nested
-- envelope must carry exactly those four keys with valid types, and the
-- target must be a current member's trusted device with exactly that
-- device_id/key_version/fingerprint. A removed member is therefore
-- never a valid target for a new epoch or a history wrap.
CREATE OR REPLACE FUNCTION public.e2ee_group_validate_key_wraps(
  p_conversation uuid, p_wraps jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_wrap jsonb; v_env jsonb;
BEGIN
  IF p_wraps IS NULL OR jsonb_typeof(p_wraps) <> 'array'
     OR jsonb_array_length(p_wraps) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Invalid group key wraps' USING ERRCODE='22023';
  END IF;
  IF (SELECT count(DISTINCT (w->>'accountId') || ':' || (w->>'deviceId'))
        FROM jsonb_array_elements(p_wraps) AS w) <> jsonb_array_length(p_wraps) THEN
    RAISE EXCEPTION 'Duplicate group key wrap target' USING ERRCODE='22023';
  END IF;
  FOR v_wrap IN SELECT value FROM jsonb_array_elements(p_wraps) LOOP
    v_env := v_wrap->'wrappedKey';
    IF jsonb_typeof(v_wrap) <> 'object'
       OR COALESCE(v_wrap->>'accountId','') !~
          '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
       OR COALESCE(v_wrap->>'deviceId','') !~ '^[A-Za-z0-9_-]{16,128}$'
       OR COALESCE(jsonb_typeof(v_wrap->'keyVersion'),'') <> 'number'
       OR COALESCE(v_wrap->>'keyVersion','') !~ '^[1-9][0-9]{0,9}$'
       OR COALESCE(v_wrap->>'fingerprint','') !~ '^[a-f0-9]{64}$'
       OR v_env IS NULL OR jsonb_typeof(v_env) <> 'object' THEN
      RAISE EXCEPTION 'Invalid group key wrap' USING ERRCODE='22023';
    END IF;
    IF NOT (v_env ? 'ephemeralPublicKey' AND v_env ? 'salt'
              AND v_env ? 'nonce' AND v_env ? 'wrappedKey')
       OR v_env - ARRAY['ephemeralPublicKey','salt','nonce','wrappedKey']
          <> '{}'::jsonb
       OR COALESCE(jsonb_typeof(v_env->'ephemeralPublicKey'),'') <> 'object'
       OR COALESCE(v_env->'ephemeralPublicKey'->>'kty','') <> 'EC'
       OR COALESCE(v_env->'ephemeralPublicKey'->>'crv','') <> 'P-256'
       OR COALESCE(jsonb_typeof(v_env->'ephemeralPublicKey'->'x'),'') <> 'string'
       OR COALESCE(jsonb_typeof(v_env->'ephemeralPublicKey'->'y'),'') <> 'string'
       OR (v_env->'ephemeralPublicKey') ? 'd'
       OR COALESCE(v_env->>'salt','') !~ '^[A-Za-z0-9_-]{8,255}$'
       OR COALESCE(v_env->>'nonce','') !~ '^[A-Za-z0-9_-]{8,255}$'
       OR COALESCE(v_env->>'wrappedKey','') !~ '^[A-Za-z0-9_-]{8,255}$' THEN
      RAISE EXCEPTION 'Invalid group key wrap envelope' USING ERRCODE='22023';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM public.conversation_members cm
        JOIN public.e2ee_devices d ON d.account_id = cm.user_id
       WHERE cm.conversation_id = p_conversation
         AND cm.user_id = (v_wrap->>'accountId')::uuid
         AND d.device_id = v_wrap->>'deviceId'
         AND d.status = 'trusted'
         AND d.key_version = (v_wrap->>'keyVersion')::integer
         AND d.fingerprint = v_wrap->>'fingerprint') THEN
      RAISE EXCEPTION 'Group key wrap target is not a current member trusted device'
        USING ERRCODE='42501';
    END IF;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION
  public.e2ee_group_require_actor(uuid,uuid,text),
  public.e2ee_group_validate_key_wraps(uuid,jsonb)
  FROM PUBLIC, anon, authenticated;

-- Current epoch state for one member: latest epoch (null when none),
-- every epoch number, whether the latest epoch must rotate because a
-- snapshot member has been removed, member count, whether another
-- current member has a trusted device, and the caller's own wraps for
-- every epoch (how a member, including a newly added one once history
-- wraps are put for them, obtains each epoch key). A wrap only counts
-- while it matches the device's current key_version: after a device
-- rotates its keys the stale wrap drops out of myWraps/wrapEpochs until
-- someone re-wraps the epoch key for the new key_version.
CREATE OR REPLACE FUNCTION public.e2ee_group_key_state(
  p_conversation uuid, p_account uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_epoch integer;
BEGIN
  SELECT max(epoch) INTO v_epoch
    FROM public.e2ee_group_epochs WHERE conversation_id = p_conversation;
  RETURN jsonb_build_object(
    'epoch', v_epoch,
    'epochs', COALESCE((SELECT jsonb_agg(epoch ORDER BY epoch)
                          FROM public.e2ee_group_epochs
                         WHERE conversation_id = p_conversation), '[]'::jsonb),
    'needsRotation', v_epoch IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.e2ee_group_epochs e
        CROSS JOIN LATERAL unnest(e.member_ids) AS snapshot(member_id)
       WHERE e.conversation_id = p_conversation AND e.epoch = v_epoch
         AND NOT EXISTS (SELECT 1 FROM public.conversation_members cm
                          WHERE cm.conversation_id = p_conversation
                            AND cm.user_id = snapshot.member_id)),
    'memberCount', (SELECT count(*) FROM public.conversation_members
                     WHERE conversation_id = p_conversation),
    'peerHasDevice', EXISTS (
      SELECT 1 FROM public.conversation_members cm
        JOIN public.e2ee_devices d ON d.account_id = cm.user_id
       WHERE cm.conversation_id = p_conversation
         AND cm.user_id <> p_account AND d.status = 'trusted'),
    'myWraps', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                            'epoch', w.epoch,
                            'account_id', w.account_id,
                            'device_id', w.device_id,
                            'key_version', w.key_version,
                            'fingerprint', w.fingerprint,
                            'wrapped_key', w.wrapped_key)
                          ORDER BY w.epoch, w.device_id)
                           FROM public.e2ee_group_key_wraps w
                           JOIN public.e2ee_devices d
                             ON d.account_id = w.account_id
                            AND d.device_id = w.device_id
                            AND d.key_version = w.key_version
                          WHERE w.conversation_id = p_conversation
                            AND w.account_id = p_account), '[]'::jsonb));
END;
$function$;

-- One page of the member/device directory, stable-ordered by user_id so
-- a 5,000-member group pages deterministically. Devices are the page
-- members' trusted devices, each with wrapEpochs (epochs already wrapped
-- for that device; empty for a new member who still needs history).
CREATE OR REPLACE FUNCTION public.e2ee_group_directory_page(
  p_conversation uuid, p_offset integer, p_limit integer
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_offset integer; v_limit integer; v_result jsonb;
BEGIN
  v_offset := GREATEST(COALESCE(p_offset, 0), 0);
  v_limit := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 500);
  WITH page AS (
    SELECT user_id, joined_at FROM public.conversation_members
     WHERE conversation_id = p_conversation
     ORDER BY user_id LIMIT v_limit OFFSET v_offset
  ), total AS (
    SELECT count(*)::integer AS n FROM public.conversation_members
     WHERE conversation_id = p_conversation
  )
  SELECT jsonb_build_object(
    'participants', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                                 'account_id', user_id, 'joined_at', joined_at)
                               ORDER BY user_id) FROM page), '[]'::jsonb),
    'devices', COALESCE((SELECT jsonb_agg(dev ORDER BY dev->>'account_id',
                                                 dev->>'device_id')
                           FROM (SELECT jsonb_build_object(
                                   'account_id', d.account_id,
                                   'device_id', d.device_id,
                                   'public_key_jwk', d.public_key_jwk,
                                   'fingerprint', d.fingerprint,
                                   'signing_public_key_jwk', d.signing_public_key_jwk,
                                   'signing_fingerprint', d.signing_fingerprint,
                                   'signing_key_version', d.signing_key_version,
                                   'key_version', d.key_version,
                                   'status', d.status,
                                   'wrapEpochs', COALESCE((
                                     SELECT jsonb_agg(w.epoch ORDER BY w.epoch)
                                       FROM public.e2ee_group_key_wraps w
                                      WHERE w.conversation_id = p_conversation
                                        AND w.account_id = d.account_id
                                        AND w.device_id = d.device_id
                                        AND w.key_version = d.key_version),
                                     '[]'::jsonb)) AS dev
                                   FROM page
                                   JOIN public.e2ee_devices d
                                     ON d.account_id = page.user_id
                                    AND d.status = 'trusted') AS rows),
                         '[]'::jsonb),
    'totalMembers', (SELECT n FROM total),
    'nextOffset', CASE WHEN v_offset + (SELECT count(*) FROM page)
                             < (SELECT n FROM total)
                       THEN v_offset + (SELECT count(*) FROM page) END)
    INTO v_result;
  RETURN v_result;
END;
$function$;

-- Create the next epoch, first writer wins. p_epoch must be exactly
-- max(epoch)+1; anything else (including a race loser hitting the PK)
-- returns {created:false, epoch:<latest>} instead of raising, so the
-- client re-reads state and uses the winner's epoch. The epoch row
-- snapshots current membership and the first batch of wraps (at most
-- 500; the client pages the directory and puts the rest) atomically.
CREATE OR REPLACE FUNCTION public.e2ee_group_create_epoch(
  p_conversation uuid, p_epoch integer, p_actor uuid,
  p_actor_device text, p_wraps jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_latest integer;
BEGIN
  IF p_epoch IS NULL OR p_epoch < 1 THEN
    RAISE EXCEPTION 'Invalid group key epoch' USING ERRCODE='22023';
  END IF;
  PERFORM public.e2ee_group_require_actor(p_conversation, p_actor, p_actor_device);
  SELECT max(epoch) INTO v_latest
    FROM public.e2ee_group_epochs WHERE conversation_id = p_conversation;
  IF p_epoch <> COALESCE(v_latest, 0) + 1 THEN
    RETURN jsonb_build_object('created', false, 'epoch', v_latest);
  END IF;
  PERFORM public.e2ee_group_validate_key_wraps(p_conversation, p_wraps);
  BEGIN
    INSERT INTO public.e2ee_group_epochs(
      conversation_id, epoch, created_by_account, created_by_device,
      member_ids, member_count)
    SELECT p_conversation, p_epoch, p_actor, p_actor_device,
           COALESCE(array_agg(user_id ORDER BY user_id), ARRAY[]::uuid[]),
           count(*)::integer
      FROM public.conversation_members
     WHERE conversation_id = p_conversation;
    INSERT INTO public.e2ee_group_key_wraps(
      conversation_id, epoch, account_id, device_id, key_version,
      fingerprint, wrapped_key, created_by_account, created_by_device)
    SELECT p_conversation, p_epoch, (w->>'accountId')::uuid, w->>'deviceId',
           (w->>'keyVersion')::integer, w->>'fingerprint', w->'wrappedKey',
           p_actor, p_actor_device
      FROM jsonb_array_elements(p_wraps) AS w;
  EXCEPTION WHEN unique_violation THEN
    SELECT max(epoch) INTO v_latest
      FROM public.e2ee_group_epochs WHERE conversation_id = p_conversation;
    RETURN jsonb_build_object('created', false, 'epoch', v_latest);
  END;
  RETURN jsonb_build_object('created', true, 'epoch', p_epoch);
END;
$function$;

-- Add wraps to an existing epoch: remaining directory pages after
-- creation, a member's new device, or full-history wraps for a newly
-- added member (old epochs included). An existing wrap for the same
-- key_version is never overwritten, so a stale or malicious batch
-- cannot replace the epoch key a device already holds. The one
-- exception is key rotation: the PK is (conversation, epoch, account,
-- device) without key_version, so when a device has rotated, a wrap
-- for its new current key_version replaces the stale-key_version row
-- (validation above already proves the new key_version is the device's
-- current one). 'inserted' counts rows inserted plus stale rows
-- replaced. Targets must still be current members' trusted devices.
CREATE OR REPLACE FUNCTION public.e2ee_group_put_wraps(
  p_conversation uuid, p_epoch integer, p_actor uuid,
  p_actor_device text, p_wraps jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_inserted integer;
BEGIN
  IF p_epoch IS NULL OR p_epoch < 1 THEN
    RAISE EXCEPTION 'Invalid group key epoch' USING ERRCODE='22023';
  END IF;
  PERFORM public.e2ee_group_require_actor(p_conversation, p_actor, p_actor_device);
  IF NOT EXISTS (SELECT 1 FROM public.e2ee_group_epochs
                  WHERE conversation_id = p_conversation AND epoch = p_epoch) THEN
    RAISE EXCEPTION 'Group key epoch unavailable' USING ERRCODE='22023';
  END IF;
  PERFORM public.e2ee_group_validate_key_wraps(p_conversation, p_wraps);
  INSERT INTO public.e2ee_group_key_wraps(
    conversation_id, epoch, account_id, device_id, key_version,
    fingerprint, wrapped_key, created_by_account, created_by_device)
  SELECT p_conversation, p_epoch, (w->>'accountId')::uuid, w->>'deviceId',
         (w->>'keyVersion')::integer, w->>'fingerprint', w->'wrappedKey',
         p_actor, p_actor_device
    FROM jsonb_array_elements(p_wraps) AS w
  ON CONFLICT (conversation_id, epoch, account_id, device_id) DO UPDATE
     SET key_version = EXCLUDED.key_version,
         fingerprint = EXCLUDED.fingerprint,
         wrapped_key = EXCLUDED.wrapped_key,
         created_by_account = EXCLUDED.created_by_account,
         created_by_device = EXCLUDED.created_by_device,
         created_at = now()
   WHERE public.e2ee_group_key_wraps.key_version <> EXCLUDED.key_version;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN jsonb_build_object('inserted', v_inserted);
END;
$function$;

-- Signing public keys for verifying message signatures, in the
-- historicalSigningKeys entry format: every device row for the given
-- accounts whatever its status (trusted, pending, revoked) plus
-- rotated-key history. There is deliberately no membership filter on
-- the target accounts: a removed, rotated or revoked sender's old
-- messages still have to verify. Only the caller must be a current
-- member (checked by the handler) and the handler bounds the list.
CREATE OR REPLACE FUNCTION public.e2ee_group_signer_keys(
  p_conversation uuid, p_account_ids uuid[]
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
BEGIN
  RETURN COALESCE((SELECT jsonb_agg(entry ORDER BY entry->>'account_id',
                                                  entry->>'device_id',
                                                  (entry->>'key_version')::integer,
                                                  entry->>'status')
                     FROM (
                       SELECT jsonb_build_object(
                                'account_id', d.account_id,
                                'device_id', d.device_id,
                                'public_key_jwk', d.signing_public_key_jwk,
                                'fingerprint', d.signing_fingerprint,
                                'key_version', d.signing_key_version,
                                'status', d.status) AS entry
                         FROM public.e2ee_devices d
                        WHERE d.account_id = ANY(COALESCE(p_account_ids,
                                                           ARRAY[]::uuid[]))
                          AND d.signing_public_key_jwk IS NOT NULL
                          AND d.signing_fingerprint IS NOT NULL
                          AND d.signing_key_version IS NOT NULL
                       UNION
                       SELECT jsonb_build_object(
                                'account_id', h.account_id,
                                'device_id', h.device_id,
                                'public_key_jwk', h.signing_public_key_jwk,
                                'fingerprint', h.signing_fingerprint,
                                'key_version', h.signing_key_version,
                                'status', 'historical') AS entry
                         FROM public.e2ee_device_key_history h
                        WHERE h.account_id = ANY(COALESCE(p_account_ids,
                                                           ARRAY[]::uuid[]))
                          AND h.signing_public_key_jwk IS NOT NULL
                          AND h.signing_fingerprint IS NOT NULL
                          AND h.signing_key_version IS NOT NULL
                     ) AS entries), '[]'::jsonb);
END;
$function$;

REVOKE ALL ON FUNCTION
  public.e2ee_group_key_state(uuid,uuid),
  public.e2ee_group_directory_page(uuid,integer,integer),
  public.e2ee_group_create_epoch(uuid,integer,uuid,text,jsonb),
  public.e2ee_group_put_wraps(uuid,integer,uuid,text,jsonb),
  public.e2ee_group_signer_keys(uuid,uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.e2ee_group_key_state(uuid,uuid),
  public.e2ee_group_directory_page(uuid,integer,integer),
  public.e2ee_group_create_epoch(uuid,integer,uuid,text,jsonb),
  public.e2ee_group_put_wraps(uuid,integer,uuid,text,jsonb),
  public.e2ee_group_signer_keys(uuid,uuid[])
  TO service_role;

-- ---------------------------------------------------------------------------
-- 6. Backfill: every existing group becomes encrypted. Legacy plaintext
--    rows inside them stay readable; only new text is encrypted (v2).
--    Notes (including is_group + is_note rows) are untouched.
-- ---------------------------------------------------------------------------
UPDATE public.conversations
   SET e2ee_enabled = true,
       e2ee_enabled_at = COALESCE(e2ee_enabled_at, clock_timestamp())
 WHERE COALESCE(is_group,false) = true
   AND COALESCE(is_note,false) = false
   AND e2ee_enabled IS NOT TRUE;

-- ---------------------------------------------------------------------------
-- 7. The e2ee-devices handler reads current group membership as
--    service_role to check membership before the group-key actions. No
--    migration in this repo grants that (the table predates the tracked
--    migrations and the blocks table needed the same fix in
--    20261227020000), so grant SELECT explicitly; it is a no-op if
--    already granted.
-- ---------------------------------------------------------------------------
GRANT SELECT ON TABLE public.conversation_members TO service_role;

COMMIT;
