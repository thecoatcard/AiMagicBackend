import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { createPrivateWebBindingExperiment } from '../../src/auth/privateWebIdentityBinding.js';
import { createInstallationSession } from '../../src/auth/v2Session.js';
import { revokeInstallation } from '../../src/db/installations.js';
import { closeDb, getDb } from '../../src/db/client.js';
import { getRedis } from '../../src/redis/client.js';

it('does not activate by default or accept a caller-shaped sign-in proof', async () => {
  expect(createPrivateWebBindingExperiment()).toBeNull();
  const proof = createPrivateWebBindingExperiment({enabled:true,database:()=>{throw new Error('must not read')}});
  const accountId = new ObjectId();
  expect(await proof.captureFreshSignIn({accountId,email:'synthetic@example.test',method:'previous-otp'})).toBeNull();
  expect(await proof.mint({accountId,email:'synthetic@example.test',method:'fresh-otp'})).toEqual({valid:false});
});

describe.skipIf(process.env.PRIVATE_BINDING_SMOKE !== 'true')('experimental immutable web identity with real local services', () => {
  it('requires fresh proof, preserves identity over refresh, and rejects unbound, revoked or replaced generations', async () => {
    expect(process.env.MONGODB_URI).toMatch(/^mongodb:\/\/127\.0\.0\.1:\d{1,5}$/);
    expect(process.env.MONGODB_NAME).toMatch(/^private_binding_test_[a-f0-9]{32}$/);
    expect(process.env.REDIS_URL).toMatch(/^redis:\/\/127\.0\.0\.1:\d{1,5}$/);
    expect(Object.keys(process.env).filter(key=>key==='REDIS_URLS'||key.startsWith('REDIS_URL_'))).toEqual([]);
    expect(process.env.JWT_SECRET?.length).toBeGreaterThanOrEqual(32);
    const db=await getDb();
    const users=db.collection('users');
    const installations=db.collection('installations');
    const person=()=>({_id:new ObjectId(),email:randomBytes(8).toString('hex')+'@example.test',status:'active',role:'user',plan:'free'});
    const [a,b,c,d,e]=Array.from({length:5},person);
    let now=Date.now();
    const proofFor=(api,user)=>api.captureFreshSignIn({accountId:user._id,email:user.email,method:'fresh-otp'});
    const replace=async user=>{
      await users.deleteOne({_id:user._id});
      const next={...user,_id:new ObjectId()};
      await users.insertOne(next);
      return next;
    };
    const api=createPrivateWebBindingExperiment({enabled:true,database:async()=>db,clock:()=>now});
    try {
      await users.insertMany([a,b,c,d,e]);
      const direct=await createInstallationSession({accountEmail:b.email,role:'user',product:'web',platform:'web',version:'unbound-test'});
      expect(await api.verify(direct.accessToken)).toEqual({valid:false});
      expect(await api.refresh(direct.refreshToken)).toEqual({valid:false});

      const permit=await proofFor(api,a);
      const races=await Promise.all([api.mint(permit),api.mint(permit)]);
      expect(races.filter(result=>result.valid)).toHaveLength(1);
      const bound=races.find(result=>result.valid);
      const installation=await installations.findOne({installation_id:bound.installation.installation_id});
      expect(installation.project_account_id.equals(a._id)).toBe(true);
      expect((await api.verify(bound.accessToken)).accountId.equals(a._id)).toBe(true);
      const renewed=await api.refresh(bound.refreshToken);
      expect(renewed.valid).toBe(true);
      expect(renewed.accountId.equals(a._id)).toBe(true);
      expect(renewed.installation.installation_id).toBe(bound.installation.installation_id);
      expect((await api.verify(renewed.accessToken)).accountId.equals(a._id)).toBe(true);
      await revokeInstallation(bound.installation.installation_id,'fixture_revoked');
      expect(await api.verify(renewed.accessToken)).toEqual({valid:false}); // Warm v2 cache cannot bypass it.
      expect(await api.refresh(renewed.refreshToken)).toEqual({valid:false});

      const pending=await proofFor(api,c);
      const replacement=await replace(c);
      expect(await api.mint(pending)).toEqual({valid:false});
      expect(await installations.countDocuments({account_email:replacement.email})).toBe(0);
      const reauth = await api.mint(await proofFor(api,replacement));
      expect(reauth.valid).toBe(true);
      expect(reauth.accountId.equals(replacement._id)).toBe(true);

      const expiring=await proofFor(api,d);
      now+=60_000;
      expect(await api.mint(expiring)).toEqual({valid:false});

      // Force the safety invariant across rotation: the first valid read sees
      // the original generation and replacement commits before the next step.
      const mid=await api.mint(await proofFor(api,e));
      expect(mid.valid).toBe(true);
      let swapped=false;
      const controlled={
        collection(name) {
          if (name!=='users') return db.collection(name);
          return { async findOne(...args) {
            const row=await users.findOne(...args);
            if (!swapped && row?._id?.equals(e._id)) {swapped=true;await replace(e);}
            return row;
          }};
        },
      };
      const race=createPrivateWebBindingExperiment({enabled:true,database:async()=>controlled});
      expect(await race.refresh(mid.refreshToken)).toEqual({valid:false});
      expect(swapped).toBe(true);
      expect(await api.verify(mid.accessToken)).toEqual({valid:false});
      expect((await installations.findOne({installation_id:mid.installation.installation_id})).project_account_id.equals(e._id)).toBe(true);
    } finally {
      try { await db.dropDatabase(); } finally { getRedis().disconnect(); await closeDb(); }
    }
  },20_000);
});
