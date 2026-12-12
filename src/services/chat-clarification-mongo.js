import { randomUUID } from 'node:crypto';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const LIVE = { $expr: { $gt: ['$expiresAt', '$$NOW'] } };
const isId = (value) => typeof value === 'string' && ID.test(value);
const validScope = (scope) => scope && [scope.ownerId, scope.workspaceId, scope.runId].every(isId);
const validQuestion = (input) => input && isId(input.questionId) && Number.isSafeInteger(input.revision) && input.revision > 0;

function key({ ownerId, workspaceId, runId }) {
  return { ownerId, workspaceId, runId };
}

/** Private persistence experiment. Scope is verified upstream, never from a request body. */
export function createMongoClarifications(collection) {
  return {
    async ensureIndexes() {
      await collection.createIndex({ ownerId: 1, workspaceId: 1, runId: 1 }, { unique: true });
      await collection.createIndex({ ticketId: 1 }, { unique: true });
    },

    async open(scope, question, choiceIds, lifetimeMs = 300_000) {
      if (!validScope(scope) || !validQuestion(question) ||
          !Array.isArray(choiceIds) || choiceIds.length < 1 || choiceIds.length > 8 ||
          !choiceIds.every(isId) || new Set(choiceIds).size !== choiceIds.length ||
          !Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > 86_400_000) return false;

      const ticketId = randomUUID();
      try {
        // Ensure the unique indexes are installed before accepting opens. A new
        // ticket cannot match an existing row; a second open fails the scope index.
        const result = await collection.updateOne({ ...key(scope), ticketId }, [{
          $set: { questionId: question.questionId, revision: question.revision, choiceIds,
            status: 'pending', expiresAt: { $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: lifetimeMs } },
          },
        }], { upsert: true });
        return result.upsertedCount === 1;
      } catch (error) {
        if (error?.code === 11000) return false;
        throw error;
      }
    },

    async current(scope) {
      if (!validScope(scope)) return null;
      return collection.findOne({ ...key(scope), status: 'pending', ...LIVE }, {
        projection: { _id: 0, questionId: 1, revision: 1, choiceIds: 1, expiresAt: 1 },
      });
    },

    async submit(scope, input) {
      if (!validScope(scope)) return { outcome: 'not-found' };
      if (!validQuestion(input) || !isId(input.submissionId) ||
          !['answer', 'cancel'].includes(input.kind) || (input.kind === 'answer' && !isId(input.answerId))) {
        return { outcome: 'invalid' };
      }

      const binding = { ...key(scope), questionId: input.questionId, revision: input.revision };
      const answered = input.kind === 'answer';
      const status = answered ? 'answered' : 'cancelled';
      const match = { ...binding, ...LIVE, status: 'pending', ...(answered ? { choiceIds: input.answerId } : {}) };
      const terminal = { status, submissionId: input.submissionId, ...(answered ? { answerId: input.answerId } : {}) };
      // One server-side, expiry-gated CAS. Do not turn this receipt into execution authority.
      const changed = await collection.findOneAndUpdate(match, { $set: terminal, $currentDate: { settledAt: true } }, {
        returnDocument: 'after', projection: { _id: 0, ticketId: 1 },
      });
      if (changed) return answered ? { outcome: 'answered', receiptId: changed.ticketId } : { outcome: 'cancelled' };

      // Each replay is independently scoped and database-clock gated.
      const replay = await collection.findOne({ ...binding, ...LIVE, ...terminal }, { projection: { _id: 0, ticketId: 1 } });
      if (replay) return answered ? { outcome: 'answer-replay', receiptId: replay.ticketId } : { outcome: 'cancel-replay' };

      const existing = await collection.findOne({ ...key(scope), ...LIVE }, {
        projection: { _id: 0, questionId: 1, revision: 1, status: 1 },
      });
      if (existing) {
        if (existing.questionId !== input.questionId) return { outcome: 'not-found' };
        if (existing.revision !== input.revision) return { outcome: 'stale' };
        return { outcome: existing.status === 'pending' ? 'invalid' : 'conflict' };
      }
      // No owner/scope data or receipt is returned on error.
      const expired = await collection.findOne(binding, { projection: { _id: 1 } });
      return { outcome: expired ? 'expired' : 'not-found' };
    },
  };
}
