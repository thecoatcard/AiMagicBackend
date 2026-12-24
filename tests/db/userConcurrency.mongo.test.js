import { randomBytes, randomUUID } from 'node:crypto';
import { config } from '../../src/config.js';
import { GridFSBucket, MongoClient, ObjectId } from 'mongodb';
import { Readable } from 'node:stream';
import { credentialMatchesAccount } from '../../src/auth/credentialIdentity.js';
import { ensureSharedRedisPrimary, redisPrimaryIdentity } from '../../src/redis/primaryAuthority.js';
import { claimGatewayRetryPlan, expireGatewayRetryPlan, stageGatewayRetryPlan } from '../../src/db/admissions.js';
import { createDeveloperKey, listDeveloperKeys } from '../../src/db/developerApiKeys.js';
import { stageTicketUpload, sweepTicketAttachments } from '../../src/db/ticketAttachments.js';
import { appendMessage, createTicket, deleteTicket, ensureTicketIndexes, getTicketById, listTickets } from '../../src/db/tickets.js';
import Fastify from 'fastify';
import jwt from 'jsonwebtoken';
import { runBatchExecutionOnce } from '../../src/queue/batchExecution.js';
import { composioRoutes } from '../../src/routes/composio.js';
import { chargeBatchUsage } from '../../src/db/batchUsageSettlement.js';
import { chargeLegacyUsage, finishLegacyRefund, stageLegacyUsageRefund } from '../../src/db/legacyUsageReceipts.js';
import { runBatchRefundPage } from '../../src/queue/batchRefundSettlement.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureUserIndexes, getOrCreateUser, getPublicUser, getReferralOverviewCounts, giftPremium, deleteUser, getUser, checkAndRewardReferrer, revertExpiredPremiums } from '../../src/db/users.js';

let client;
let db;
vi.mock('../../src/db/client.js', () => ({ getDb: () => db }));

