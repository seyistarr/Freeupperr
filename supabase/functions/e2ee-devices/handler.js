import { verifyDeviceSigningProof, fingerprintSigningPublicKey } from "../../../chat-private-device-signing.js";
const ORIGINS = new Set(["https://freeupper.com", "https://www.freeupper.com"]);
const HEADERS = { "Content-Type":"application/json", "Cache-Control":"private, no-store",
  "X-Content-Type-Options":"nosniff", "Vary":"Authorization, Origin" };
const enc = new TextEncoder();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE = /^[A-Za-z0-9_-]{16,128}$/;
const FP = /^[a-f0-9]{64}$/;
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
function json(status, body, cors={}) {
  return new Response(JSON.stringify(body), {status,headers:{...HEADERS,...cors}});
}
function corsFor(req) {
  const origin=req.headers.get("Origin")||"";
  return ORIGINS.has(origin)?{"Access-Control-Allow-Origin":origin,
    "Access-Control-Allow-Methods":"POST, OPTIONS",
    "Access-Control-Allow-Headers":"authorization, apikey, content-type",
    "Vary":"Origin, Authorization"}:{};
}
function publicJwk(value) {
  return value && value.kty==="EC" && value.crv==="P-256" &&
    typeof value.x==="string" && typeof value.y==="string" && !("d" in value) &&
    /^[A-Za-z0-9_-]{43}$/.test(value.x) && /^[A-Za-z0-9_-]{43}$/.test(value.y);
}
// One batch of group epoch-key wraps: 1..500 items of
// {accountId, deviceId, keyVersion, fingerprint,
//  wrappedKey:{ephemeralPublicKey, salt, nonce, wrappedKey}}.
// The database RPC re-validates all of this and that each target is a
// current member's trusted device; this check only rejects malformed
// batches before the RPC.
const GROUP_WRAP_ENVELOPE_KEYS = ["ephemeralPublicKey","salt","nonce","wrappedKey"];
function validGroupWraps(wraps) {
  if(!Array.isArray(wraps)||wraps.length<1||wraps.length>500)return false;
  const seen=new Set();
  for(const wrap of wraps) {
    if(!wrap||typeof wrap!=="object"||Array.isArray(wrap))return false;
    const {accountId,deviceId,keyVersion,fingerprint,wrappedKey}=wrap;
    if(!UUID.test(accountId||"")||!DEVICE.test(deviceId||"")||
       !Number.isSafeInteger(keyVersion)||keyVersion<1||keyVersion>2147483647||
       !FP.test(fingerprint||"")||
       !wrappedKey||typeof wrappedKey!=="object"||Array.isArray(wrappedKey))
      return false;
    const keys=Object.keys(wrappedKey);
    if(keys.length!==GROUP_WRAP_ENVELOPE_KEYS.length||
       !GROUP_WRAP_ENVELOPE_KEYS.every(key=>key in wrappedKey))return false;
    if(!publicJwk(wrappedKey.ephemeralPublicKey)||
       ![wrappedKey.salt,wrappedKey.nonce,wrappedKey.wrappedKey].every(value=>
         typeof value==="string"&&/^[A-Za-z0-9_-]{8,255}$/.test(value)))
      return false;
    const target=accountId.toLowerCase()+":"+deviceId;
    if(seen.has(target))return false;
    seen.add(target);
  }
  return true;
}
// One batch of 1:1 history-sync wraps: 1..500 items of
// {messageId, accountId, deviceId, keyVersion, fingerprint,
//  wrappedKey:{ephemeralPublicKey, salt, nonce, wrappedKey}}.
// Same envelope shape as group wraps plus the message id; the database
// RPC re-validates participant/trusted-device/message rules.
function validHistoryWraps(wraps) {
  if(!Array.isArray(wraps)||wraps.length<1||wraps.length>500)return false;
  const seen=new Set();
  for(const wrap of wraps) {
    if(!wrap||typeof wrap!=="object"||Array.isArray(wrap))return false;
    const {messageId,accountId,deviceId,keyVersion,fingerprint,wrappedKey}=wrap;
    if(!UUID.test(messageId||"")||!UUID.test(accountId||"")||
       !DEVICE.test(deviceId||"")||
       !Number.isSafeInteger(keyVersion)||keyVersion<1||keyVersion>2147483647||
       !FP.test(fingerprint||"")||
       !wrappedKey||typeof wrappedKey!=="object"||Array.isArray(wrappedKey))
      return false;
    const keys=Object.keys(wrappedKey);
    if(keys.length!==GROUP_WRAP_ENVELOPE_KEYS.length||
       !GROUP_WRAP_ENVELOPE_KEYS.every(key=>key in wrappedKey))return false;
    if(!publicJwk(wrappedKey.ephemeralPublicKey)||
       ![wrappedKey.salt,wrappedKey.nonce,wrappedKey.wrappedKey].every(value=>
         typeof value==="string"&&/^[A-Za-z0-9_-]{8,255}$/.test(value)))
      return false;
    const target=messageId.toLowerCase()+":"+accountId.toLowerCase()+":"+deviceId;
    if(seen.has(target))return false;
    seen.add(target);
  }
  return true;
}
async function fingerprint(jwk) {
  const canonical=JSON.stringify({crv:jwk.crv,kty:jwk.kty,x:jwk.x,y:jwk.y});
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(canonical))),
    b=>b.toString(16).padStart(2,"0")).join("");
}
function equalBytes(a,b) {
  if(a.length!==b.length)return false;
  let diff=0;for(let i=0;i<a.length;i++)diff|=a[i]^b[i];return diff===0;
}
async function verifyProof(row, proof) {
  if(typeof proof!=="string"||! /^[A-Za-z0-9_-]{43}$/.test(proof))return false;
  const privateKey=await crypto.subtle.importKey("jwk",row.server_private_jwk,
    {name:"ECDH",namedCurve:"P-256"},false,["deriveBits"]);
  const publicKey=await crypto.subtle.importKey("jwk",row.candidate_public_jwk,
    {name:"ECDH",namedCurve:"P-256"},false,[]);
  const shared=await crypto.subtle.deriveBits({name:"ECDH",public:publicKey},privateKey,256);
  const salt=await crypto.subtle.digest("SHA-256",enc.encode(row.nonce));
  const material=await crypto.subtle.importKey("raw",shared,"HKDF",false,["deriveKey"]);
  const key=await crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt,
    info:enc.encode("freeupper-device-possession-v1|"+row.account_id+"|"+row.device_id+"|"+row.id)},
    material,{name:"HMAC",hash:"SHA-256",length:256},false,["sign"]);
  const payload=enc.encode(["freeupper-device-proof-v1",row.id,row.account_id,row.device_id,
    row.nonce,String(new Date(row.expires_at).getTime())].join("|"));
  const expected=new Uint8Array(await crypto.subtle.sign("HMAC",key,payload));
  const normalized=proof.replaceAll("-","+").replaceAll("_","/")+"=";
  const supplied=Uint8Array.from(atob(normalized),c=>c.charCodeAt(0));
  return equalBytes(expected,supplied);
}
async function makeChallenge(db,{accountId,action,deviceId,targetDeviceId,candidateJwk,candidateSigningJwk}) {
  const pair=await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},true,["deriveBits"]);
  const serverPrivate=await crypto.subtle.exportKey("jwk",pair.privateKey);
  const serverPublic=await crypto.subtle.exportKey("jwk",pair.publicKey);
  const nonce=b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt=new Date(Date.now()+90_000);
  // The database RPC serializes creation per account and enforces the
  // outstanding-challenge cap atomically (including concurrent requests).
  const signingFingerprint=await fingerprintSigningPublicKey(candidateSigningJwk);
  const {data,error}=await db.rpc("e2ee_create_device_signing_challenge",{
    p_account_id:accountId,p_action:action,p_device_id:deviceId,
    p_target_device_id:targetDeviceId||null,p_nonce:nonce,
    p_server_private_jwk:serverPrivate,p_server_public_jwk:serverPublic,
    p_candidate_public_key_jwk:candidateJwk,p_candidate_fingerprint:await fingerprint(candidateJwk),
    p_candidate_signing_public_key_jwk:candidateSigningJwk,p_candidate_signing_fingerprint:signingFingerprint,
    p_expires_at:expiresAt.toISOString()
  });
  const row=Array.isArray(data)?data[0]:data;
  if(error||!row)throw new Error("challenge unavailable");
  const dataRow=row;
  return {challengeId:dataRow.id,accountId:dataRow.account_id,deviceId:dataRow.device_id,
    operation:dataRow.action,targetDeviceId:dataRow.target_device_id||"",nonce:dataRow.nonce,
    ecdhFingerprint:dataRow.candidate_fingerprint,signingFingerprint:dataRow.signing_fingerprint,
    expiresAt:new Date(dataRow.expires_at).getTime(),serverPublicKeyJwk:dataRow.server_public_jwk};
}
async function consumeChallenges(db,accountId,challengeIds) {
  if(!Array.isArray(challengeIds)||challengeIds.length<1||challengeIds.length>2||
     challengeIds.some(id=>typeof id!=="string"||!UUID.test(id))||
     new Set(challengeIds).size!==challengeIds.length)
    throw new Error("challenge unavailable");
  // One database transaction consumes the entire proof set or none of it.
  const {data,error}=await db.rpc("e2ee_consume_device_challenges",{
    p_account_id:accountId,p_challenge_ids:challengeIds
  });
  if(error||!Array.isArray(data)||data.length!==challengeIds.length||
     data.some((row,index)=>row.id!==challengeIds[index]||
       new Date(row.expires_at).getTime()<=Date.now()))
    throw new Error("challenge unavailable");
  return data;
}
export function createE2EEDevicesHandler({createClient, env, logger = console}) {
  return async function handleE2EEDevices(req) {
  const cors=corsFor(req);
  if(req.method==="OPTIONS")return new Response(null,{status:204,headers:cors});
  if(req.method!=="POST")return json(405,{error:"Method not allowed"},cors);
  const bearer=/^Bearer ([^\s]+)$/i.exec(req.headers.get("Authorization")||"")?.[1];
  if(!bearer)return json(401,{error:"Authentication required"},cors);
  const endpoint=env.get("SUPABASE_URL"),anon=env.get("SUPABASE_ANON_KEY"),
    service=env.get("SUPABASE_SERVICE_ROLE_KEY");
  if(!endpoint||!anon||!service||anon===service)return json(503,{error:"Device security unavailable"},cors);
  try {
    const auth=createClient(endpoint,anon,{auth:{persistSession:false,autoRefreshToken:false}});
    const db=createClient(endpoint,service,{auth:{persistSession:false,autoRefreshToken:false}});
    const {data:identity,error:authError}=await auth.auth.getUser(bearer);
    if(authError||!identity?.user?.id||identity.user.is_anonymous===true)
      return json(401,{error:"Authentication required"},cors);
    const accountId=identity.user.id;
    const verifiedAccount=!!(identity.user.email_confirmed_at||identity.user.phone_confirmed_at);
    // Default E2EE (phase 1): invisible provisioning and reads must work
    // mid-session, so registration, conversation device lookup, device list,
    // audit and backup reads need only an authenticated session. The
    // verified-account and recent-auth gates apply only to trust mutations:
    // approve, revoke, rotate, bind-signing, reset, recovery and backup
    // writes/deletes. An unverified account can therefore still send and
    // receive encrypted 1:1 text, but cannot change device trust.
    const requireTrustMutation=async()=>{
      if(!verifiedAccount)
        return json(403,{error:"A verified account is required for device security"},cors);
      // Require a recent, verified Supabase Auth session for trust changes.
      // Supabase access tokens may omit auth_time (notably OAuth sessions), so
      // never infer freshness from iat or silently waive the check. getUser()
      // above verifies the bearer token; the service-role RPC then confirms the
      // signed session_id belongs to that verified account and was created
      // within the last 10 minutes. The RPC is not executable by clients.
      let claims;
      try {
        const payload=bearer.split(".")[1];
        if(typeof payload!=="string")throw new Error("invalid token");
        const normalized=payload.replace(/-/g,"+").replace(/_/g,"/");
        claims=JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length/4)*4,"=")));
      } catch {
        return json(401,{error:"Recent authentication required"},cors);
      }
      if(claims.sub!==accountId||typeof claims.session_id!=="string"||
         !UUID.test(claims.session_id))
        return json(401,{error:"Recent authentication required"},cors);
      const {data:recentSession,error:sessionError}=await db.rpc("e2ee_is_recent_auth_session",{
        p_user_id:accountId,p_session_id:claims.session_id,p_max_age_seconds:600
      });
      if(sessionError||recentSession!==true)
        return json(401,{error:"Recent authentication required"},cors);
      return null;
    };
    const raw=await req.text();
    if(raw.length>6_100_000)return json(413,{error:"Request too large"},cors);
    const body=JSON.parse(raw);
    if(!body||typeof body!=="object"||Array.isArray(body))return json(400,{error:"Invalid request"},cors);

    // Group-key actions are member-only: a non-member, a note, a 1:1 and a
    // missing conversation all get the same 404. Membership is resolved
    // from conversation_members; never accept a caller-supplied account
    // list as proof of membership.
    const resolveGroupMember=async conversationId=>{
      if(typeof conversationId!=="string"||!UUID.test(conversationId))
        return {response:json(400,{error:"Invalid conversation"},cors)};
      const {data:conversation,error}=await db.from("conversations")
        .select("id,user1_id,user2_id,is_group,is_note")
        .eq("id",conversationId).maybeSingle();
      if(error)return {response:json(503,{error:"Private conversation unavailable"},cors)};
      if(!conversation||conversation.is_note===true||conversation.is_group!==true)
        return {response:json(404,{error:"Private conversation unavailable"},cors)};
      const {data:member,error:memberError}=await db.from("conversation_members")
        .select("user_id").eq("conversation_id",conversationId)
        .eq("user_id",accountId).maybeSingle();
      if(memberError)return {response:json(503,{error:"Private conversation unavailable"},cors)};
      if(!member)return {response:json(404,{error:"Private conversation unavailable"},cors)};
      return {conversation};
    };

    if(body.action==="challenge") {
      const op=body.operation, deviceId=body.deviceId, target=body.targetDeviceId||null;
      if(!DEVICE.test(deviceId||"")||(target!==null&&!DEVICE.test(target)))
        return json(400,{error:"Invalid device identity"},cors);
      if(op!=="register"){const gate=await requireTrustMutation();if(gate)return gate;}
      if(op==="register") {
        if(!publicJwk(body.publicKeyJwk)||!publicJwk(body.signingPublicKeyJwk))return json(400,{error:"Invalid device public keys"},cors);
        const fp=await fingerprint(body.publicKeyJwk);
        if(body.fingerprint!==fp)return json(400,{error:"Public-key fingerprint mismatch"},cors);
        const {data:existing,error}=await db.from("e2ee_devices").select("device_id")
          .eq("account_id",accountId).eq("device_id",deviceId).maybeSingle();
        if(error||existing)return json(409,{error:"Device already registered"},cors);
        const challenge=await makeChallenge(db,{accountId,action:"register",deviceId,
          candidateJwk:body.publicKeyJwk,candidateSigningJwk:body.signingPublicKeyJwk});
        return json(200,{challenge},cors);
      }
      if(op==="bind-signing") {
        if(!publicJwk(body.signingPublicKeyJwk))return json(400,{error:"Invalid signing public key"},cors);
        const {data:legacy,error}=await db.from("e2ee_devices")
          .select("public_key_jwk,fingerprint,signing_public_key_jwk,status")
          .eq("account_id",accountId).eq("device_id",deviceId).in("status",["trusted","pending"]).maybeSingle();
        if(error||!legacy||legacy.signing_public_key_jwk)
          return json(409,{error:"Device is not eligible for one-time signing binding"},cors);
        const challenge=await makeChallenge(db,{accountId,action:op,deviceId,
          candidateJwk:legacy.public_key_jwk,candidateSigningJwk:body.signingPublicKeyJwk});
        return json(200,{challenge},cors);
      }
      if(op==="recovery-authority-register") {
        const {data:actor,error}=await db.from("e2ee_devices")
          .select("public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,status")
          .eq("account_id",accountId).eq("device_id",deviceId).eq("status","trusted").maybeSingle();
        if(error||!actor||!actor.signing_public_key_jwk||!actor.signing_fingerprint)
          return json(403,{error:"Trusted device with a bound signing key required"},cors);
        const challenge=await makeChallenge(db,{accountId,action:op,deviceId,
          candidateJwk:actor.public_key_jwk,candidateSigningJwk:actor.signing_public_key_jwk});
        return json(200,{challenge},cors);
      }
      if(["approve","revoke","rotate"].includes(op)) {
        if(!target&&op!=="rotate")return json(400,{error:"Target device required"},cors);
        const {data:actor,error}=await db.from("e2ee_devices")
          .select("public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,status").eq("account_id",accountId)
          .eq("device_id",deviceId).eq("status","trusted").maybeSingle();
        if(error||!actor||!actor.signing_public_key_jwk||!actor.signing_fingerprint)return json(403,{error:"Trusted device with a bound signing key required"},cors);
        if(op==="rotate") {
          if(!publicJwk(body.newPublicKeyJwk)||!publicJwk(body.newSigningPublicKeyJwk))return json(400,{error:"Invalid replacement keys"},cors);
          const newFp=await fingerprint(body.newPublicKeyJwk);
          if(body.newFingerprint!==newFp)return json(400,{error:"Replacement fingerprint mismatch"},cors);
          const oldChallenge=await makeChallenge(db,{accountId,action:"rotate-old",deviceId,
            candidateJwk:actor.public_key_jwk,candidateSigningJwk:actor.signing_public_key_jwk});
          const newChallenge=await makeChallenge(db,{accountId,action:"rotate-new",deviceId,
            candidateJwk:body.newPublicKeyJwk,candidateSigningJwk:body.newSigningPublicKeyJwk});
          return json(200,{challenges:[oldChallenge,newChallenge]},cors);
        }
        const {data:pending,error:targetError}=await db.from("e2ee_devices")
          .select("device_id,status").eq("account_id",accountId).eq("device_id",target).maybeSingle();
        if(targetError||!pending||pending.status!==(op==="approve"?"pending":"trusted"))
          return json(404,{error:"Target device unavailable"},cors);
        const challenge=await makeChallenge(db,{accountId,action:op,deviceId,targetDeviceId:target,
          candidateJwk:actor.public_key_jwk,candidateSigningJwk:actor.signing_public_key_jwk});
        return json(200,{challenge},cors);
      }
      return json(400,{error:"Unsupported device operation"},cors);
    }

    if(body.action==="verify") {
      if(!Array.isArray(body.proofs)||body.proofs.length<1||body.proofs.length>2||
         body.proofs.some(item=>!item||typeof item!=="object"||
           typeof item.proof!=="string"||! /^[A-Za-z0-9_-]{43}$/.test(item.proof)||
           !item.signingProof||typeof item.signingProof.signature!=="string"))
        return json(400,{error:"Invalid proof set"},cors);
      const challengeIds=body.proofs.map(item=>item.challengeId);
      if(challengeIds.some(id=>typeof id!=="string"||!UUID.test(id))||
         new Set(challengeIds).size!==challengeIds.length)
        return json(400,{error:"Invalid proof"},cors);

      // Read first, validate operation shape and cryptographic possession, then
      // atomically consume. Invalid proofs must never burn a legitimate challenge.
      const {data:preflight,error:preflightError}=await db.from("e2ee_device_challenges")
        .select("*").eq("account_id",accountId).in("id",challengeIds);
      if(preflightError||!Array.isArray(preflight)||preflight.length!==challengeIds.length)
        return json(409,{error:"Challenge unavailable"},cors);
      const byId=new Map(preflight.map(item=>[item.id,item]));
      const rows=challengeIds.map(id=>byId.get(id));
      if(rows.some(row=>!row||row.account_id!==accountId||
         row.consumed_at!==null||new Date(row.expires_at).getTime()<=Date.now()))
        return json(409,{error:"Challenge unavailable"},cors);
      const first=rows[0];
      let recoveryAuthorityContext=null;
      if(first.action==="recovery-authority-register") {
        const {publicKeyJwk,backupId,keyVersion,fingerprint:recoveryFingerprint}=body;
        if(!UUID.test(backupId||"")||!Number.isSafeInteger(keyVersion)||keyVersion<1||
           keyVersion>2147483647||!publicJwk(publicKeyJwk)||!FP.test(recoveryFingerprint||"")||
           await fingerprint(publicKeyJwk)!==recoveryFingerprint)
          return json(400,{error:"Invalid recovery authority"},cors);
        recoveryAuthorityContext={backupId,keyVersion,fingerprint:recoveryFingerprint};
      }
      const validShape=rows.length===1
        ? ["register","approve","revoke","bind-signing","recovery-authority-register"].includes(first.action)
        : rows.length===2&&first.action==="rotate-old"&&rows[1].action==="rotate-new"&&
          rows[0].device_id===rows[1].device_id&&
          rows[0].target_device_id===null&&rows[1].target_device_id===null;
      if(!validShape||rows.some(row=>row.device_id!==first.device_id))
        return json(400,{error:"Challenge operation mismatch"},cors);
      if(first.action!=="register"){const gate=await requireTrustMutation();if(gate)return gate;}
      for(let i=0;i<rows.length;i++) {
        if(!await verifyProof(rows[i],body.proofs[i].proof))
          return json(403,{error:"Device proof rejected"},cors);
        const signingChallenge={challengeId:rows[i].id,accountId:rows[i].account_id,
          deviceId:rows[i].device_id,operation:rows[i].action,targetDeviceId:rows[i].target_device_id||"",
          nonce:rows[i].nonce,expiresAt:new Date(rows[i].expires_at).getTime(),
          ecdhFingerprint:rows[i].candidate_fingerprint,
          ...(recoveryAuthorityContext?{recoveryAuthority:recoveryAuthorityContext}:{})};
        if(!await verifyDeviceSigningProof({publicKeyJwk:rows[i].candidate_signing_public_key_jwk,
          challenge:signingChallenge,proof:body.proofs[i].signingProof}))
          return json(403,{error:"Device signing proof rejected"},cors);
      }

      const consumed=await consumeChallenges(db,accountId,challengeIds);
      const immutable=["id","account_id","action","device_id","target_device_id","nonce",
        "server_private_jwk","server_public_jwk","candidate_public_jwk",
        "candidate_fingerprint","signing_public_key_jwk","signing_fingerprint",
        "candidate_signing_public_key_jwk","candidate_signing_fingerprint","expires_at"];
      const same=(a,b)=>immutable.every(key=>JSON.stringify(a[key])===JSON.stringify(b[key]));
      if(consumed.some((row,index)=>!same(row,rows[index])))
        return json(409,{error:"Challenge changed during verification"},cors);
      const row=consumed[0];
      if(row.action==="register") {
        const label=typeof body.label==="string"?body.label.trim().slice(0,80):"This device";
        if(!label)return json(400,{error:"Invalid device label"},cors);
        const {data,error}=await db.rpc("e2ee_register_device_bound",{p_account_id:accountId,
          p_device_id:row.device_id,p_public_key_jwk:row.candidate_public_jwk,
          p_fingerprint:row.candidate_fingerprint,p_signing_public_key_jwk:row.candidate_signing_public_key_jwk,
          p_signing_fingerprint:row.candidate_signing_fingerprint,p_label:label});
        if(error)return json(409,{error:"Device registration rejected"},cors);
        return json(200,{status:data},cors);
      }
      if(row.action==="recovery-authority-register") {
        const {publicKeyJwk,backupId,keyVersion,fingerprint:recoveryFingerprint}=body;
        if(!UUID.test(backupId||"")||!Number.isSafeInteger(keyVersion)||keyVersion<1||
           !publicJwk(publicKeyJwk)||!FP.test(recoveryFingerprint||"")||
           await fingerprint(publicKeyJwk)!==recoveryFingerprint)
          return json(400,{error:"Invalid recovery authority"},cors);
        const {data,error}=await db.rpc("e2ee_register_recovery_authority",{
          p_account_id:accountId,p_actor_device_id:row.device_id,
          p_actor_signing_fingerprint:row.candidate_signing_fingerprint,
          p_backup_id:backupId,p_key_version:keyVersion,
          p_public_key_jwk:publicKeyJwk,p_fingerprint:recoveryFingerprint
        });
        if(error||data!==true)return json(409,{error:"Recovery authority registration rejected"},cors);
        return json(200,{registered:true},cors);
      }
      if(row.action==="bind-signing"&&body.recoveryAuthorityRegistration!==true) {
        const {data,error}=await db.rpc("e2ee_bind_device_signing_key",{p_account_id:accountId,
          p_device_id:row.device_id,p_ecdh_fingerprint:row.candidate_fingerprint,
          p_signing_public_key_jwk:row.candidate_signing_public_key_jwk,
          p_signing_fingerprint:row.candidate_signing_fingerprint});
        if(error||data!==true)return json(409,{error:"One-time signing binding rejected"},cors);
        return json(200,{status:"signing_bound"},cors);
      }
      if(row.action==="approve"||row.action==="revoke") {
        const fn=row.action==="approve"?"e2ee_approve_device_bound":"e2ee_revoke_device_bound";
        const {data,error}=await db.rpc(fn,{p_account_id:accountId,p_actor_device_id:row.device_id,
          p_actor_signing_fingerprint:row.signing_fingerprint,p_target_device_id:row.target_device_id});
        if(error||data!==true)return json(409,{error:"Device trust change rejected"},cors);
        return json(200,{status:row.action==="approve"?"trusted":"revoked"},cors);
      }
      if(row.action==="rotate-old"&&rows.length===2&&rows[1].action==="rotate-new"&&
         rows[1].device_id===row.device_id) {
        const {data,error}=await db.rpc("e2ee_rotate_device_keys_bound",{p_account_id:accountId,
          p_device_id:row.device_id,p_old_ecdh_fingerprint:row.candidate_fingerprint,
          p_old_signing_fingerprint:row.candidate_signing_fingerprint,
          p_new_ecdh_public_key_jwk:rows[1].candidate_public_jwk,
          p_new_ecdh_fingerprint:rows[1].candidate_fingerprint,
          p_new_signing_public_key_jwk:rows[1].candidate_signing_public_key_jwk,
          p_new_signing_fingerprint:rows[1].candidate_signing_fingerprint});
        if(error)return json(409,{error:"Device key rotation rejected"},cors);
        return json(200,{status:"rotated",keyVersion:data},cors);
      }
      return json(400,{error:"Challenge operation mismatch"},cors);
    }
    if(body.action==="recovery-challenge") {
      const gate=await requireTrustMutation();if(gate)return gate;
      const {deviceId,backupId,ecdhPublicKeyJwk,ecdhFingerprint,signingPublicKeyJwk,signingFingerprint}=body;
      if(!DEVICE.test(deviceId||"")||!UUID.test(backupId||"")||
         !publicJwk(ecdhPublicKeyJwk)||!publicJwk(signingPublicKeyJwk)||
         !FP.test(ecdhFingerprint||"")||!FP.test(signingFingerprint||"")||
         await fingerprint(ecdhPublicKeyJwk)!==ecdhFingerprint||
         await fingerprint(signingPublicKeyJwk)!==signingFingerprint)
        return json(400,{error:"Invalid recovery device identity"},cors);
      const nonce=b64url(crypto.getRandomValues(new Uint8Array(32)));
      const expiresAt=new Date(Date.now()+90_000).toISOString();
      const {data,error}=await db.rpc("e2ee_create_recovery_challenge",{
        p_account_id:accountId,p_backup_id:backupId,p_device_id:deviceId,
        p_ecdh_public_key_jwk:ecdhPublicKeyJwk,p_ecdh_fingerprint:ecdhFingerprint,
        p_signing_public_key_jwk:signingPublicKeyJwk,p_signing_fingerprint:signingFingerprint,
        p_nonce:nonce,p_expires_at:expiresAt
      });
      const row=Array.isArray(data)?data[0]:data;
      if(error||!row)return json(409,{error:"Recovery challenge unavailable"},cors);
      return json(200,{challengeId:row.challenge_id,accountId,backupId,deviceId,
        nonce:row.nonce,expiresAt:new Date(row.expires_at).getTime(),
        ecdhFingerprint,signingFingerprint,recoveryPublicKeyJwk:row.recovery_public_key_jwk,
        recoveryFingerprint:row.recovery_fingerprint,keyVersion:row.key_version,
        trustEpoch:row.trust_epoch},cors);
    }
    if(body.action==="recovery-finalize") {
      const gate=await requireTrustMutation();if(gate)return gate;
      const {challengeId,nonce,signature,label}=body;
      if(!UUID.test(challengeId||"")||typeof nonce!=="string"||
         typeof signature!=="string"||!/^[A-Za-z0-9_-]{86}$/.test(signature))
        return json(400,{error:"Invalid recovery proof"},cors);
      const {data:challenge,error:challengeError}=await db.from("e2ee_recovery_challenges")
        .select("id,account_id,backup_id,device_id,ecdh_fingerprint,signing_fingerprint,trust_epoch,nonce,expires_at,consumed_at")
        .eq("id",challengeId).eq("account_id",accountId).maybeSingle();
      if(challengeError||!challenge||challenge.consumed_at!==null||
         challenge.nonce!==nonce||new Date(challenge.expires_at).getTime()<=Date.now())
        return json(409,{error:"Recovery challenge unavailable"},cors);
      const {data:authority,error:authorityError}=await db.from("e2ee_recovery_authorities")
        .select("public_key_jwk,fingerprint,backup_id,trust_epoch")
        .eq("account_id",accountId).maybeSingle();
      if(authorityError||!authority||authority.backup_id!==challenge.backup_id)
        return json(403,{error:"Recovery authority unavailable"},cors);
      const recoveryTranscript=JSON.stringify(["freeupper-e2ee-recovery-v1",
        challenge.id,challenge.account_id,challenge.backup_id,challenge.device_id,
        challenge.nonce,String(new Date(challenge.expires_at).getTime()),
        challenge.ecdh_fingerprint,challenge.signing_fingerprint,authority.fingerprint,String(challenge.trust_epoch)]);
      const key=await crypto.subtle.importKey("jwk",authority.public_key_jwk,
        {name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
      const signatureBytes=Uint8Array.from(atob(signature.replaceAll("-","+").replaceAll("_","/")+"=="),
        c=>c.charCodeAt(0));
      const valid=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},key,
        signatureBytes,enc.encode(recoveryTranscript));
      if(!valid)return json(403,{error:"Recovery kit proof rejected"},cors);
      const {data,error}=await db.rpc("e2ee_finalize_recovery",{
        p_account_id:accountId,p_challenge_id:challengeId,p_nonce:nonce,
        p_signature_verified:true,p_label:typeof label==="string"?label.slice(0,80):"Recovered device"
      });
      // Kit possession (authority signature above) plus the recent-auth
      // session enforced for trust mutations trusts the recovered device.
      // Accept the legacy 'pending' result during
      // rollout skew so an older database never strands a restore.
      if(error||(data!=="trusted"&&data!=="pending"))
        return json(409,{error:"Recovery transition rejected"},cors);
      return json(200,{status:data==="trusted"?"trusted":"pending_approval",
        deviceId:challenge.device_id},cors);
    }
    if(body.action==="device-trust-reset") {
      const gate=await requireTrustMutation();if(gate)return gate;
      const {deviceId}=body;
      if(!DEVICE.test(deviceId||""))
        return json(400,{error:"Invalid device identity"},cors);
      const {data,error}=await db.rpc("e2ee_reset_device_trust",{
        p_account_id:accountId,p_device_id:deviceId
      });
      if(error||data!=="trusted")
        return json(409,{error:"Device trust reset rejected"},cors);
      return json(200,{status:"trusted",deviceId},cors);
    }
    if(body.action==="recovery-backup-put") {
      const gate=await requireTrustMutation();if(gate)return gate;
      const envelope=body.envelope;
      if(!envelope||typeof envelope!=="object"||Array.isArray(envelope))
        return json(400,{error:"Invalid encrypted recovery backup"},cors);
      const backupId=body.backupId, keyVersion=body.keyVersion;
      if(typeof backupId!=="string"||!UUID.test(backupId)||
         !Number.isSafeInteger(keyVersion)||keyVersion<1||keyVersion>2147483647||
         Object.keys(envelope).length!==10||
         envelope.format!=="freeupper-e2ee-backup"||envelope.version!==1||
         envelope.accountId!==accountId||envelope.backupId!==backupId||
         envelope.keyVersion!==keyVersion||envelope.kdf!=="HKDF-SHA-256"||
         envelope.cipher!=="AES-256-GCM"||
         typeof envelope.salt!=="string"||!/^[A-Za-z0-9_-]{43}$/.test(envelope.salt)||
         typeof envelope.nonce!=="string"||!/^[A-Za-z0-9_-]{16}$/.test(envelope.nonce)||
         typeof envelope.ciphertext!=="string"||!/^[A-Za-z0-9_-]+$/.test(envelope.ciphertext))
        return json(400,{error:"Invalid encrypted recovery backup"},cors);
      const serialized=JSON.stringify(envelope);
      if(enc.encode(serialized).byteLength>6_000_000)
        return json(413,{error:"Encrypted recovery backup is too large"},cors);
      const {data:existingBackups,error:listError}=await db.from("e2ee_recovery_backups")
        .select("backup_id").eq("account_id",accountId).limit(11);
      if(listError)return json(503,{error:"Encrypted recovery backup unavailable"},cors);
      if((existingBackups||[]).length>=10&&
         !(existingBackups||[]).some(row=>row.backup_id===backupId))
        return json(409,{error:"Too many encrypted recovery backups; create a new backup to retire older ones"},cors);
      const {data,error}=await db.rpc("e2ee_store_recovery_backup",{
        p_account_id:accountId,p_backup_id:backupId,p_key_version:keyVersion,
        p_envelope:envelope,p_envelope_bytes:enc.encode(serialized).byteLength
      });
      if(error||data!==true)return json(409,{error:"Encrypted recovery backup could not be stored"},cors);
      return json(200,{stored:true,backupId,keyVersion},cors);
    }
    if(body.action==="recovery-backup-get") {
      const backupId=body.backupId;
      if(typeof backupId!=="string"||!UUID.test(backupId))
        return json(400,{error:"Invalid recovery backup identity"},cors);
      const {data,error}=await db.from("e2ee_recovery_backups")
        .select("backup_id,key_version,envelope,created_at,updated_at")
        .eq("account_id",accountId).eq("backup_id",backupId).maybeSingle();
      if(error)return json(503,{error:"Recovery backup unavailable"},cors);
      if(!data)return json(404,{error:"Recovery backup not found"},cors);
      return json(200,{backupId:data.backup_id,keyVersion:data.key_version,
        envelope:data.envelope,updatedAt:data.updated_at},cors);
    }
    if(body.action==="recovery-backup-list") {
      const {data,error}=await db.from("e2ee_recovery_backups")
        .select("backup_id,key_version,created_at,updated_at")
        .eq("account_id",accountId).order("updated_at",{ascending:false}).limit(10);
      if(error)return json(503,{error:"Recovery backup directory unavailable"},cors);
      return json(200,{backups:data||[]},cors);
    }
    if(body.action==="recovery-backup-delete") {
      const gate=await requireTrustMutation();if(gate)return gate;
      const backupId=body.backupId;
      if(typeof backupId!=="string"||!UUID.test(backupId))
        return json(400,{error:"Invalid recovery backup identity"},cors);
      const {data:authority,error:authorityError}=await db.from("e2ee_recovery_authorities")
        .select("backup_id").eq("account_id",accountId).maybeSingle();
      if(authorityError)return json(503,{error:"Recovery backup deletion failed"},cors);
      if(authority?.backup_id===backupId)
        return json(409,{error:"The current recovery backup cannot be deleted; create a new backup first"},cors);
      const {data,error}=await db.from("e2ee_recovery_backups")
        .delete().eq("account_id",accountId).eq("backup_id",backupId).select("backup_id");
      if(error)return json(503,{error:"Recovery backup deletion failed"},cors);
      return json(200,{deleted:Array.isArray(data)&&data.length===1},cors);
    }
    // Automatic encrypted backup. Only the opaque v2 envelope, its
    // ciphertext checksum and snapshot metadata are accepted; the
    // recovery code and derived key never reach this handler, and no
    // envelope content is logged.
    if(body.action==="auto-backup-put") {
      const gate=await requireTrustMutation();if(gate)return gate;
      const envelope=body.envelope;
      if(!envelope||typeof envelope!=="object"||Array.isArray(envelope))
        return json(400,{error:"Invalid automatic encrypted backup"},cors);
      const backupId=body.backupId, keyVersion=body.keyVersion;
      if(typeof backupId!=="string"||!UUID.test(backupId)||
         !Number.isSafeInteger(keyVersion)||keyVersion<1||keyVersion>2147483647||
         Object.keys(envelope).length!==15||
         envelope.format!=="freeupper-e2ee-backup"||envelope.version!==2||
         envelope.accountId!==accountId||envelope.backupId!==backupId||
         envelope.keyVersion!==keyVersion||
         !Number.isSafeInteger(envelope.snapshotVersion)||envelope.snapshotVersion<1||
         !DEVICE.test(envelope.writerDeviceId||"")||
         envelope.kdf!=="PBKDF2-HMAC-SHA-256"||
         !Number.isSafeInteger(envelope.kdfIterations)||
         envelope.kdfIterations<100000||envelope.kdfIterations>2000000||
         envelope.cipher!=="AES-256-GCM"||
         typeof envelope.salt!=="string"||!/^[A-Za-z0-9_-]{43}$/.test(envelope.salt)||
         typeof envelope.nonce!=="string"||!/^[A-Za-z0-9_-]{16}$/.test(envelope.nonce)||
         typeof envelope.ciphertext!=="string"||!/^[A-Za-z0-9_-]+$/.test(envelope.ciphertext)||
         typeof body.checksum!=="string"||!/^[a-f0-9]{64}$/.test(body.checksum)||
         typeof body.flipPointer!=="boolean"||
         !Number.isSafeInteger(body.messageKeyCount)||body.messageKeyCount<0||
         !Number.isSafeInteger(body.groupKeyCount)||body.groupKeyCount<0||
         envelope.messageKeyCount!==body.messageKeyCount||
         envelope.groupKeyCount!==body.groupKeyCount)
        return json(400,{error:"Invalid automatic encrypted backup"},cors);
      const serialized=JSON.stringify(envelope);
      if(enc.encode(serialized).byteLength>6_000_000)
        return json(413,{error:"Automatic encrypted backup is too large"},cors);
      const {data,error}=await db.rpc("e2ee_store_auto_backup",{
        p_account_id:accountId,p_backup_id:backupId,p_key_version:keyVersion,
        p_envelope:envelope,p_envelope_bytes:enc.encode(serialized).byteLength,
        p_checksum:body.checksum,p_flip_pointer:body.flipPointer,
        p_message_key_count:body.messageKeyCount,
        p_group_key_count:body.groupKeyCount
      });
      if(error||data!==true) {
        const message=String(error?.message||"");
        if(/auto_backup_empty/.test(message))
          return json(409,{error:"Empty snapshot cannot replace the existing encrypted backup",code:"auto_backup_empty"},cors);
        if(/auto_backup_stale/.test(message))
          return json(409,{error:"A newer encrypted backup already exists",code:"auto_backup_stale"},cors);
        if(/checksum/.test(message))
          return json(400,{error:"Encrypted backup checksum mismatch"},cors);
        if(/Trusted device/.test(message))
          return json(403,{error:"A trusted device is required to write an encrypted backup"},cors);
        return json(409,{error:"Automatic encrypted backup could not be stored"},cors);
      }
      return json(200,{stored:true,backupId,keyVersion,
        snapshotVersion:envelope.snapshotVersion,flipped:body.flipPointer},cors);
    }
    if(body.action==="auto-backup-flip") {
      const gate=await requireTrustMutation();if(gate)return gate;
      const {backupId,snapshotVersion}=body;
      if(typeof backupId!=="string"||!UUID.test(backupId)||
         !Number.isSafeInteger(snapshotVersion)||snapshotVersion<1)
        return json(400,{error:"Invalid automatic backup pointer"},cors);
      const {data,error}=await db.rpc("e2ee_flip_auto_backup_pointer",{
        p_account_id:accountId,p_backup_id:backupId,p_snapshot_version:snapshotVersion
      });
      if(error||data!==true) {
        if(/auto_backup_empty/.test(String(error?.message||"")))
          return json(409,{error:"Empty snapshot cannot replace the existing encrypted backup",code:"auto_backup_empty"},cors);
        return json(409,{error:"Automatic encrypted backup pointer could not be updated"},cors);
      }
      return json(200,{flipped:true,backupId,snapshotVersion},cors);
    }
    if(body.action==="auto-backup-get"||body.action==="auto-backup-status") {
      const {data:pointer,error:pointerError}=await db.from("e2ee_auto_backup_current")
        .select("backup_id,key_version,snapshot_version,writer_device_id,updated_at,message_key_count,group_key_count")
        .eq("account_id",accountId).maybeSingle();
      if(pointerError)return json(503,{error:"Encrypted backup unavailable"},cors);
      const {data:authority}=await db.from("e2ee_recovery_authorities")
        .select("backup_id,key_version,fingerprint")
        .eq("account_id",accountId).maybeSingle();
      if(body.action==="auto-backup-status") {
        const {data:latest}=await db.from("e2ee_auto_backup_snapshots")
          .select("backup_id,snapshot_version,created_at")
          .eq("account_id",accountId)
          .order("created_at",{ascending:false}).limit(1).maybeSingle();
        return json(200,{
          hasBackup:!!pointer,
          backupId:pointer?.backup_id||null,
          keyVersion:pointer?.key_version||null,
          snapshotVersion:pointer?.snapshot_version||null,
          writerDeviceId:pointer?.writer_device_id||null,
          messageKeyCount:pointer?.message_key_count??null,
          groupKeyCount:pointer?.group_key_count??null,
          updatedAt:pointer?.updated_at||null,
          pendingGeneration:!!(latest&&pointer&&latest.backup_id!==pointer.backup_id),
          authority:authority?{backupId:authority.backup_id,
            keyVersion:authority.key_version,fingerprint:authority.fingerprint}:null
        },cors);
      }
      if(!pointer) {
        // A pending first generation (setup interrupted before the flip)
        // is still returned so the code that created it can be tested
        // locally; it cannot trust a device until authority + flip land.
        const {data:pending}=await db.from("e2ee_auto_backup_snapshots")
          .select("backup_id,key_version,snapshot_version,writer_device_id,envelope,created_at")
          .eq("account_id",accountId)
          .order("created_at",{ascending:false}).limit(1).maybeSingle();
        if(!pending)return json(404,{error:"Encrypted backup not found"},cors);
        return json(200,{current:null,previous:null,pending:{
          backupId:pending.backup_id,keyVersion:pending.key_version,
          snapshotVersion:pending.snapshot_version,
          writerDeviceId:pending.writer_device_id,
          envelope:pending.envelope,updatedAt:pending.created_at}},cors);
      }
      const snapshotSelect="backup_id,key_version,snapshot_version,writer_device_id,envelope,created_at,message_key_count,group_key_count";
      const {data:current,error:currentError}=await db.from("e2ee_auto_backup_snapshots")
        .select(snapshotSelect).eq("account_id",accountId)
        .eq("backup_id",pointer.backup_id)
        .eq("snapshot_version",pointer.snapshot_version).maybeSingle();
      if(currentError||!current)
        return json(503,{error:"Encrypted backup unavailable"},cors);
      const {data:previous}=await db.from("e2ee_auto_backup_snapshots")
        .select(snapshotSelect).eq("account_id",accountId)
        .eq("backup_id",pointer.backup_id)
        .lt("snapshot_version",pointer.snapshot_version)
        .order("snapshot_version",{ascending:false}).limit(1).maybeSingle();
      const {data:latest}=await db.from("e2ee_auto_backup_snapshots")
        .select(snapshotSelect).eq("account_id",accountId)
        .order("created_at",{ascending:false}).limit(1).maybeSingle();
      const {data:versionRows}=await db.from("e2ee_auto_backup_snapshots")
        .select(snapshotSelect).eq("account_id",accountId)
        .eq("backup_id",pointer.backup_id)
        .order("snapshot_version",{ascending:false}).limit(3);
      const shape=row=>row?{backupId:row.backup_id,keyVersion:row.key_version,
        snapshotVersion:row.snapshot_version,writerDeviceId:row.writer_device_id,
        envelope:row.envelope,updatedAt:row.created_at,
        messageKeyCount:row.message_key_count??null,
        groupKeyCount:row.group_key_count??null}:null;
      const pending=latest&&(latest.backup_id!==pointer.backup_id||
        latest.snapshot_version>pointer.snapshot_version)?shape(latest):null;
      return json(200,{current:shape(current),previous:shape(previous),
        versions:(versionRows||[]).map(shape),pending},cors);
    }
    if(body.action==="auto-backup-retire-old") {
      const gate=await requireTrustMutation();if(gate)return gate;
      const {data:pointer,error:pointerError}=await db.from("e2ee_auto_backup_current")
        .select("backup_id").eq("account_id",accountId).maybeSingle();
      if(pointerError||!pointer)
        return json(409,{error:"No current encrypted backup to retire older generations against"},cors);
      const {data,error}=await db.from("e2ee_auto_backup_snapshots")
        .delete().eq("account_id",accountId)
        .neq("backup_id",pointer.backup_id).select("backup_id");
      if(error)return json(503,{error:"Encrypted backup cleanup failed"},cors);
      return json(200,{retired:Array.isArray(data)?data.length:0},cors);
    }
    if(body.action==="recovery-restore-attempt") {
      const gate=await requireTrustMutation();if(gate)return gate;
      const {data,error}=await db.rpc("e2ee_record_recovery_restore_attempt",{
        p_account_id:accountId
      });
      if(error||!data||typeof data!=="object")
        return json(503,{error:"Recovery attempt check unavailable"},cors);
      return json(200,{allowed:data.allowed===true,
        attempts:data.attempts||0,
        retryAfterSeconds:data.retry_after_seconds||0},cors);
    }
    if(body.action==="consent-conversation") {
      // Compatibility stub: encryption is on by default (1:1 phase 1, groups
      // phase 2), there is no consent to record. Older clients still call
      // this; answer enabled after a participant/member sanity check.
      const conversationId=body.conversationId;
      if(typeof conversationId!=="string"||!UUID.test(conversationId))
        return json(400,{error:"Invalid conversation"},cors);
      const {data:conversation,error}=await db.from("conversations")
        .select("id,user1_id,user2_id,is_group,is_note")
        .eq("id",conversationId).maybeSingle();
      if(error)return json(503,{error:"Private conversation unavailable"},cors);
      if(!conversation||conversation.is_note===true)
        return json(404,{error:"Private conversation unavailable"},cors);
      if(conversation.is_group===true) {
        const {data:member,error:memberError}=await db.from("conversation_members")
          .select("user_id").eq("conversation_id",conversationId)
          .eq("user_id",accountId).maybeSingle();
        if(memberError)return json(503,{error:"Private conversation unavailable"},cors);
        if(!member)return json(404,{error:"Private conversation unavailable"},cors);
        return json(200,{enabled:true},cors);
      }
      if(![conversation.user1_id,conversation.user2_id].includes(accountId)||
         !conversation.user1_id||!conversation.user2_id||
         conversation.user1_id===conversation.user2_id)
        return json(404,{error:"Private conversation unavailable"},cors);
      return json(200,{enabled:true},cors);
    }
    if(["group-key-state","group-directory-page","group-key-create",
        "group-key-wraps-put","group-signer-keys"].includes(body.action)) {
      // Phase 2 group-key epochs. The database RPCs do the authoritative
      // validation (actor membership/trusted device, wrap targets are
      // current members' trusted devices, first-writer-wins epoch
      // creation, no same-key-version wrap overwrite); this layer
      // authenticates, checks membership, bounds batch/page sizes and
      // maps conflicts to 409.
      const resolved=await resolveGroupMember(body.conversationId);
      if(resolved.response)return resolved.response;
      const conversationId=body.conversationId;
      if(body.action==="group-key-state") {
        const {data,error}=await db.rpc("e2ee_group_key_state",{
          p_conversation:conversationId,p_account:accountId});
        if(error||!data||typeof data!=="object"||Array.isArray(data))
          return json(503,{error:"Group key state unavailable"},cors);
        return json(200,{...data,isGroup:true},cors);
      }
      if(body.action==="group-directory-page") {
        const offset=body.offset??0, limit=body.limit??500;
        if(!Number.isSafeInteger(offset)||offset<0||
           !Number.isSafeInteger(limit)||limit<1)
          return json(400,{error:"Invalid directory page"},cors);
        const {data,error}=await db.rpc("e2ee_group_directory_page",{
          p_conversation:conversationId,p_offset:offset,
          p_limit:Math.min(limit,500)});
        if(error||!data||typeof data!=="object"||Array.isArray(data))
          return json(503,{error:"Recipient device directory unavailable"},cors);
        return json(200,data,cors);
      }
      if(body.action==="group-signer-keys") {
        // Signing keys for verifying old messages; target accounts need
        // not be current members (a removed member's messages still have
        // to verify), but the caller must be a member (checked above)
        // and the list is bounded.
        if(!Array.isArray(body.accountIds)||body.accountIds.length<1||
           body.accountIds.length>100||
           body.accountIds.some(id=>typeof id!=="string"||!UUID.test(id)))
          return json(400,{error:"Invalid account list"},cors);
        const {data,error}=await db.rpc("e2ee_group_signer_keys",{
          p_conversation:conversationId,
          p_account_ids:[...new Set(body.accountIds)]});
        if(error||!Array.isArray(data))
          return json(503,{error:"Signing key directory unavailable"},cors);
        return json(200,{historicalSigningKeys:data,signerKeys:data},cors);
      }
      const epoch=body.epoch, actorDeviceId=body.actorDeviceId;
      if(!Number.isSafeInteger(epoch)||epoch<1||epoch>2147483647||
         !DEVICE.test(actorDeviceId||"")||!validGroupWraps(body.wraps))
        return json(400,{error:"Invalid group key wraps"},cors);
      if(body.action==="group-key-create") {
        const {data,error}=await db.rpc("e2ee_group_create_epoch",{
          p_conversation:conversationId,p_epoch:epoch,p_actor:accountId,
          p_actor_device:actorDeviceId,p_wraps:body.wraps});
        if(error||!data||typeof data!=="object")
          return json(409,{error:"Group key epoch could not be created"},cors);
        if(data.created!==true)
          return json(409,{error:"Group key epoch already exists",
            epoch:data.epoch??null},cors);
        return json(200,data,cors);
      }
      const {data,error}=await db.rpc("e2ee_group_put_wraps",{
        p_conversation:conversationId,p_epoch:epoch,p_actor:accountId,
        p_actor_device:actorDeviceId,p_wraps:body.wraps});
      if(error||!data||typeof data!=="object")
        return json(409,{error:"Group key wraps could not be stored"},cors);
      return json(200,data,cors);
    }
    if(body.action==="history-wraps-get"||body.action==="history-wraps-put") {
      // 1:1 history sync (reinstall/new device). Wraps live outside the
      // signed payload; the RPCs validate participant, actor trusted
      // device, target trusted device and v1 message shape, and never
      // overwrite an existing wrap. Reads need only an authenticated
      // participant session (like the directory); writes are bounded
      // batches from a trusted device. A block in either direction stops
      // new wraps being created, matching the directory gate, but never
      // stops a participant reading wraps already made for their devices.
      const conversationId=body.conversationId;
      if(typeof conversationId!=="string"||!UUID.test(conversationId))
        return json(400,{error:"Invalid conversation"},cors);
      const {data:conversation,error:conversationError}=await db.from("conversations")
        .select("id,user1_id,user2_id,is_group,is_note")
        .eq("id",conversationId).maybeSingle();
      if(conversationError)
        return json(503,{error:"History sync unavailable"},cors);
      if(!conversation||conversation.is_group===true||conversation.is_note===true||
         ![conversation.user1_id,conversation.user2_id].includes(accountId)||
         !conversation.user1_id||!conversation.user2_id||
         conversation.user1_id===conversation.user2_id)
        return json(404,{error:"Private conversation unavailable"},cors);
      if(body.action==="history-wraps-get") {
        if(!Array.isArray(body.messageIds)||body.messageIds.length<1||
           body.messageIds.length>500||
           body.messageIds.some(id=>typeof id!=="string"||!UUID.test(id)))
          return json(400,{error:"Invalid message list"},cors);
        const {data,error}=await db.rpc("e2ee_history_wraps_get",{
          p_conversation:conversationId,p_actor:accountId,
          p_message_ids:[...new Set(body.messageIds)]});
        if(error||!Array.isArray(data))
          return json(503,{error:"History sync unavailable"},cors);
        return json(200,{wraps:data},cors);
      }
      if(!DEVICE.test(body.actorDeviceId||"")||!validHistoryWraps(body.wraps))
        return json(400,{error:"Invalid history key wraps"},cors);
      const peerId=conversation.user1_id===accountId?conversation.user2_id:conversation.user1_id;
      const [blockedByCaller,blockedByPeer]=await Promise.all([
        db.from("blocks").select("id").eq("blocker_id",accountId).eq("blocked_id",peerId).maybeSingle(),
        db.from("blocks").select("id").eq("blocker_id",peerId).eq("blocked_id",accountId).maybeSingle()
      ]);
      if(blockedByCaller.error||blockedByPeer.error)
        return json(503,{error:"History sync unavailable"},cors);
      if(blockedByCaller.data||blockedByPeer.data)
        return json(403,{error:"Private conversation unavailable"},cors);
      const {data,error}=await db.rpc("e2ee_history_wraps_put",{
        p_conversation:conversationId,p_actor:accountId,
        p_actor_device:body.actorDeviceId,p_wraps:body.wraps});
      if(error||!data||typeof data!=="object")
        return json(409,{error:"History key wraps could not be stored"},cors);
      return json(200,data,cors);
    }
    if(body.action==="conversation-devices") {
      const conversationId=body.conversationId;
      if(typeof conversationId!=="string"||!UUID.test(conversationId))
        return json(400,{error:"Invalid conversation"},cors);
      // Resolve the peer from the canonical conversation row. Never accept a
      // caller-supplied account ID for recipient-key lookup.
      const {data:conversation,error:conversationError}=await db.from("conversations")
        .select("id,user1_id,user2_id,is_group,is_note")
        .eq("id",conversationId).maybeSingle();
      if(conversationError||!conversation||conversation.is_note===true)
        return json(404,{error:"Private conversation unavailable"},cors);
      const validDevice=row=>row&&DEVICE.test(row.device_id||"")&&
        publicJwk(row.public_key_jwk)&&publicJwk(row.signing_public_key_jwk)&&
        FP.test(row.fingerprint||"")&&FP.test(row.signing_fingerprint||"")&&
        Number.isSafeInteger(row.key_version)&&row.key_version>0;
      // Historical signing public keys remain available to verify signatures
      // on old ciphertext after a sender device is revoked or its signing
      // key rotates. They are never returned as recipient encryption devices.
      const buildHistoricalSigningKeys=entries=>{
        const keys=[];
        for(const [ownerId,current,history] of entries) {
          for(const row of current) {
            if(DEVICE.test(row.device_id||"")&&publicJwk(row.signing_public_key_jwk)&&
               FP.test(row.signing_fingerprint||"")&&Number.isSafeInteger(row.signing_key_version)&&
               row.signing_key_version>0)
              keys.push({account_id:ownerId,device_id:row.device_id,
                public_key_jwk:row.signing_public_key_jwk,fingerprint:row.signing_fingerprint,
                key_version:row.signing_key_version,status:row.status});
          }
          for(const row of history) {
            if(DEVICE.test(row.device_id||"")&&publicJwk(row.signing_public_key_jwk)&&
               FP.test(row.signing_fingerprint||"")&&Number.isSafeInteger(row.signing_key_version)&&
               row.signing_key_version>0)
              keys.push({account_id:ownerId,device_id:row.device_id,
                public_key_jwk:row.signing_public_key_jwk,fingerprint:row.signing_fingerprint,
                key_version:row.signing_key_version,status:"historical"});
          }
        }
        return keys;
      };
      if(conversation.is_group===true) {
        // Phase 2 epoch model: conversation-devices returns only the
        // caller's own valid trusted devices. The full member/device
        // directory is paged through group-directory-page and epoch keys
        // are wrapped once per device, so there is no device-count cap
        // here however large the group is. Blocks deliberately do not
        // gate groups (unlike 1:1): a blocked member is still a group
        // member who can read group messages.
        const {data:member,error:memberError}=await db.from("conversation_members")
          .select("user_id").eq("conversation_id",conversationId)
          .eq("user_id",accountId).maybeSingle();
        if(memberError)
          return json(503,{error:"Recipient device directory unavailable"},cors);
        if(!member)
          return json(404,{error:"Private conversation unavailable"},cors);
        const {data:ownRows,error:ownError}=await db.from("e2ee_devices")
          .select("account_id,device_id,public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version,key_version,status")
          .eq("account_id",accountId).eq("status","trusted")
          .order("created_at",{ascending:true});
        if(ownError||!Array.isArray(ownRows))
          return json(503,{error:"Recipient device directory unavailable"},cors);
        const ownDevices=ownRows.filter(validDevice);
        if(!ownDevices.length)
          return json(409,{error:"This device is not ready for encrypted messaging yet"},cors);
        const {data:state,error:stateError}=await db.rpc("e2ee_group_key_state",{
          p_conversation:conversationId,p_account:accountId});
        if(stateError||!state||typeof state!=="object")
          return json(503,{error:"Recipient device directory unavailable"},cors);
        return json(200,{conversationId,devices:ownDevices,isGroup:true,
          peerHasDevice:state.peerHasDevice===true,
          memberCount:state.memberCount},cors);
      }
      if(![conversation.user1_id,conversation.user2_id].includes(accountId)||
         !conversation.user1_id||!conversation.user2_id||
         conversation.user1_id===conversation.user2_id)
        return json(404,{error:"Private conversation unavailable"},cors);
      const peerId=conversation.user1_id===accountId?conversation.user2_id:conversation.user1_id;
      const [blockedByCaller,blockedByPeer]=await Promise.all([
        db.from("blocks").select("id").eq("blocker_id",accountId).eq("blocked_id",peerId).maybeSingle(),
        db.from("blocks").select("id").eq("blocker_id",peerId).eq("blocked_id",accountId).maybeSingle()
      ]);
      if(blockedByCaller.error||blockedByPeer.error)
        return json(503,{error:"Recipient device directory unavailable"},cors);
      if(blockedByCaller.data||blockedByPeer.data)
        return json(403,{error:"Private conversation unavailable"},cors);
      const readTrustedDevices=async userId=>db.from("e2ee_devices")
        .select("device_id,public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version,key_version,status")
        .eq("account_id",userId).eq("status","trusted").order("created_at",{ascending:true});
      const readHistoricalSigningKeys=async userId=>Promise.all([
        db.from("e2ee_devices")
          .select("device_id,signing_public_key_jwk,signing_fingerprint,signing_key_version,status")
          .eq("account_id",userId),
        db.from("e2ee_device_key_history")
          .select("device_id,signing_public_key_jwk,signing_fingerprint,signing_key_version")
          .eq("account_id",userId)
      ]);
      const [ownResult,peerResult,ownSigningResults,peerSigningResults]=await Promise.all([
        readTrustedDevices(accountId),readTrustedDevices(peerId),
        readHistoricalSigningKeys(accountId),readHistoricalSigningKeys(peerId)
      ]);
      if(ownResult.error||peerResult.error||ownSigningResults.some(result=>result.error)||
         peerSigningResults.some(result=>result.error))
        return json(503,{error:"Recipient device directory unavailable"},cors);
      // The peer may have no device yet (they have not opened FreeUpper since
      // default encryption shipped): the sender wraps for their own devices
      // only and re-wraps when the peer appears. Rows without a valid bound
      // signing key are filtered out rather than failing the whole lookup.
      // The caller still needs at least one valid device of their own.
      const ownDevices=(ownResult.data||[]).filter(validDevice);
      const peerDevices=(peerResult.data||[]).filter(validDevice);
      if(!ownDevices.length)
        return json(409,{error:"This device is not ready for encrypted messaging yet"},cors);
      const historicalSigningKeys=buildHistoricalSigningKeys([
        [accountId,ownSigningResults[0].data||[],ownSigningResults[1].data||[]],
        [peerId,peerSigningResults[0].data||[],peerSigningResults[1].data||[]]
      ]);
      return json(200,{conversationId,devices:[
        ...ownDevices.map(row=>({...row,account_id:accountId})),
        ...peerDevices.map(row=>({...row,account_id:peerId}))
      ],peerHasDevice:peerDevices.length>0,historicalSigningKeys},cors);
    }
    if(body.action==="list") {
      const {data,error}=await db.from("e2ee_devices")
        .select("device_id,label,public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version,status,key_version,created_at,approved_at,last_seen_at,revoked_at")
        .eq("account_id",accountId).order("created_at",{ascending:true});
      return error?json(503,{error:"Device directory unavailable"},cors):json(200,{devices:data},cors);
    }
    if(body.action==="audit") {
      const {data,error}=await db.from("e2ee_device_audit")
        .select("actor_device_id,target_device_id,event,key_fingerprint,created_at")
        .eq("account_id",accountId).order("created_at",{ascending:false}).limit(100);
      return error?json(503,{error:"Device audit unavailable"},cors):json(200,{events:data},cors);
    }
    return json(400,{error:"Unsupported action"},cors);
  } catch(error) {
    logger.error("E2EE device operation failed",error instanceof Error?error.name:"Error");
    return json(400,{error:"Device operation unavailable"},cors);
  }
};
}
