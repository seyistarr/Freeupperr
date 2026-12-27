-- E2EE history sync: reinstall / new-device recovery for 1:1 history.
--
-- A v1 (1:1) payload wraps its content key only for the devices that
-- existed at send time, and the sender signature covers that envelope
-- list. Reinstalling deletes the device key, so the fresh device has no
-- envelope for old messages and they placeholder. The original sender
-- cannot always re-sign (the syncing device may be the recipient, or the
-- sender's other device), so history wraps live OUTSIDE the signed
-- payload in public.e2ee_message_key_wraps: any participant device that
-- can already decrypt a message wraps its content key for the current
-- trusted devices of both participants that are missing one. The signed
-- payload is never rewritten, so signature verification is unchanged;
-- decrypt merges payload envelopes with these wraps.
--
-- Trust model is unchanged from default E2EE: sign-in auto-registers a
-- trusted device, so history follows the account when any decrypting
-- device (own other device or the peer) next opens or sends in the
-- conversation. If no decrypting device ever comes online, the recovery
-- kit in Settings remains the only path. The server stores only opaque
-- wraps; it never sees plaintext or content keys.
--
-- RLS is on with no policies and no grants for public/anon/authenticated:
-- only service_role (the e2ee-devices handler, via the RPCs below)
-- touches the table. The RPCs re-validate participant, actor trusted
-- device, target trusted device and message shape themselves.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.e2ee_message_key_wraps (
  message_id uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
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
    AND COALESCE(wrapped_key->'ephemeralPublicKey'->>'kty','') = 'EC'
    AND COALESCE(wrapped_key->'ephemeralPublicKey'->>'crv','') = 'P-256'
    AND NOT (wrapped_key->'ephemeralPublicKey' ? 'd')
    AND jsonb_typeof(wrapped_key->'salt') = 'string'
    AND jsonb_typeof(wrapped_key->'nonce') = 'string'
    AND jsonb_typeof(wrapped_key->'wrappedKey') = 'string'
    AND pg_column_size(wrapped_key) <= 4096
  ),
  created_by_account uuid NOT NULL,
  created_by_device text NOT NULL
    CHECK (created_by_device ~ '^[A-Za-z0-9_-]{16,128}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, account_id, device_id)
);
CREATE INDEX IF NOT EXISTS e2ee_message_key_wraps_conversation_idx
  ON public.e2ee_message_key_wraps(conversation_id, account_id, device_id);
CREATE INDEX IF NOT EXISTS e2ee_message_key_wraps_device_idx
  ON public.e2ee_message_key_wraps(account_id, device_id);

ALTER TABLE public.e2ee_message_key_wraps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.e2ee_message_key_wraps
  FROM PUBLIC, anon, authenticated;
-- Insert/read only: wraps are immutable once written (no overwrite of an
-- existing device wrap), and message deletion cascades through the FK.
GRANT SELECT, INSERT ON TABLE public.e2ee_message_key_wraps TO service_role;

-- Internal: resolve a private 1:1 conversation and require the actor to
-- be one of its two participants. Returns the peer account id.
CREATE OR REPLACE FUNCTION public.e2ee_history_require_participant(
  p_conversation uuid, p_actor uuid
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_user1 uuid; v_user2 uuid;
BEGIN
  SELECT user1_id, user2_id INTO v_user1, v_user2
    FROM public.conversations
   WHERE id = p_conversation
     AND NOT COALESCE(is_group, false) AND NOT COALESCE(is_note, false)
     AND user1_id IS NOT NULL AND user2_id IS NOT NULL
     AND user1_id <> user2_id;
  IF v_user1 IS NULL OR p_actor NOT IN (v_user1, v_user2) THEN
    RAISE EXCEPTION 'Private conversation participant required'
      USING ERRCODE='42501';
  END IF;
  RETURN CASE WHEN p_actor = v_user1 THEN v_user2 ELSE v_user1 END;
END;
$function$;

-- Read history wraps for a bounded set of messages in one 1:1
-- conversation. Participant-only; envelopes are opaque to the server and
-- useful only to the device they were wrapped for, so returning every
-- participant-device wrap for the requested messages lets a syncing
-- device see which targets are still missing without another round trip.
CREATE OR REPLACE FUNCTION public.e2ee_history_wraps_get(
  p_conversation uuid, p_actor uuid, p_message_ids uuid[]
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
BEGIN
  PERFORM public.e2ee_history_require_participant(p_conversation, p_actor);
  IF p_message_ids IS NULL OR array_length(p_message_ids, 1) IS NULL
     OR array_length(p_message_ids, 1) > 500 THEN
    RAISE EXCEPTION 'Invalid history wrap request' USING ERRCODE='22023';
  END IF;
  RETURN COALESCE((SELECT jsonb_agg(jsonb_build_object(
                            'message_id', w.message_id,
                            'account_id', w.account_id,
                            'device_id', w.device_id,
                            'key_version', w.key_version,
                            'fingerprint', w.fingerprint,
                            'wrapped_key', w.wrapped_key)
                          ORDER BY w.message_id, w.account_id, w.device_id)
                     FROM public.e2ee_message_key_wraps w
                     JOIN public.e2ee_devices d
                       ON d.account_id = w.account_id
                      AND d.device_id = w.device_id
                      AND d.key_version = w.key_version
                    WHERE w.conversation_id = p_conversation
                      AND w.message_id = ANY (p_message_ids)), '[]'::jsonb);
END;
$function$;

-- Store a batch of history wraps (1..500). Each item is
-- {messageId, accountId, deviceId, keyVersion, fingerprint,
--  wrappedKey:{ephemeralPublicKey, salt, nonce, wrappedKey}}.
-- Validation: actor is a participant acting from a trusted device; every
-- message belongs to this conversation and is a v1 encrypted row; every
-- target is a current trusted device of one of the two participants with
-- exactly that key_version/fingerprint. Existing wraps are never
-- overwritten (ON CONFLICT DO NOTHING), so a stale or hostile wrap can
-- never replace a good one; the client additionally verifies the
-- original sender signature before using any wrap.
CREATE OR REPLACE FUNCTION public.e2ee_history_wraps_put(
  p_conversation uuid, p_actor uuid, p_actor_device text, p_wraps jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_peer uuid; v_wrap jsonb; v_env jsonb; v_inserted integer;
BEGIN
  v_peer := public.e2ee_history_require_participant(p_conversation, p_actor);
  IF COALESCE(p_actor_device,'') !~ '^[A-Za-z0-9_-]{16,128}$'
     OR NOT EXISTS (SELECT 1 FROM public.e2ee_devices d
                     WHERE d.account_id = p_actor
                       AND d.device_id = p_actor_device
                       AND d.status = 'trusted') THEN
    RAISE EXCEPTION 'Participant with a trusted device required'
      USING ERRCODE='42501';
  END IF;
  IF p_wraps IS NULL OR jsonb_typeof(p_wraps) <> 'array'
     OR jsonb_array_length(p_wraps) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Invalid history key wraps' USING ERRCODE='22023';
  END IF;
  IF (SELECT count(DISTINCT (w->>'messageId') || ':' ||
                            (w->>'accountId') || ':' || (w->>'deviceId'))
        FROM jsonb_array_elements(p_wraps) AS w) <> jsonb_array_length(p_wraps) THEN
    RAISE EXCEPTION 'Duplicate history key wrap target' USING ERRCODE='22023';
  END IF;
  FOR v_wrap IN SELECT value FROM jsonb_array_elements(p_wraps) LOOP
    v_env := v_wrap->'wrappedKey';
    IF jsonb_typeof(v_wrap) <> 'object'
       OR COALESCE(v_wrap->>'messageId','') !~
          '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
       OR COALESCE(v_wrap->>'accountId','') !~
          '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
       OR COALESCE(v_wrap->>'deviceId','') !~ '^[A-Za-z0-9_-]{16,128}$'
       OR COALESCE(jsonb_typeof(v_wrap->'keyVersion'),'') <> 'number'
       OR COALESCE(v_wrap->>'keyVersion','') !~ '^[1-9][0-9]{0,9}$'
       OR COALESCE(v_wrap->>'fingerprint','') !~ '^[a-f0-9]{64}$'
       OR v_env IS NULL OR jsonb_typeof(v_env) <> 'object' THEN
      RAISE EXCEPTION 'Invalid history key wrap' USING ERRCODE='22023';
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
      RAISE EXCEPTION 'Invalid history key wrap envelope' USING ERRCODE='22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.messages m
                    WHERE m.id = (v_wrap->>'messageId')::uuid
                      AND m.conversation_id = p_conversation
                      AND m.encryption_version = 1
                      AND m.encrypted_payload IS NOT NULL) THEN
      RAISE EXCEPTION 'History key wrap message is not an encrypted message in this conversation'
        USING ERRCODE='42501';
    END IF;
    IF (v_wrap->>'accountId')::uuid NOT IN (p_actor, v_peer)
       OR NOT EXISTS (SELECT 1 FROM public.e2ee_devices d
                       WHERE d.account_id = (v_wrap->>'accountId')::uuid
                         AND d.device_id = v_wrap->>'deviceId'
                         AND d.status = 'trusted'
                         AND d.key_version = (v_wrap->>'keyVersion')::integer
                         AND d.fingerprint = v_wrap->>'fingerprint') THEN
      RAISE EXCEPTION 'History key wrap target is not a participant trusted device'
        USING ERRCODE='42501';
    END IF;
  END LOOP;
  INSERT INTO public.e2ee_message_key_wraps (
    message_id, conversation_id, account_id, device_id, key_version,
    fingerprint, wrapped_key, created_by_account, created_by_device)
  SELECT (w->>'messageId')::uuid, p_conversation,
         (w->>'accountId')::uuid, w->>'deviceId',
         (w->>'keyVersion')::integer, w->>'fingerprint', w->'wrappedKey',
         p_actor, p_actor_device
    FROM jsonb_array_elements(p_wraps) AS w
  ON CONFLICT (message_id, account_id, device_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN jsonb_build_object('inserted', v_inserted);
END;
$function$;

REVOKE ALL ON FUNCTION
  public.e2ee_history_require_participant(uuid,uuid),
  public.e2ee_history_wraps_get(uuid,uuid,uuid[]),
  public.e2ee_history_wraps_put(uuid,uuid,text,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.e2ee_history_wraps_get(uuid,uuid,uuid[]),
  public.e2ee_history_wraps_put(uuid,uuid,text,jsonb)
  TO service_role;

-- Handler reads these tables with the service role (blocks for the 1:1
-- directory gate, conversation_members for groups). Earlier phases
-- granted them; re-assert idempotently so a fresh environment cannot
-- regress into the phase-1 blocks-grant outage.
GRANT SELECT ON TABLE public.blocks TO service_role;
GRANT SELECT ON TABLE public.conversation_members TO service_role;

COMMIT;