async function fixtureComposioAuth(email,accountObjectId) {
  const accountId=String(accountObjectId),installationId=randomUUID(),product='flow';
  const secret=randomBytes(32).toString('base64url');
  await db.collection('installations').insertOne({account_email:email,account_id:accountId,installation_id:installationId,product,state:'active',revoked_at:null});
  const token=jwt.sign({typ:'gateway_access_v2',email,account_id:accountId,installation_id:installationId,product},secret,{audience:'gateway',expiresIn:'15m'});
  const hook=async request=>{request.user={email,accountId,installationId,product,sessionVersion:'v2'};request.headers.authorization='Bearer '+token;};
  const validateConnectionIdentity=async raw=>{
    try{
      const p=jwt.verify(raw,secret,{audience:'gateway'});
      if(p.typ!=='gateway_access_v2'||p.account_id!==accountId||p.installation_id!==installationId)return {valid:false};
      const account=await db.collection('users').findOne({_id:accountObjectId,status:'active'});
      const install=await db.collection('installations').findOne({account_id:accountId,installation_id:installationId,product,state:'active',revoked_at:null});
      return account&&install?{valid:true,email,accountId,verifiedAccountId:accountId,installationId,product}:{valid:false};
    }catch{return {valid:false};}
  };
  return {hook,validateConnectionIdentity};
}
const uri = process.env.GATEWAY_TEST_MONGO_URL;
describe.skipIf(!uri)('account changes with disposable MongoDB', () => {
  const originalPepper = config.developerKeyPepper;
  beforeAll(async () => {
    const url = new URL(uri);
    if (url.hostname !== '127.0.0.1' || !url.port) throw new Error('Use a dedicated loopback MongoDB fixture');
    client = await new MongoClient(uri).connect();
    db = client.db('account_test_' + randomUUID());
    config.developerKeyPepper = randomBytes(48).toString('base64url');
    await ensureUserIndexes();
  });
  afterAll(async () => {
    config.developerKeyPepper = originalPepper;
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
    expect(await getReferralOverviewCounts(referrer.email)).toEqual({ referral_count: 1, premium_referrals_count: 0 });
    expect((await getPublicUser(referrer.email)).referral_count).toBe(1);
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

  it('stacks simultaneous gifts on top of a finite entitlement and leaves lifetime access open-ended', async () => {
    const users = db.collection('users');
    const giver = 'extension-giver@example.org';
    const recipient = 'extension-recipient@example.org';
    const lifetime = 'extension-lifetime@example.org';
    const expiry = new Date(Date.now() + 90 * 86400 * 1000);
    await users.insertMany([
      { email: giver, plan: 'premium', gift_count: 3 },
      { email: recipient, plan: 'premium', premium_expires_at: expiry, status: 'blocked' },
      { email: lifetime, plan: 'premium' },
    ]);
    await Promise.all([giftPremium(giver, recipient), giftPremium(giver, recipient)]);
    expect(await users.findOne({ email: recipient })).toMatchObject({
      status: 'blocked', premium_expires_at: new Date(expiry.getTime() + 60 * 86400 * 1000),
    });
    await giftPremium(giver, lifetime);
    expect(await users.findOne({ email: lifetime })).not.toHaveProperty('premium_expires_at');
  });

  it('aborts a gift without consuming the debit when Mongo refuses the recipient write', async () => {
    const users = db.collection('users');
    const giver = 'transaction-source@example.invalid';
    const receiver = 'validator-rejected@example.invalid';
    await users.insertOne({ email: giver, plan: 'premium', gift_count: 1 });
    await db.command({ collMod: 'users', validator: { email: { $ne: receiver } } });
    try {
      await expect(giftPremium(giver, receiver)).rejects.toMatchObject({ code: 121 });
      expect(await users.findOne({ email: giver })).toMatchObject({ gift_count: 1 });
      expect(await users.findOne({ email: receiver })).toBeNull();
    } finally { await db.command({ collMod: 'users', validator: {} }); }
  });

  it('permits only one concurrent durable batch dispatch and recovers its stored result', async () => {
    const id = randomUUID();
    const job = { id, attemptsStarted: 1, attemptsMade: 0,
      data: { userEmail: 'mongo-batch@example.invalid', batchId: randomUUID(), requestId: id, prompt: 'Synthetic fixture' } };
    const done = Promise.withResolvers();
    const started = Promise.withResolvers();
    const output = { request_id: id, text: 'mocked result' };
    const dispatch = vi.fn(() => { started.resolve(); return done.promise; });
    const first = runBatchExecutionOnce(job, dispatch);
    try {
      await Promise.race([started.promise, first]);
      await expect(runBatchExecutionOnce({ ...job, attemptsStarted: 2 }, dispatch)).rejects.toMatchObject({ code: 'BATCH_EXECUTION_UNCONFIRMED' });
    } finally { done.resolve(output); await first.catch(() => {}); }
    await expect(first).resolves.toEqual(output);
    await expect(runBatchExecutionOnce({ ...job, attemptsStarted: 3 }, dispatch)).resolves.toEqual(output);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('settles a prepaid batch refund once after the Redis response is interrupted', async () => {
    const users = db.collection('users');
    const email = 'batch-refund@example.invalid';
    const id = randomUUID();
    const batchId = randomUUID();
    await users.insertOne({ email, plan: 'free', usage: { total_requests: 5 } });
    const charge = () => chargeBatchUsage({ batchId, userEmail: email, jobIds: [id] });
    await expect(charge()).resolves.toBe(true);
    await expect(charge()).resolves.toBe(true);
    expect((await users.findOne({ email })).usage.total_requests).toBe(6);
    await expect(runBatchExecutionOnce({
      id, attemptsMade: 0, attemptsStarted: 1, data: {
        batchId, userEmail: email, requestId: id, prompt: 'synthetic', legacyQuotaWindow: { dailyWindow: 'fixture' },
      },
    }, async () => ({ error: 'fixture limit', httpStatus: 429 }))).rejects.toMatchObject({ code: 'BATCH_PROVIDER_FAILED' });
    const settleRedis = vi.fn().mockRejectedValueOnce(new Error('Fixture Redis unavailable')).mockResolvedValueOnce('credited');
    expect(await runBatchRefundPage({ db, settleRedis })).toEqual({ credited: 0, needsReview: 0, retry: 1 });
    expect((await users.findOne({ email })).usage.total_requests).toBe(5);
    const later = new Date(Date.now() + 30_000);
    expect(await runBatchRefundPage({ db, settleRedis, now: later })).toEqual({ credited: 1, needsReview: 0, retry: 0 });
    expect((await users.findOne({ email })).usage.total_requests).toBe(5);
    expect(await runBatchRefundPage({ db, settleRedis, now: later })).toEqual({ credited: 0, needsReview: 0, retry: 0 });
    expect(settleRedis).toHaveBeenCalledTimes(2);
  });

  it('projects a bounded preview and pages across legacy and transactional ticket messages', async () => {
    await ensureTicketIndexes();
    const ticketId = new ObjectId();
    const userEmail = 'paged-ticket@example.invalid';
    const now = new Date();
    const docs = db.collection('tickets');
    const messages = Array.from({ length: 125 }, (_, i) => ({ role: 'user', text: 'legacy ' + i, created_at: now }));
    await docs.insertOne({ _id: ticketId, user_email: userEmail, status: 'open', subject: 'Synthetic ticket', messages, created_at: now });
    await Promise.all([
      appendMessage(ticketId.toHexString(), { role: 'owner', text: 'A'.repeat(800) }),
      appendMessage(ticketId.toHexString(), { role: 'user', text: 'B'.repeat(800) }),
    ]);
    const parent = await docs.findOne({ _id: ticketId });
    expect(parent.messages).toHaveLength(125);
    expect(parent.message_count).toBe(127);
    const list = await listTickets({ userEmail });
    expect(list.total).toBe(1);
    expect(list.tickets[0].message_count).toBe(127);
    expect(list.tickets[0].messages).toHaveLength(1);
    expect(list.tickets[0].messages[0].text).toHaveLength(512);
    const boundary = await getTicketById(ticketId.toHexString(), { offset: 124, limit: 2 });
    expect(boundary.messages.map(item => item.text.slice(0, 10))).toEqual(['legacy 124', parent.last_message.role === 'user' ? 'A'.repeat(10) : 'B'.repeat(10)]);
    expect(boundary).toMatchObject({ message_count: 127, message_offset: 124, next_message_offset: 126 });
    const last = await getTicketById(ticketId.toHexString(), { offset: 126, limit: 10 });
    expect(last.messages[0].text).toHaveLength(800);
    expect(last.next_message_offset).toBeNull();
    expect((await getTicketById(ticketId.toHexString())).messages).toHaveLength(127);

    // An old replica must not silently shift which attachment a message number selects.
    await docs.updateOne({ _id: ticketId }, { $push: { messages: { role: 'user', text: 'old writer', created_at: now } } });
    await expect(getTicketById(ticketId.toHexString(), { offset: 125, limit: 1 }))
      .rejects.toMatchObject({ code: 'TICKET_LOOKUP_UNAVAILABLE' });
    await expect(appendMessage(ticketId.toHexString(), { role: 'owner', text: 'do not misnumber' })).rejects.toThrow('incompatible writer');
    await expect(deleteTicket(ticketId.toHexString())).resolves.toBe(true);
    expect(await db.collection('ticket_messages').countDocuments({ ticket_id: ticketId })).toBe(0);
  });

  it('keeps linked GridFS files, sweeps expired stages, and sweeps attachments when their ticket is deleted', async () => {
    const bucket = new GridFSBucket(db, { bucketName: 'tools_files' });
    const files = db.collection('tools_files.files');
    const chunks = db.collection('tools_files.chunks');
    const ticketId = new ObjectId().toHexString();
    const email = 'fixture-ticket-owner@example.invalid';
    const stage = async (id, type) => stageTicketUpload(bucket, {
      filename: 'fixture.png', file: Readable.from([Buffer.from('synthetic image bytes')]),
    }, { ticketId: id, uploader: email, type, contentType: 'image/png' });
    const root = await stage(ticketId, 'ticket_screenshot');
    const abandoned = await stage(new ObjectId().toHexString(), 'ticket_screenshot');
    const interrupted = new ObjectId();
    await db.collection('ticket_attachment_receipts').insertOne({
      _id: interrupted, ticket_id: new ObjectId(), uploader: email,
      type: 'ticket_screenshot', state: 'uploading', sweep_at: new Date(0),
    });
    await chunks.insertOne({ files_id: interrupted, n: 0, data: Buffer.from('incomplete fixture') });
    await expect(createTicket({
      userEmail: email, subject: 'Wrong ticket fixture', description: 'Synthetic', ticketId: new ObjectId().toHexString(), screenshotId: root,
    })).rejects.toThrow('ownership was not confirmed');
    const reply = await stage(ticketId, 'chat_image');
    const uploaded = [root, reply].map(id => new ObjectId(id));
    const ticket = await createTicket({ userEmail: email, subject: 'Fixture', description: 'Synthetic message', ticketId, screenshotId: root });
    expect(ticket.id).toBe(ticketId);
    expect((await appendMessage(ticketId, { role: 'user', text: 'Reply', uploader: email, screenshotId: reply })).message_count).toBe(2);

    const later = new Date(Date.now() + 20 * 60_000);
    expect(await sweepTicketAttachments({ now: later })).toMatchObject({ removed: 2, retry: 0 });
    expect(await chunks.countDocuments({ files_id: interrupted })).toBe(0);
    expect(await files.countDocuments({ _id: { $in: uploaded } })).toBe(2);
    expect(await chunks.countDocuments({ files_id: new ObjectId(abandoned) })).toBe(0);

    await expect(deleteTicket(ticketId)).resolves.toBe(true);
    expect(await sweepTicketAttachments({ now: later })).toMatchObject({ removed: 2, retry: 0 });
    expect(await files.countDocuments({ _id: { $in: uploaded } })).toBe(0);
    expect(await chunks.countDocuments({ files_id: { $in: uploaded } })).toBe(0);
    expect(await sweepTicketAttachments({ now: later })).toMatchObject({ removed: 0, retry: 0 });
  });

  it('does not remove a shared-bucket object whose metadata does not prove it is ticket media', async () => {
    const id = new ObjectId();
    const ticketId = new ObjectId();
    const email = 'legacy-attachment-owner@example.invalid';
    await db.collection('tools_files.files').insertOne({ _id: id, metadata: { type: 'payment_qr', user: email } });
    await db.collection('tickets').insertOne({ _id: ticketId, user_email: email, screenshot_id: id });
    await expect(deleteTicket(ticketId.toHexString())).resolves.toBe(true);
    expect(await sweepTicketAttachments({ now: new Date(Date.now() + 1000) })).toMatchObject({ removed: 0, needsReview: 1, retry: 0 });
    expect(await db.collection('tools_files.files').countDocuments({ _id: id })).toBe(1);
  });

  it('allows one Composio session create across two servers using real MongoDB', async () => {
    const email = 'mongo-composio@example.invalid';
    const { insertedId } = await db.collection('users').insertOne({ email, plan: 'free',status:'active' });
    const fixture=await fixtureComposioAuth(email,insertedId);
    const owner = `aimagic_${insertedId.toString()}`;
    // SDK 0.33 independently supplies the owner and explicit private policy.
    const session = { sessionId: 'mocked-owned-session', config: { user_id: owner, instant: false }, toolkits: async () => ({ items: [], cursor: null }) };
    const ready = Promise.withResolvers();
    const started = Promise.withResolvers();
    const create = vi.fn(() => { started.resolve(); return ready.promise; });
    const use = vi.fn(async () => session);
    const open = async () => {
      const app = Fastify();
      app.addHook('onRequest',fixture.hook);
      await app.register(composioRoutes,{client:{create,use},validateConnectionIdentity:fixture.validateConnectionIdentity});
      return app;
    };
    const first = await open();
    const second = await open();
    const route = '/v1/composio/toolkits';
    const initializing = first.inject(route);
    try {
      await Promise.race([started.promise, initializing]);
      const waiting = await second.inject(route);
      expect(waiting.json().code).toBe('COMPOSIO_SESSION_PENDING');
      ready.resolve(session);
      expect((await initializing).statusCode).toBe(200);
      expect((await second.inject(route)).statusCode).toBe(200);
      expect(create).toHaveBeenCalledExactlyOnceWith(owner, { instant: false }, expect.objectContaining({ maxRetries: 0 }));
      expect(use).toHaveBeenCalledExactlyOnceWith(session.sessionId, undefined, expect.objectContaining({ maxRetries: 0 }));
    } finally { ready.resolve(session); await Promise.all([first.close(), second.close()]); }
  });

  it('adopts a durably recorded known Composio ID exactly once across two servers and never clears unknown legacy claims',async()=>{
    const email='mongo-composio-recovery@example.invalid';
    const {insertedId}=await db.collection('users').insertOne({email,status:'active'});
    const fixture=await fixtureComposioAuth(email,insertedId);
    const owner='aimagic_'+String(insertedId),id='fixture-known-composio-session';
    const sessions=db.collection('composio_sessions');
    await sessions.insertOne({_id:owner,setupClaim:{id:randomUUID(),startedAt:new Date(0),stage:'persist_session',candidateSessionId:id}});
    const create=vi.fn(),use=vi.fn(async()=>({sessionId:id,config:{user_id:owner,instant:false},toolkits:async()=>({items:[],cursor:null})}));
    const open=async()=>{
      const app=Fastify();app.addHook('onRequest',fixture.hook);
      await app.register(composioRoutes,{client:{create,use},validateConnectionIdentity:fixture.validateConnectionIdentity});return app;
    };
    const a=await open(),b=await open();
    try{
      const results=await Promise.all([a.inject('/v1/composio/toolkits'),b.inject('/v1/composio/toolkits')]);
      expect(results.map(x=>x.statusCode)).toEqual([200,200]);
      const saved=await sessions.findOne({_id:owner});
      expect(saved.sessionId).toBe(id);expect(saved.setupClaim).toBeUndefined();
      expect(create).not.toHaveBeenCalled();
      const pending={id:randomUUID(),startedAt:new Date(0)};
      await sessions.updateOne({_id:owner},{$set:{setupClaim:pending}});
      use.mockClear();
      const blocked=await a.inject('/v1/composio/toolkits');
      expect(blocked.statusCode).toBe(503);expect(blocked.json().code).toBe('COMPOSIO_SESSION_UNCONFIRMED');
      expect((await sessions.findOne({_id:owner})).setupClaim).toEqual(pending);
      expect(create).not.toHaveBeenCalled();expect(use).not.toHaveBeenCalled();
    }finally{await Promise.all([a.close(),b.close()]);}
  });

  it('retires stable and legacy credentials and never binds them to a replacement account', async () => {
    const users = db.collection('users');
    const email = 'retirement-fixture@example.invalid';
    const old = await users.insertOne({ email, plan: 'free', status: 'active' });
    const accountId = old.insertedId.toHexString();
    const scope = { account_email: email, account_id: accountId, revoked_at: null };
    await db.collection('installations').insertOne({ ...scope, installation_id: randomUUID(), state: 'active' });
    await db.collection('refresh_tokens').insertOne({ account_email: email, revoked_at: null, family_id: randomUUID() });
    const original = await createDeveloperKey({ accountEmail: email, accountId, name: 'Retiring fixture' });
    await expect(deleteUser(email.toUpperCase())).resolves.toBe(true);
    expect((await db.collection('installations').findOne({ account_email: email })).state).toBe('revoked');
    expect((await db.collection('refresh_tokens').findOne({ account_email: email })).revoked_at).toBeInstanceOf(Date);
    expect(await db.collection('developer_api_keys').findOne({ key_id: original.record.key_id }))
      .toMatchObject({ revoked_at: expect.any(Date), revocation_reason: 'account_retired' });
    const second = await users.insertOne({ email, plan: 'free', status: 'active' });
    const fresh = await getUser(email, { authOnly: true });
    expect(fresh).toMatchObject({ _id: second.insertedId, has_retirement: true });
    expect(credentialMatchesAccount(accountId, fresh)).toBe(false);
    expect(credentialMatchesAccount(undefined, fresh)).toBe(false);
    await expect(createDeveloperKey({ accountEmail: email, accountId, name: 'Stale fixture writer' }))
      .rejects.toThrow('account changed');
    const newId = second.insertedId.toHexString();
    const replacement = await createDeveloperKey({ accountEmail: email, accountId: newId, name: 'Current fixture' });
    expect(credentialMatchesAccount(replacement.record.account_id, fresh)).toBe(true);
    expect((await listDeveloperKeys(email, { accountId: newId, retired: true })).map(row => row.key_id))
      .toEqual([replacement.record.key_id]);
  });

  it('uses a real Mongo fence for retry handoff expiry and late claims', async () => {
    const col = db.collection('gateway_requests');
    const requestId = randomUUID();
    const token = randomUUID();
    await col.insertOne({ request_id: requestId, state: 'DISPATCHING' });
    expect(await stageGatewayRetryPlan({ requestId, token, priorAttemptId: randomUUID(), attemptNumber: 2 }))
      .toMatchObject({ status: 'transitioned' });
    expect(await expireGatewayRetryPlan({ requestId, token })).toMatchObject({ status: 'not_found_or_state_changed' });
    await col.updateOne({ request_id: requestId }, { $set: { 'retry_plan.expires_at': new Date(0) } });
    const [late, recovery] = await Promise.all([
      claimGatewayRetryPlan({ requestId, token, attemptNumber: 2 }), expireGatewayRetryPlan({ requestId, token }),
    ]);
    expect(late.status).toBe('not_found_or_state_changed');
    expect(recovery).toMatchObject({ status: 'transitioned', admission: { state: 'UNRESOLVED' } });
    expect(await col.findOne({ request_id: requestId })).toMatchObject({ unresolved_reason: 'retry_plan_expired' });
  });

  it('commits each legacy charge and refund once and never adjusts a replacement account', async () => {
    const users = db.collection('users');
    const email = 'legacy-usage@example.invalid';
    const original = await users.insertOne({ email, plan: 'free', status: 'active', usage: { total_requests: 4 } });
    const id = randomUUID().replaceAll('-', '').repeat(2);
    await expect(chargeLegacyUsage({ id, email, count: 2 })).resolves.toBe(true);
    await expect(chargeLegacyUsage({ id, email, count: 2 })).resolves.toBe(true);
    expect((await users.findOne({ email })).usage.total_requests).toBe(6);
    const credits = await Promise.all([stageLegacyUsageRefund(id, email), stageLegacyUsageRefund(id, email)]);
    expect(credits.every(entry => entry.usage_credit === 'credited')).toBe(true);
    expect((await users.findOne({ email })).usage.total_requests).toBe(4);
    await finishLegacyRefund(id, 'not_charged');
    expect(await stageLegacyUsageRefund(id)).toBeNull();

    const oldId = randomUUID().replaceAll('-', '').repeat(2);
    await expect(chargeLegacyUsage({ id: oldId, email, count: 1 })).resolves.toBe(true);
    await users.deleteOne({ _id: original.insertedId });
    await users.insertOne({ email, plan: 'free', status: 'active', usage: { total_requests: 3 } });
    expect((await stageLegacyUsageRefund(oldId, email)).usage_credit).toBe('account_or_balance_unavailable');
    expect((await users.findOne({ email })).usage.total_requests).toBe(3);
  });

  it('fences independently configured Redis primaries across real Mongo replicas', async () => {
    const primary = 'redis://old-fixture-password@fixture-primary.invalid:6379/0';
    const alternate = 'redis://fixture-secondary.invalid:6379';
    expect(redisPrimaryIdentity(primary)).toBe(redisPrimaryIdentity('rediss://new-fixture-password@fixture-primary.invalid:6379?db=0'));
    const outcomes = await Promise.allSettled([
      ensureSharedRedisPrimary(primary, { db }), ensureSharedRedisPrimary(alternate, { db }),
    ]);
    expect(outcomes.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    const firstWon = outcomes[0].status === 'fulfilled';
    await expect(ensureSharedRedisPrimary(firstWon ? primary : alternate, { db })).resolves.toBe(true);
    await expect(ensureSharedRedisPrimary(firstWon ? alternate : primary, { db })).rejects.toThrow('differs');
    const topology = await db.collection('redis_authority').findOne({ _id: 'application_primary' });
    expect(topology.fingerprint).toHaveLength(64);
    expect(JSON.stringify(topology)).not.toContain('fixture-password');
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
