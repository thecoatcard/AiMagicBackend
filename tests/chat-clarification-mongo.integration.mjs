import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { createMongoClarifications } from '../src/services/chat-clarification-mongo.js';

const { MongoClient } = createRequire(import.meta.url)(process.env.TEST_MONGO_DRIVER || 'mongodb');
const uri = process.env.TEST_MONGO_URI;
assert.match(uri || '', /^mongodb:\/\/127\.0\.0\.1:\d+\/?$/);
const a = new MongoClient(uri);
const b = new MongoClient(uri);
const database = 'clarification_synthetic_' + process.pid;
const scope = { ownerId: 'alice', workspaceId: 'w1', runId: 'r1' };
const question = { questionId: 'q', revision: 1 };
const answer = { ...question, kind: 'answer', answerId: 'yes', submissionId: 'sub1' };
const cancel = { ...question, kind: 'cancel', submissionId: 'sub2' };
try {
  const x = createMongoClarifications(a.db(database).collection('clarifications'));
  const y = createMongoClarifications(b.db(database).collection('clarifications'));
  await x.ensureIndexes();
  assert.deepEqual((await Promise.all([x.open(scope, question, ['yes']), y.open(scope, question, ['yes'])])).sort(), [false, true]);

  assert.deepEqual(Object.keys(await x.current(scope)).sort(), ['choiceIds', 'expiresAt', 'questionId', 'revision']);
  assert.equal(await y.current({ ...scope, ownerId: 'other' }), null);
  assert.deepEqual(await y.submit({ ...scope, workspaceId: 'other' }, answer), { outcome: 'not-found' });
  assert.deepEqual(await y.submit(scope, { ...answer, revision: 2 }), { outcome: 'stale' });

  const same = await Promise.all([x.submit(scope, answer), y.submit(scope, answer)]);
  assert.deepEqual(same.map((r) => r.outcome).sort(), ['answer-replay', 'answered']);
  assert.match(same[0].receiptId, /^[a-f\d-]{36}$/);
  assert.equal(same[0].receiptId, same[1].receiptId);
  assert.deepEqual(await y.submit(scope, { ...answer, submissionId: 'other' }), { outcome: 'conflict' });

  const run2 = { ...scope, runId: 'r2' };
  assert.equal(await x.open(run2, question, ['yes']), true);
  const race = (await Promise.all([x.submit(run2, answer), y.submit(run2, cancel)])).sort((l, r) => l.outcome.localeCompare(r.outcome));
  assert.equal(race[1].outcome, 'conflict');
  assert.ok(['answered', 'cancelled'].includes(race[0].outcome));

  const run3 = { ...scope, runId: 'r3' };
  assert.equal(await x.open(run3, question, ['yes']), true);
  const another = await y.submit(run3, answer);
  assert.notEqual(another.receiptId, same[0].receiptId);
  assert.equal(another.outcome, 'answered');

  const expiring = { ...scope, runId: 'expiring' };
  assert.equal(await x.open(expiring, question, ['yes'], 40), true);
  await delay(70);
  assert.equal(await y.current(expiring), null);
  assert.deepEqual(await y.submit(expiring, { ...answer, now: new Date(0), ownerId: 'other' }), { outcome: 'expired' });
  const replayExpiry = { ...scope, runId: 'replay-expiry' };
  assert.equal(await x.open(replayExpiry, question, ['yes'], 500), true);
  assert.equal((await y.submit(replayExpiry, answer)).outcome, 'answered');
  await delay(550);
  assert.deepEqual(await y.submit(replayExpiry, answer), { outcome: 'expired' });
  console.log('Mongo synthetic checks passed: unique open and receipts, two-client CAS and replay, cancellation race, foreign redaction and server-time expiry.');
} finally {
  try { await a.db(database).dropDatabase(); } finally { await Promise.all([a.close(), b.close()]); }
}
