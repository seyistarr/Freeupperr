-- Server-enforced, deny-by-default rollout gate for private 1:1 text E2EE.
-- No conversation is eligible until an operator explicitly allowlists it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.private_e2ee_rollout_allowlist (
  conversation_id uuid PRIMARY KEY REFERENCES public.conversations(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by uuid REFERENCES auth.users(id),
  note text
);
ALTER TABLE public.private_e2ee_rollout_allowlist ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.private_e2ee_rollout_allowlist FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.private_e2ee_rollout_allowlist TO service_role;

-- A trigger is SECURITY DEFINER so ordinary authenticated clients do not need
-- direct access to the server-only rollout table.
CREATE OR REPLACE FUNCTION public.guard_private_e2ee_conversation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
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
    RAISE EXCEPTION 'Private messaging encryption cannot be disabled after activation'
      USING ERRCODE='42501';
  END IF;
  IF NEW.e2ee_enabled IS TRUE AND (
    COALESCE(NEW.is_group,false) OR COALESCE(NEW.is_note,false)
    OR NEW.user1_id IS NULL OR NEW.user2_id IS NULL OR NEW.user1_id=NEW.user2_id
  ) THEN
    RAISE EXCEPTION 'End-to-end encryption is supported only for private 1:1 conversations'
      USING ERRCODE='22023';
  END IF;
  IF NEW.e2ee_enabled IS TRUE AND (TG_OP = 'INSERT' OR OLD.e2ee_enabled IS DISTINCT FROM NEW.e2ee_enabled) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.private_e2ee_rollout_allowlist a
      WHERE a.conversation_id=NEW.id AND a.enabled IS TRUE
    ) THEN
      RAISE EXCEPTION 'Private messaging encryption rollout is not enabled for this conversation'
        USING ERRCODE='42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.conversation_e2ee_consents x
      WHERE x.conversation_id=NEW.id AND x.user_id=NEW.user1_id)
       OR NOT EXISTS (SELECT 1 FROM public.conversation_e2ee_consents x
      WHERE x.conversation_id=NEW.id AND x.user_id=NEW.user2_id)
       OR NOT EXISTS (SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=NEW.user1_id AND d.status='trusted')
       OR NOT EXISTS (SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=NEW.user2_id AND d.status='trusted')
       OR public.is_blocked_between(NEW.user1_id,NEW.user2_id) THEN
      RAISE EXCEPTION 'Both participants must consent and have trusted devices'
        USING ERRCODE='42501';
    END IF;
    NEW.e2ee_enabled_at := clock_timestamp();
    NEW.e2ee_enabled_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.consent_to_private_conversation_e2ee(p_conversation_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE v_user uuid := auth.uid(); v_user1 uuid; v_user2 uuid; v_enabled boolean;
BEGIN
  IF v_user IS NULL OR p_conversation_id IS NULL THEN
    RAISE EXCEPTION 'Authenticated participant required' USING ERRCODE='42501';
  END IF;
  SELECT c.user1_id,c.user2_id,c.e2ee_enabled INTO v_user1,v_user2,v_enabled
    FROM public.conversations c
   WHERE c.id=p_conversation_id AND COALESCE(c.is_group,false)=false
     AND COALESCE(c.is_note,false)=false
   FOR UPDATE;
  IF NOT FOUND OR v_user NOT IN (v_user1,v_user2) THEN
    RAISE EXCEPTION 'Private conversation unavailable' USING ERRCODE='42501';
  END IF;
  IF public.is_blocked_between(v_user1,v_user2) THEN
    RAISE EXCEPTION 'Private conversation unavailable' USING ERRCODE='42501';
  END IF;
  IF v_enabled THEN RETURN true; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.private_e2ee_rollout_allowlist a
    WHERE a.conversation_id=p_conversation_id AND a.enabled IS TRUE
  ) THEN
    RAISE EXCEPTION 'Private messaging encryption rollout is not enabled for this conversation'
      USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=v_user AND d.status='trusted') THEN
    RAISE EXCEPTION 'Register and approve a trusted device first' USING ERRCODE='42501';
  END IF;
  INSERT INTO public.conversation_e2ee_consents(conversation_id,user_id)
    VALUES(p_conversation_id,v_user) ON CONFLICT(conversation_id,user_id) DO NOTHING;
  IF EXISTS (SELECT 1 FROM public.conversation_e2ee_consents x
      WHERE x.conversation_id=p_conversation_id AND x.user_id=v_user1)
     AND EXISTS (SELECT 1 FROM public.conversation_e2ee_consents x
      WHERE x.conversation_id=p_conversation_id AND x.user_id=v_user2)
     AND EXISTS (SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=v_user1 AND d.status='trusted')
     AND EXISTS (SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=v_user2 AND d.status='trusted') THEN
    UPDATE public.conversations SET e2ee_enabled=true WHERE id=p_conversation_id;
  END IF;
  SELECT c.e2ee_enabled INTO v_enabled FROM public.conversations c WHERE c.id=p_conversation_id;
  RETURN COALESCE(v_enabled,false);
END;
$function$;
REVOKE ALL ON FUNCTION public.consent_to_private_conversation_e2ee(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.consent_to_private_conversation_e2ee(uuid) TO authenticated;

DROP TRIGGER IF EXISTS guard_private_e2ee_conversation ON public.conversations;
CREATE TRIGGER guard_private_e2ee_conversation
BEFORE INSERT OR UPDATE OF e2ee_enabled,user1_id,user2_id,is_group,is_note ON public.conversations
FOR EACH ROW EXECUTE FUNCTION public.guard_private_e2ee_conversation();

COMMIT;
