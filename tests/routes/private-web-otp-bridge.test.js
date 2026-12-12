import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../src/db/client.js';
import { getRedis } from '../../src/redis/client.js';
import { createPrivateWebBindingExperiment } from '../../src/auth/privateWebIdentityBinding.js';
import { createReviewOtpBridge } from '../fixtures/privateWebOtpBridge.js';

it('does not activate the OTP bridge by default', () => {
  expect(createReviewOtpBridge()).toBeNull();
});

describe.skipIf(process.env.PRIVATE_OTP_BRIDGE_SMOKE !== 'true')('fresh immutable web proof using the real OTP verifier', () => {
  it('binds a single successful synthetic OTP to the original generation, failing closed at each account boundary', async () => {
    expect(process.env.MONGODB_URI).toMatch(/^mongodb:\/\/127\.0\.0\.1:\d{1,5}$/);
    expect(process.env.MONGODB_NAME).toMatch(/^private_otp_bridge_test_[a-f0-9]{32}$/);
    expect(process.env.REDIS_URL).toMatch(/^redis:\/\/127\.0\.0\.1:\d{1,5}$/);
    expect(Object.keys(process.env).filter(key=>key==='REDIS_URLS'||key.startsWith('REDIS_URL_'))).toEqual([]);
    expect(process.env.JWT_SECRET?.length).toBeGreaterThanOrEqual(32);
    const db=await getDb();
    const users=db.collection('users');
    const installations=db.collection('installations');
    const person=()=>({_id:new ObjectId(),email:randomBytes(8).toString('hex')+'@example.test',status:'active',role:'user',plan:'free'});
    const [a,b,c,d,e]=Array.from({length:5},person);
    const binding=createPrivateWebBindingExperiment({enabled:true,database:async()=>db});
    const bridge=createReviewOtpBridge({enabled:true,database:async()=>db,binding});
    async function replace(user) {
      await users.deleteOne({_id:user._id});
      const next={...user,_id:new ObjectId()};
      await users.insertOne(next);
      return next;
    }
    try {
      await users.insertMany([a,b,c,d,e]);
      expect(await bridge.issueSyntheticChallenge('person@outside.invalid')).toBeNull();
      const issued=await bridge.issueSyntheticChallenge(a.email);
      const wrong=issued.otp==='111111'?'222222':'111111';
      expect(await bridge.verifySyntheticChallenge(issued.challenge,wrong)).toBeNull();
      expect(await bridge.verifySyntheticChallenge({},issued.otp)).toBeNull();
      const checks=await Promise.all(Array.from({length:8},()=>bridge.verifySyntheticChallenge(issued.challenge,issued.otp)));
      expect(checks.filter(Boolean)).toHaveLength(1);
      const bound=await binding.mint(checks.find(Boolean));
      expect(bound.valid).toBe(true);
      expect((await installations.findOne({installation_id:bound.installation.installation_id})).project_account_id.equals(a._id)).toBe(true);
      expect((await binding.verify(bound.accessToken)).accountId.equals(a._id)).toBe(true);

      const oldChallenge=await bridge.issueSyntheticChallenge(b.email);
      const replacement=await replace(b);
      expect(await bridge.verifySyntheticChallenge(oldChallenge.challenge,oldChallenge.otp)).toBeNull();
      const fresh=await bridge.issueSyntheticChallenge(replacement.email);
      const proof=await bridge.verifySyntheticChallenge(fresh.challenge,fresh.otp);
      const minted=await binding.mint(proof);
      expect(minted.valid).toBe(true);
      expect(minted.accountId.equals(replacement._id)).toBe(true);

      // Pause at the last account read before real Redis OTP consumption;
      // the binding helper then sees the original generation is no longer active.
      let swapping=false;
      const controlled={
        collection(name) {
          if(name!=='users') return db.collection(name);
          return {async findOne(...args) {
            const row=await users.findOne(...args);
            if(args[0]._id && row?._id?.equals(c._id) && !swapping) {swapping=true;await replace(c);}
            return row;
          }};
        },
      };
      const racingBridge=createReviewOtpBridge({enabled:true,database:async()=>controlled,binding});
      const racing=await racingBridge.issueSyntheticChallenge(c.email);
      expect(await racingBridge.verifySyntheticChallenge(racing.challenge,racing.otp)).toBeNull();
      expect(swapping).toBe(true);
      expect(await racingBridge.verifySyntheticChallenge(racing.challenge,racing.otp)).toBeNull();
      expect(await installations.countDocuments({account_email:c.email})).toBe(0);

      // Mongo loss after Redis consume kills the challenge rather than
      // upgrading an old proof or restoring the consumed code.
      const unavailableBinding={captureFreshSignIn:async()=>{throw new Error('fixture storage down')}};
      const breakBridge=createReviewOtpBridge({enabled:true,database:async()=>db,binding:unavailableBinding});
      const doomed=await breakBridge.issueSyntheticChallenge(d.email);
      await expect(breakBridge.verifySyntheticChallenge(doomed.challenge,doomed.otp)).rejects.toThrow('fixture storage down');
      expect(await breakBridge.verifySyntheticChallenge(doomed.challenge,doomed.otp)).toBeNull();
      expect(await installations.countDocuments({account_email:d.email})).toBe(0);

      // Simulate losing the Redis response after the actual Lua commit.
      const lost=await bridge.issueSyntheticChallenge(e.email);
      const redis=getRedis();
      const originalEval=redis.eval;
      redis.eval=async (...args)=>{
        await originalEval.apply(redis,args);
        throw new Error('fixture lost OTP operation response');
      };
      try {
        await expect(bridge.verifySyntheticChallenge(lost.challenge,lost.otp)).rejects.toThrow('fixture lost OTP operation response');
      } finally {redis.eval=originalEval;}
      expect(await bridge.verifySyntheticChallenge(lost.challenge,lost.otp)).toBeNull();
      expect(await installations.countDocuments({account_email:e.email})).toBe(0);
    } finally {
      try {await db.dropDatabase();} finally {getRedis().disconnect();await closeDb();}
    }
  },20_000);
});
