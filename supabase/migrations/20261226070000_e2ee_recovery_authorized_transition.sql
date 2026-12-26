-- Server-authorized, single-use E2EE recovery with independent device approval.
-- Recovery-kit private material never leaves the client. This migration is feature-branch only.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE IF NOT EXISTS public.e2ee_recovery_authorities (
  account_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  backup_id uuid NOT NULL,
  key_version integer NOT NULL CHECK(key_version>0),
  public_key_jwk jsonb NOT NULL CHECK(
    jsonb_typeof(public_key_jwk)='object' AND public_key_jwk->>'kty'='EC'
    AND public_key_jwk->>'crv'='P-256' AND NOT(public_key_jwk ? 'd')
    AND jsonb_typeof(public_key_jwk->'x')='string' AND jsonb_typeof(public_key_jwk->'y')='string'),
  fingerprint text NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
  registered_by_device_id text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  trust_epoch bigint NOT NULL DEFAULT 1 CHECK(trust_epoch>0),
  FOREIGN KEY(account_id,backup_id) REFERENCES public.e2ee_recovery_backups(account_id,backup_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS public.e2ee_recovery_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  backup_id uuid NOT NULL,
  device_id text NOT NULL CHECK(device_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  ecdh_public_key_jwk jsonb NOT NULL,
  ecdh_fingerprint text NOT NULL CHECK(ecdh_fingerprint ~ '^[a-f0-9]{64}$'),
  signing_public_key_jwk jsonb NOT NULL,
  signing_fingerprint text NOT NULL CHECK(signing_fingerprint ~ '^[a-f0-9]{64}
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account_id,backup_id) REFERENCES public.e2ee_recovery_backups(account_id,backup_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS e2ee_recovery_challenges_account_idx
  ON public.e2ee_recovery_challenges(account_id,created_at DESC);
ALTER TABLE public.e2ee_recovery_authorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_authorities FORCE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges TO service_role;

CREATE OR REPLACE FUNCTION public.e2ee_register_recovery_authority(
 p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,
 p_backup_id uuid,p_key_version integer,p_public_key_jwk jsonb,p_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
   AND d.device_id=p_actor_device_id AND d.status='trusted'
   AND d.signing_fingerprint=p_actor_signing_fingerprint) THEN
   RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_recovery_backups b WHERE b.account_id=p_account_id
   AND b.backup_id=p_backup_id AND b.key_version=p_key_version) THEN
   RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
 END IF;
 IF jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
   OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
   OR p_fingerprint !~ '^[a-f0-9]{64}$' THEN
   RAISE EXCEPTION 'Invalid recovery authority key' USING ERRCODE='22023';
 END IF;
 INSERT INTO public.e2ee_recovery_authorities(account_id,backup_id,key_version,public_key_jwk,
   fingerprint,registered_by_device_id,trust_epoch)
 VALUES(p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,p_actor_device_id,1)
 ON CONFLICT(account_id) DO UPDATE SET backup_id=EXCLUDED.backup_id,
   key_version=EXCLUDED.key_version,public_key_jwk=EXCLUDED.public_key_jwk,
   fingerprint=EXCLUDED.fingerprint,registered_by_device_id=EXCLUDED.registered_by_device_id,
   registered_at=clock_timestamp(),trust_epoch=public.e2ee_recovery_authorities.trust_epoch+1
 WHERE EXCLUDED.key_version>public.e2ee_recovery_authorities.key_version;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery authority version rollback rejected' USING ERRCODE='42501'; END IF;
 RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
 p_account_id uuid,p_backup_id uuid,p_device_id text,p_ecdh_public_key_jwk jsonb,
 p_ecdh_fingerprint text,p_signing_public_key_jwk jsonb,p_signing_fingerprint text,
 p_nonce text,p_expires_at timestamptz
) RETURNS TABLE(challenge_id uuid,nonce text,expires_at timestamptz,recovery_public_key_jwk jsonb,
 recovery_fingerprint text,key_version integer,trust_epoch bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE a public.e2ee_recovery_authorities%ROWTYPE; b public.e2ee_recovery_backups%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
 SELECT * INTO a FROM public.e2ee_recovery_authorities WHERE account_id=p_account_id FOR UPDATE;
 SELECT * INTO b FROM public.e2ee_recovery_backups WHERE account_id=p_account_id
  AND backup_id=p_backup_id FOR SHARE;
 IF a.account_id IS NULL OR b.account_id IS NULL OR a.backup_id<>p_backup_id OR a.key_version<>b.key_version
   OR p_expires_at<=clock_timestamp() OR p_expires_at>clock_timestamp()+interval '2 minutes'
   OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
   OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
   OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
   OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
   OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object' OR p_ecdh_public_key_jwk->>'kty'<>'EC'
   OR p_ecdh_public_key_jwk->>'crv'<>'P-256' OR p_ecdh_public_key_jwk ? 'd'
   OR jsonb_typeof(p_signing_public_key_jwk)<>'object' OR p_signing_public_key_jwk->>'kty'<>'EC'
   OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd' THEN
   RAISE EXCEPTION 'Recovery challenge unavailable' USING ERRCODE='42501';
 END IF;
 IF EXISTS(SELECT 1 FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id)
   THEN RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505'; END IF;
 IF (SELECT count(*) FROM public.e2ee_recovery_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL AND c.expires_at>clock_timestamp())>=5
   THEN RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000'; END IF;
 INSERT INTO public.e2ee_recovery_challenges(account_id,backup_id,device_id,
   ecdh_public_key_jwk,ecdh_fingerprint,signing_public_key_jwk,signing_fingerprint,trust_epoch,nonce,expires_at)
 VALUES(p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
   p_signing_public_key_jwk,p_signing_fingerprint,a.trust_epoch,p_nonce,p_expires_at)
 RETURNING id,public.e2ee_recovery_challenges.nonce,public.e2ee_recovery_challenges.expires_at,
   public.e2ee_recovery_challenges.trust_epoch
 INTO challenge_id,nonce,expires_at,trust_epoch;
 recovery_public_key_jwk:=a.public_key_jwk;
 recovery_fingerprint:=a.fingerprint;
 key_version:=a.key_version;
 RETURN NEXT;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
 p_account_id uuid,p_challenge_id uuid,p_nonce text,p_signature_verified boolean,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE c public.e2ee_recovery_challenges%ROWTYPE; a public.e2ee_recovery_authorities%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 SELECT * INTO c FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id FOR UPDATE;
 IF NOT FOUND OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp()
   OR c.nonce<>p_nonce OR p_signature_verified IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
 END IF;
 SELECT * INTO a FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id AND backup_id=c.backup_id FOR UPDATE;
 IF NOT FOUND OR a.trust_epoch<>c.trust_epoch THEN
   RAISE EXCEPTION 'Recovery authority changed; restart recovery' USING ERRCODE='42501';
 END IF;
 UPDATE public.e2ee_recovery_challenges SET consumed_at=clock_timestamp()
  WHERE id=c.id AND consumed_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery challenge already used' USING ERRCODE='42501'; END IF;
 -- Keep the existing trusted device available to approve this recovered device.
 -- Revocation remains an explicit, separately approved device-management action.
 INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
   signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,key_version,last_seen_at)
 VALUES(p_account_id,c.device_id,c.ecdh_public_key_jwk,c.ecdh_fingerprint,
   c.signing_public_key_jwk,c.signing_fingerprint,1,coalesce(nullif(left(trim(p_label),80),''),'Recovered device'),
   'pending',1,clock_timestamp());
 INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
 VALUES(p_account_id,c.device_id,'recovery_pending',c.ecdh_fingerprint);
 RETURN 'pending';
END; $$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) TO service_role;
COMMIT;
),
  trust_epoch bigint NOT NULL CHECK(trust_epoch>0),
  nonce text NOT NULL UNIQUE CHECK(nonce ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account_id,backup_id) REFERENCES public.e2ee_recovery_backups(account_id,backup_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS e2ee_recovery_challenges_account_idx
  ON public.e2ee_recovery_challenges(account_id,created_at DESC);
ALTER TABLE public.e2ee_recovery_authorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_authorities FORCE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges TO service_role;

CREATE OR REPLACE FUNCTION public.e2ee_register_recovery_authority(
 p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,
 p_backup_id uuid,p_key_version integer,p_public_key_jwk jsonb,p_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
   AND d.device_id=p_actor_device_id AND d.status='trusted'
   AND d.signing_fingerprint=p_actor_signing_fingerprint) THEN
   RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_recovery_backups b WHERE b.account_id=p_account_id
   AND b.backup_id=p_backup_id AND b.key_version=p_key_version) THEN
   RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
 END IF;
 IF jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
   OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
   OR p_fingerprint !~ '^[a-f0-9]{64}$' THEN
   RAISE EXCEPTION 'Invalid recovery authority key' USING ERRCODE='22023';
 END IF;
 INSERT INTO public.e2ee_recovery_authorities(account_id,backup_id,key_version,public_key_jwk,
   fingerprint,registered_by_device_id,trust_epoch)
 VALUES(p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,p_actor_device_id,1)
 ON CONFLICT(account_id) DO UPDATE SET backup_id=EXCLUDED.backup_id,
   key_version=EXCLUDED.key_version,public_key_jwk=EXCLUDED.public_key_jwk,
   fingerprint=EXCLUDED.fingerprint,registered_by_device_id=EXCLUDED.registered_by_device_id,
   registered_at=clock_timestamp(),trust_epoch=public.e2ee_recovery_authorities.trust_epoch+1
 WHERE EXCLUDED.key_version>public.e2ee_recovery_authorities.key_version;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery authority version rollback rejected' USING ERRCODE='42501'; END IF;
 RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
 p_account_id uuid,p_backup_id uuid,p_device_id text,p_ecdh_public_key_jwk jsonb,
 p_ecdh_fingerprint text,p_signing_public_key_jwk jsonb,p_signing_fingerprint text,
 p_nonce text,p_expires_at timestamptz
) RETURNS TABLE(challenge_id uuid,nonce text,expires_at timestamptz,recovery_public_key_jwk jsonb,
 recovery_fingerprint text,key_version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE a public.e2ee_recovery_authorities%ROWTYPE; b public.e2ee_recovery_backups%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
 SELECT * INTO a FROM public.e2ee_recovery_authorities WHERE account_id=p_account_id FOR UPDATE;
 SELECT * INTO b FROM public.e2ee_recovery_backups WHERE account_id=p_account_id
  AND backup_id=p_backup_id FOR SHARE;
 IF a.account_id IS NULL OR b.account_id IS NULL OR a.backup_id<>p_backup_id OR a.key_version<>b.key_version
   OR p_expires_at<=clock_timestamp() OR p_expires_at>clock_timestamp()+interval '2 minutes'
   OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
   OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
   OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
   OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
   OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object' OR p_ecdh_public_key_jwk->>'kty'<>'EC'
   OR p_ecdh_public_key_jwk->>'crv'<>'P-256' OR p_ecdh_public_key_jwk ? 'd'
   OR jsonb_typeof(p_signing_public_key_jwk)<>'object' OR p_signing_public_key_jwk->>'kty'<>'EC'
   OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd' THEN
   RAISE EXCEPTION 'Recovery challenge unavailable' USING ERRCODE='42501';
 END IF;
 IF EXISTS(SELECT 1 FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id)
   THEN RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505'; END IF;
 IF (SELECT count(*) FROM public.e2ee_recovery_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL AND c.expires_at>clock_timestamp())>=5
   THEN RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000'; END IF;
 RETURN QUERY INSERT INTO public.e2ee_recovery_challenges(account_id,backup_id,device_id,
   ecdh_public_key_jwk,ecdh_fingerprint,signing_public_key_jwk,signing_fingerprint,nonce,expires_at)
 VALUES(p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
   p_signing_public_key_jwk,p_signing_fingerprint,p_nonce,p_expires_at)
 RETURNING id,e2ee_recovery_challenges.nonce,e2ee_recovery_challenges.expires_at,
   a.public_key_jwk,a.fingerprint,a.key_version;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
 p_account_id uuid,p_challenge_id uuid,p_nonce text,p_signature_verified boolean,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE c public.e2ee_recovery_challenges%ROWTYPE; v_fp text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 SELECT * INTO c FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id FOR UPDATE;
 IF NOT FOUND OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp()
   OR c.nonce<>p_nonce OR p_signature_verified IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
 END IF;
 PERFORM 1 FROM public.e2ee_recovery_authorities a
  WHERE a.account_id=p_account_id AND a.backup_id=c.backup_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery authority unavailable' USING ERRCODE='42501'; END IF;
 UPDATE public.e2ee_recovery_challenges SET consumed_at=clock_timestamp()
  WHERE id=c.id AND consumed_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery challenge already used' USING ERRCODE='42501'; END IF;
 UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
  WHERE account_id=p_account_id AND status IN ('trusted','pending');
 INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
   signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,key_version,last_seen_at)
 VALUES(p_account_id,c.device_id,c.ecdh_public_key_jwk,c.ecdh_fingerprint,
   c.signing_public_key_jwk,c.signing_fingerprint,1,coalesce(nullif(left(trim(p_label),80),''),'Recovered device'),
   'pending',1,clock_timestamp());
 INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
 VALUES(p_account_id,c.device_id,'recovery_pending',c.ecdh_fingerprint);
 RETURN 'pending';
