import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureUserIndexes, getOrCreateUser, getPublicUser, giftPremium, checkAndRewardReferrer, revertExpiredPremiums } from '../../src/db/users.js';

let client;
let db;
vi.mock('../../src/db/client.js', () => ({ getDb: () => db }));

const uri = process.env.GATEWAY_TEST_MONGO_URL;
describe.skipIf(!uri)('account changes with disposable MongoDB', () => {
  beforeAll(async () => {
    const url = new URL(uri);
    if (url.hostname !== '127.0.0.1' || !url.port) throw new Error('Use a dedicated loopback MongoDB fixture');
    client = await new MongoClient(uri).connect();
    db = client.db('account_test_' + randomUUID());
    await ensureUserIndexes();
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it('reuses existing accounts and creates only one account across email casing variants', async () => {
    const users = db.collection('users');
    const originalEmail = 'Legacy.Owner@Example.org';
    const legacy = await users.insertOne({ email: originalEmail, role: 'owner', plan: 'premium' });
    const user = await getOrCreateUser(originalEmail.toLowerCase());
    expect(user).toMatchObject({ email: originalEmail, role: 'owner', plan: 'premium' });
    expect(await users.findOne({ _id: legacy.insertedId })).toHaveProperty('last_login');
    expect(await users.countDocuments({ email: originalEmail.toLowerCase() })).toBe(0);

    const results = await Promise.all(['First@Example.org', 'first@example.org', 'FIRST@example.org'].map(email => getOrCreateUser(email)));
    expect(results.map(account => account.email)).toEqual(Array(3).fill('first@example.org'));
    expect(await users.countDocuments({ email: 'first@example.org' }, { collation: { locale: 'en', strength: 2 } })).toBe(1);
  });

  it('counts one new referral and preserves the gift balance of legacy accounts', async () => {
    const users = db.collection('users');
    await users.insertOne({ email: 'referrer@example.org', gift_count: 3, previous_otp: 'fixture', previous_otp_expires_at: new Date() });
    const referrer = await getOrCreateUser('referrer@example.org');
    expect(referrer.gift_count).toBe(3);
    const profile = await getPublicUser(referrer.email);
    expect(profile).not.toHaveProperty('previous_otp');
    expect(profile).not.toHaveProperty('previous_otp_expires_at');
    await Promise.all(Array.from({ length: 4 }, () => getOrCreateUser('new@example.org', referrer.referral_code)));
    expect(await users.countDocuments({ email: 'new@example.org' })).toBe(1);
    expect((await users.findOne({ email: referrer.email })).referral_count).toBe(1);
  });

  it('credits a referral milestone once and consumes only the available gift', async () => {
    const users = db.collection('users');
    const giver = 'giver@example.org';
    await users.insertOne({ email: giver, plan: 'premium' });
    await users.insertMany(Array.from({ length: 5 }, (_, i) => ({ email: i + '@example.org', referred_by: giver, plan: 'premium' })));
    await Promise.all([checkAndRewardReferrer(giver), checkAndRewardReferrer(giver)]);
    expect((await users.findOne({ email: giver })).gift_count).toBe(1);
    const receiver = 'recipient@example.org';
    await users.insertOne({ email: receiver, status: 'blocked' });
    const outcomes = await Promise.allSettled([giftPremium(giver, receiver), giftPremium(giver, receiver)]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await users.findOne({ email: giver })).gift_count).toBe(0);
    expect((await users.findOne({ email: receiver })).status).toBe('blocked');
  });

  it('downgrades only expired subscriptions', async () => {
    const users = db.collection('users');
    await users.insertMany([
      { email: 'expired@example.org', plan: 'premium', premium_expires_at: new Date(0) },
      { email: 'renewed@example.org', plan: 'premium', premium_expires_at: new Date(Date.now() + 86400000) },
    ]);
    expect(await revertExpiredPremiums()).toEqual({ reverted: 1, emails: ['expired@example.org'] });
    expect((await users.findOne({ email: 'renewed@example.org' })).plan).toBe('premium');
  });
});