END; $$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) TO service_role;
COMMIT;
),
  trust_epoch bigint NOT NULL CHECK(trust_epoch>0),
  nonce text NOT NULL UNIQUE CHECK(nonce ~ '^[A-Za-z0-9_-]{43}
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account_id,backup_id) REFERENCES public.e2ee_recovery_backups(account_id,backup_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS e2ee_recovery_challenges_account_idx
  ON public.e2ee_recovery_challenges(account_id,created_at DESC);
ALTER TABLE public.e2ee_recovery_authorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_authorities FORCE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges TO service_role;

CREATE OR REPLACE FUNCTION public.e2ee_register_recovery_authority(
 p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,
 p_backup_id uuid,p_key_version integer,p_public_key_jwk jsonb,p_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
   AND d.device_id=p_actor_device_id AND d.status='trusted'
   AND d.signing_fingerprint=p_actor_signing_fingerprint) THEN
   RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_recovery_backups b WHERE b.account_id=p_account_id
   AND b.backup_id=p_backup_id AND b.key_version=p_key_version) THEN
   RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
 END IF;
 IF jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
   OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
   OR p_fingerprint !~ '^[a-f0-9]{64}$' THEN
   RAISE EXCEPTION 'Invalid recovery authority key' USING ERRCODE='22023';
 END IF;
 INSERT INTO public.e2ee_recovery_authorities(account_id,backup_id,key_version,public_key_jwk,
   fingerprint,registered_by_device_id,trust_epoch)
 VALUES(p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,p_actor_device_id,1)
 ON CONFLICT(account_id) DO UPDATE SET backup_id=EXCLUDED.backup_id,
   key_version=EXCLUDED.key_version,public_key_jwk=EXCLUDED.public_key_jwk,
   fingerprint=EXCLUDED.fingerprint,registered_by_device_id=EXCLUDED.registered_by_device_id,
   registered_at=clock_timestamp(),trust_epoch=public.e2ee_recovery_authorities.trust_epoch+1
 WHERE EXCLUDED.key_version>public.e2ee_recovery_authorities.key_version;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery authority version rollback rejected' USING ERRCODE='42501'; END IF;
 RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
 p_account_id uuid,p_backup_id uuid,p_device_id text,p_ecdh_public_key_jwk jsonb,
 p_ecdh_fingerprint text,p_signing_public_key_jwk jsonb,p_signing_fingerprint text,
 p_nonce text,p_expires_at timestamptz
) RETURNS TABLE(challenge_id uuid,nonce text,expires_at timestamptz,recovery_public_key_jwk jsonb,
 recovery_fingerprint text,key_version integer,trust_epoch bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE a public.e2ee_recovery_authorities%ROWTYPE; b public.e2ee_recovery_backups%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
 SELECT * INTO a FROM public.e2ee_recovery_authorities WHERE account_id=p_account_id FOR UPDATE;
 SELECT * INTO b FROM public.e2ee_recovery_backups WHERE account_id=p_account_id
  AND backup_id=p_backup_id FOR SHARE;
 IF a.account_id IS NULL OR b.account_id IS NULL OR a.backup_id<>p_backup_id OR a.key_version<>b.key_version
   OR p_expires_at<=clock_timestamp() OR p_expires_at>clock_timestamp()+interval '2 minutes'
   OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
   OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
   OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
   OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
   OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object' OR p_ecdh_public_key_jwk->>'kty'<>'EC'
   OR p_ecdh_public_key_jwk->>'crv'<>'P-256' OR p_ecdh_public_key_jwk ? 'd'
   OR jsonb_typeof(p_signing_public_key_jwk)<>'object' OR p_signing_public_key_jwk->>'kty'<>'EC'
   OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd' THEN
   RAISE EXCEPTION 'Recovery challenge unavailable' USING ERRCODE='42501';
 END IF;
 IF EXISTS(SELECT 1 FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id)
   THEN RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505'; END IF;
 IF (SELECT count(*) FROM public.e2ee_recovery_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL AND c.expires_at>clock_timestamp())>=5
   THEN RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000'; END IF;
 RETURN QUERY INSERT INTO public.e2ee_recovery_challenges(account_id,backup_id,device_id,
   ecdh_public_key_jwk,ecdh_fingerprint,signing_public_key_jwk,signing_fingerprint,trust_epoch,nonce,expires_at)
 VALUES(p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
   p_signing_public_key_jwk,p_signing_fingerprint,a.trust_epoch,p_nonce,p_expires_at)
 RETURNING id,e2ee_recovery_challenges.nonce,e2ee_recovery_challenges.expires_at,
   a.public_key_jwk,a.fingerprint,a.key_version,e2ee_recovery_challenges.trust_epoch;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
 p_account_id uuid,p_challenge_id uuid,p_nonce text,p_signature_verified boolean,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE c public.e2ee_recovery_challenges%ROWTYPE; a public.e2ee_recovery_authorities%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 SELECT * INTO c FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id FOR UPDATE;
 IF NOT FOUND OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp()
   OR c.nonce<>p_nonce OR p_signature_verified IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
 END IF;
 SELECT * INTO a FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id AND backup_id=c.backup_id FOR UPDATE;
 IF NOT FOUND OR a.trust_epoch<>c.trust_epoch THEN
   RAISE EXCEPTION 'Recovery authority changed; restart recovery' USING ERRCODE='42501';
 END IF;
 UPDATE public.e2ee_recovery_challenges SET consumed_at=clock_timestamp()
  WHERE id=c.id AND consumed_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery challenge already used' USING ERRCODE='42501'; END IF;
 -- Keep the existing trusted device available to approve this recovered device.
 -- Revocation remains an explicit, separately approved device-management action.
 INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
   signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,key_version,last_seen_at)
 VALUES(p_account_id,c.device_id,c.ecdh_public_key_jwk,c.ecdh_fingerprint,
   c.signing_public_key_jwk,c.signing_fingerprint,1,coalesce(nullif(left(trim(p_label),80),''),'Recovered device'),
   'pending',1,clock_timestamp());
 INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
 VALUES(p_account_id,c.device_id,'recovery_pending',c.ecdh_fingerprint);
 RETURN 'pending';
END; $$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) TO service_role;
COMMIT;
),
  trust_epoch bigint NOT NULL CHECK(trust_epoch>0),
  nonce text NOT NULL UNIQUE CHECK(nonce ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account_id,backup_id) REFERENCES public.e2ee_recovery_backups(account_id,backup_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS e2ee_recovery_challenges_account_idx
  ON public.e2ee_recovery_challenges(account_id,created_at DESC);
ALTER TABLE public.e2ee_recovery_authorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_authorities FORCE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges TO service_role;

CREATE OR REPLACE FUNCTION public.e2ee_register_recovery_authority(
 p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,
 p_backup_id uuid,p_key_version integer,p_public_key_jwk jsonb,p_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
   AND d.device_id=p_actor_device_id AND d.status='trusted'
   AND d.signing_fingerprint=p_actor_signing_fingerprint) THEN
   RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_recovery_backups b WHERE b.account_id=p_account_id
   AND b.backup_id=p_backup_id AND b.key_version=p_key_version) THEN
   RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
 END IF;
 IF jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
   OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
   OR p_fingerprint !~ '^[a-f0-9]{64}$' THEN
   RAISE EXCEPTION 'Invalid recovery authority key' USING ERRCODE='22023';
 END IF;
 INSERT INTO public.e2ee_recovery_authorities(account_id,backup_id,key_version,public_key_jwk,
   fingerprint,registered_by_device_id,trust_epoch)
 VALUES(p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,p_actor_device_id,1)
 ON CONFLICT(account_id) DO UPDATE SET backup_id=EXCLUDED.backup_id,
   key_version=EXCLUDED.key_version,public_key_jwk=EXCLUDED.public_key_jwk,
   fingerprint=EXCLUDED.fingerprint,registered_by_device_id=EXCLUDED.registered_by_device_id,
   registered_at=clock_timestamp(),trust_epoch=public.e2ee_recovery_authorities.trust_epoch+1
 WHERE EXCLUDED.key_version>public.e2ee_recovery_authorities.key_version;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery authority version rollback rejected' USING ERRCODE='42501'; END IF;
 RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
 p_account_id uuid,p_backup_id uuid,p_device_id text,p_ecdh_public_key_jwk jsonb,
 p_ecdh_fingerprint text,p_signing_public_key_jwk jsonb,p_signing_fingerprint text,
 p_nonce text,p_expires_at timestamptz
) RETURNS TABLE(challenge_id uuid,nonce text,expires_at timestamptz,recovery_public_key_jwk jsonb,
 recovery_fingerprint text,key_version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE a public.e2ee_recovery_authorities%ROWTYPE; b public.e2ee_recovery_backups%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
 SELECT * INTO a FROM public.e2ee_recovery_authorities WHERE account_id=p_account_id FOR UPDATE;
 SELECT * INTO b FROM public.e2ee_recovery_backups WHERE account_id=p_account_id
  AND backup_id=p_backup_id FOR SHARE;
 IF a.account_id IS NULL OR b.account_id IS NULL OR a.backup_id<>p_backup_id OR a.key_version<>b.key_version
   OR p_expires_at<=clock_timestamp() OR p_expires_at>clock_timestamp()+interval '2 minutes'
   OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
   OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
   OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
   OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
   OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object' OR p_ecdh_public_key_jwk->>'kty'<>'EC'
   OR p_ecdh_public_key_jwk->>'crv'<>'P-256' OR p_ecdh_public_key_jwk ? 'd'
   OR jsonb_typeof(p_signing_public_key_jwk)<>'object' OR p_signing_public_key_jwk->>'kty'<>'EC'
   OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd' THEN
   RAISE EXCEPTION 'Recovery challenge unavailable' USING ERRCODE='42501';
 END IF;
 IF EXISTS(SELECT 1 FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id)
   THEN RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505'; END IF;
 IF (SELECT count(*) FROM public.e2ee_recovery_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL AND c.expires_at>clock_timestamp())>=5
   THEN RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000'; END IF;
 RETURN QUERY INSERT INTO public.e2ee_recovery_challenges(account_id,backup_id,device_id,
   ecdh_public_key_jwk,ecdh_fingerprint,signing_public_key_jwk,signing_fingerprint,nonce,expires_at)
 VALUES(p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
   p_signing_public_key_jwk,p_signing_fingerprint,p_nonce,p_expires_at)
 RETURNING id,e2ee_recovery_challenges.nonce,e2ee_recovery_challenges.expires_at,
   a.public_key_jwk,a.fingerprint,a.key_version;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
 p_account_id uuid,p_challenge_id uuid,p_nonce text,p_signature_verified boolean,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE c public.e2ee_recovery_challenges%ROWTYPE; v_fp text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 SELECT * INTO c FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id FOR UPDATE;
 IF NOT FOUND OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp()
   OR c.nonce<>p_nonce OR p_signature_verified IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
 END IF;
 PERFORM 1 FROM public.e2ee_recovery_authorities a
  WHERE a.account_id=p_account_id AND a.backup_id=c.backup_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery authority unavailable' USING ERRCODE='42501'; END IF;
 UPDATE public.e2ee_recovery_challenges SET consumed_at=clock_timestamp()
  WHERE id=c.id AND consumed_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery challenge already used' USING ERRCODE='42501'; END IF;
 UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
  WHERE account_id=p_account_id AND status IN ('trusted','pending');
 INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
   signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,key_version,last_seen_at)
 VALUES(p_account_id,c.device_id,c.ecdh_public_key_jwk,c.ecdh_fingerprint,
   c.signing_public_key_jwk,c.signing_fingerprint,1,coalesce(nullif(left(trim(p_label),80),''),'Recovered device'),
   'pending',1,clock_timestamp());
 INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
 VALUES(p_account_id,c.device_id,'recovery_pending',c.ecdh_fingerprint);
 RETURN 'pending';
END; $$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) TO service_role;
COMMIT;
),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account_id,backup_id) REFERENCES public.e2ee_recovery_backups(account_id,backup_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS e2ee_recovery_challenges_account_idx
  ON public.e2ee_recovery_challenges(account_id,created_at DESC);
ALTER TABLE public.e2ee_recovery_authorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_authorities FORCE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges TO service_role;

CREATE OR REPLACE FUNCTION public.e2ee_register_recovery_authority(
 p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,
 p_backup_id uuid,p_key_version integer,p_public_key_jwk jsonb,p_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
   AND d.device_id=p_actor_device_id AND d.status='trusted'
   AND d.signing_fingerprint=p_actor_signing_fingerprint) THEN
   RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_recovery_backups b WHERE b.account_id=p_account_id
   AND b.backup_id=p_backup_id AND b.key_version=p_key_version) THEN
   RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
 END IF;
 IF jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
   OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
   OR p_fingerprint !~ '^[a-f0-9]{64}$' THEN
   RAISE EXCEPTION 'Invalid recovery authority key' USING ERRCODE='22023';
 END IF;
 INSERT INTO public.e2ee_recovery_authorities(account_id,backup_id,key_version,public_key_jwk,
   fingerprint,registered_by_device_id,trust_epoch)
 VALUES(p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,p_actor_device_id,1)
 ON CONFLICT(account_id) DO UPDATE SET backup_id=EXCLUDED.backup_id,
   key_version=EXCLUDED.key_version,public_key_jwk=EXCLUDED.public_key_jwk,
   fingerprint=EXCLUDED.fingerprint,registered_by_device_id=EXCLUDED.registered_by_device_id,
   registered_at=clock_timestamp(),trust_epoch=public.e2ee_recovery_authorities.trust_epoch+1
 WHERE EXCLUDED.key_version>public.e2ee_recovery_authorities.key_version;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery authority version rollback rejected' USING ERRCODE='42501'; END IF;
 RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
 p_account_id uuid,p_backup_id uuid,p_device_id text,p_ecdh_public_key_jwk jsonb,
 p_ecdh_fingerprint text,p_signing_public_key_jwk jsonb,p_signing_fingerprint text,
 p_nonce text,p_expires_at timestamptz
) RETURNS TABLE(challenge_id uuid,nonce text,expires_at timestamptz,recovery_public_key_jwk jsonb,
 recovery_fingerprint text,key_version integer,trust_epoch bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE a public.e2ee_recovery_authorities%ROWTYPE; b public.e2ee_recovery_backups%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
 SELECT * INTO a FROM public.e2ee_recovery_authorities WHERE account_id=p_account_id FOR UPDATE;
 SELECT * INTO b FROM public.e2ee_recovery_backups WHERE account_id=p_account_id
  AND backup_id=p_backup_id FOR SHARE;
 IF a.account_id IS NULL OR b.account_id IS NULL OR a.backup_id<>p_backup_id OR a.key_version<>b.key_version
   OR p_expires_at<=clock_timestamp() OR p_expires_at>clock_timestamp()+interval '2 minutes'
   OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
   OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
   OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
   OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
   OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object' OR p_ecdh_public_key_jwk->>'kty'<>'EC'
   OR p_ecdh_public_key_jwk->>'crv'<>'P-256' OR p_ecdh_public_key_jwk ? 'd'
   OR jsonb_typeof(p_signing_public_key_jwk)<>'object' OR p_signing_public_key_jwk->>'kty'<>'EC'
   OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd' THEN
   RAISE EXCEPTION 'Recovery challenge unavailable' USING ERRCODE='42501';
 END IF;
 IF EXISTS(SELECT 1 FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id)
   THEN RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505'; END IF;
 IF (SELECT count(*) FROM public.e2ee_recovery_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL AND c.expires_at>clock_timestamp())>=5
   THEN RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000'; END IF;
 RETURN QUERY INSERT INTO public.e2ee_recovery_challenges(account_id,backup_id,device_id,
   ecdh_public_key_jwk,ecdh_fingerprint,signing_public_key_jwk,signing_fingerprint,trust_epoch,nonce,expires_at)
 VALUES(p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
   p_signing_public_key_jwk,p_signing_fingerprint,a.trust_epoch,p_nonce,p_expires_at)
 RETURNING id,e2ee_recovery_challenges.nonce,e2ee_recovery_challenges.expires_at,
   a.public_key_jwk,a.fingerprint,a.key_version,e2ee_recovery_challenges.trust_epoch;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
 p_account_id uuid,p_challenge_id uuid,p_nonce text,p_signature_verified boolean,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE c public.e2ee_recovery_challenges%ROWTYPE; a public.e2ee_recovery_authorities%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 SELECT * INTO c FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id FOR UPDATE;
 IF NOT FOUND OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp()
   OR c.nonce<>p_nonce OR p_signature_verified IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
 END IF;
 SELECT * INTO a FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id AND backup_id=c.backup_id FOR UPDATE;
 IF NOT FOUND OR a.trust_epoch<>c.trust_epoch THEN
   RAISE EXCEPTION 'Recovery authority changed; restart recovery' USING ERRCODE='42501';
 END IF;
 UPDATE public.e2ee_recovery_challenges SET consumed_at=clock_timestamp()
  WHERE id=c.id AND consumed_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery challenge already used' USING ERRCODE='42501'; END IF;
 -- Keep the existing trusted device available to approve this recovered device.
 -- Revocation remains an explicit, separately approved device-management action.
 INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
   signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,key_version,last_seen_at)
 VALUES(p_account_id,c.device_id,c.ecdh_public_key_jwk,c.ecdh_fingerprint,
   c.signing_public_key_jwk,c.signing_fingerprint,1,coalesce(nullif(left(trim(p_label),80),''),'Recovered device'),
   'pending',1,clock_timestamp());
 INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
 VALUES(p_account_id,c.device_id,'recovery_pending',c.ecdh_fingerprint);
 RETURN 'pending';
END; $$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) TO service_role;
COMMIT;
),
  trust_epoch bigint NOT NULL CHECK(trust_epoch>0),
  nonce text NOT NULL UNIQUE CHECK(nonce ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account_id,backup_id) REFERENCES public.e2ee_recovery_backups(account_id,backup_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS e2ee_recovery_challenges_account_idx
  ON public.e2ee_recovery_challenges(account_id,created_at DESC);
ALTER TABLE public.e2ee_recovery_authorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_authorities FORCE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges TO service_role;

CREATE OR REPLACE FUNCTION public.e2ee_register_recovery_authority(
 p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,
 p_backup_id uuid,p_key_version integer,p_public_key_jwk jsonb,p_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
   AND d.device_id=p_actor_device_id AND d.status='trusted'
   AND d.signing_fingerprint=p_actor_signing_fingerprint) THEN
   RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.e2ee_recovery_backups b WHERE b.account_id=p_account_id
   AND b.backup_id=p_backup_id AND b.key_version=p_key_version) THEN
   RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
 END IF;
 IF jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
   OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
   OR p_fingerprint !~ '^[a-f0-9]{64}$' THEN
   RAISE EXCEPTION 'Invalid recovery authority key' USING ERRCODE='22023';
 END IF;
 INSERT INTO public.e2ee_recovery_authorities(account_id,backup_id,key_version,public_key_jwk,
   fingerprint,registered_by_device_id,trust_epoch)
 VALUES(p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,p_actor_device_id,1)
 ON CONFLICT(account_id) DO UPDATE SET backup_id=EXCLUDED.backup_id,
   key_version=EXCLUDED.key_version,public_key_jwk=EXCLUDED.public_key_jwk,
   fingerprint=EXCLUDED.fingerprint,registered_by_device_id=EXCLUDED.registered_by_device_id,
   registered_at=clock_timestamp(),trust_epoch=public.e2ee_recovery_authorities.trust_epoch+1
 WHERE EXCLUDED.key_version>public.e2ee_recovery_authorities.key_version;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery authority version rollback rejected' USING ERRCODE='42501'; END IF;
 RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
 p_account_id uuid,p_backup_id uuid,p_device_id text,p_ecdh_public_key_jwk jsonb,
 p_ecdh_fingerprint text,p_signing_public_key_jwk jsonb,p_signing_fingerprint text,
 p_nonce text,p_expires_at timestamptz
) RETURNS TABLE(challenge_id uuid,nonce text,expires_at timestamptz,recovery_public_key_jwk jsonb,
 recovery_fingerprint text,key_version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE a public.e2ee_recovery_authorities%ROWTYPE; b public.e2ee_recovery_backups%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
 SELECT * INTO a FROM public.e2ee_recovery_authorities WHERE account_id=p_account_id FOR UPDATE;
 SELECT * INTO b FROM public.e2ee_recovery_backups WHERE account_id=p_account_id
  AND backup_id=p_backup_id FOR SHARE;
 IF a.account_id IS NULL OR b.account_id IS NULL OR a.backup_id<>p_backup_id OR a.key_version<>b.key_version
   OR p_expires_at<=clock_timestamp() OR p_expires_at>clock_timestamp()+interval '2 minutes'
   OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
   OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
   OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
   OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
   OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object' OR p_ecdh_public_key_jwk->>'kty'<>'EC'
   OR p_ecdh_public_key_jwk->>'crv'<>'P-256' OR p_ecdh_public_key_jwk ? 'd'
   OR jsonb_typeof(p_signing_public_key_jwk)<>'object' OR p_signing_public_key_jwk->>'kty'<>'EC'
   OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd' THEN
   RAISE EXCEPTION 'Recovery challenge unavailable' USING ERRCODE='42501';
 END IF;
 IF EXISTS(SELECT 1 FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id)
   THEN RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505'; END IF;
 IF (SELECT count(*) FROM public.e2ee_recovery_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL AND c.expires_at>clock_timestamp())>=5
   THEN RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000'; END IF;
 RETURN QUERY INSERT INTO public.e2ee_recovery_challenges(account_id,backup_id,device_id,
   ecdh_public_key_jwk,ecdh_fingerprint,signing_public_key_jwk,signing_fingerprint,nonce,expires_at)
 VALUES(p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
   p_signing_public_key_jwk,p_signing_fingerprint,p_nonce,p_expires_at)
 RETURNING id,e2ee_recovery_challenges.nonce,e2ee_recovery_challenges.expires_at,
   a.public_key_jwk,a.fingerprint,a.key_version;
END; $$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
 p_account_id uuid,p_challenge_id uuid,p_nonce text,p_signature_verified boolean,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $$
DECLARE c public.e2ee_recovery_challenges%ROWTYPE; v_fp text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
 SELECT * INTO c FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id FOR UPDATE;
 IF NOT FOUND OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp()
   OR c.nonce<>p_nonce OR p_signature_verified IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
 END IF;
 PERFORM 1 FROM public.e2ee_recovery_authorities a
  WHERE a.account_id=p_account_id AND a.backup_id=c.backup_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery authority unavailable' USING ERRCODE='42501'; END IF;
 UPDATE public.e2ee_recovery_challenges SET consumed_at=clock_timestamp()
  WHERE id=c.id AND consumed_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Recovery challenge already used' USING ERRCODE='42501'; END IF;
 UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
  WHERE account_id=p_account_id AND status IN ('trusted','pending');
 INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
   signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,key_version,last_seen_at)
 VALUES(p_account_id,c.device_id,c.ecdh_public_key_jwk,c.ecdh_fingerprint,
   c.signing_public_key_jwk,c.signing_fingerprint,1,coalesce(nullif(left(trim(p_label),80),''),'Recovered device'),
   'pending',1,clock_timestamp());
 INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
 VALUES(p_account_id,c.device_id,'recovery_pending',c.ecdh_fingerprint);
 RETURN 'pending';
END; $$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text),
 public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz),
 public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text) TO service_role;
COMMIT;
