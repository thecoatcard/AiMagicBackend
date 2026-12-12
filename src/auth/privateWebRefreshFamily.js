import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { resolveBoundPrivateProjectAccount } from '../routes/privateProjectWorkspaces.js';

export const PRIVATE_REFRESH_FAMILIES = 'private_web_refresh_families_review';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SECRET = /^[A-Za-z0-9_-]{64}$/;
const WRITE = { writeConcern: { w: 'majority', wtimeoutMS: 5000 } };
const FAMILY_AGE_MS = 24 * 60 * 60 * 1_000;
const deny = () => Object.freeze({ valid:false, recovery:'fresh-sign-in' });
const digest = secret => createHash('sha256').update(secret).digest('hex');
const generate = () => randomBytes(48).toString('base64url');
const sameOwner = (a,b) => a instanceof ObjectId && b instanceof ObjectId && a.equals(b);

const familyFilter = row => ({
  _id:row._id, account_id:row.account_id, installation_id:row.installation_id, generation:row.generation,
  state:'active', refresh_digest:row.refresh_digest,
});

async function boundAccount(db, installationId, accountId) {
  if (typeof installationId !== 'string' || !UUID.test(installationId) || !(accountId instanceof ObjectId)) return null;
  const installation = await db.collection('installations').findOne({
    installation_id:installationId, project_account_id:accountId,
    product:'web', platform:'web', state:'active', revoked_at:null,
  }, { projection:{ _id:0, account_email:1 } });
  if (!installation || typeof installation.account_email !== 'string') return null;
  const resolved = await resolveBoundPrivateProjectAccount(db, {
    installationId, email:installation.account_email, sessionVersion:'v2', product:'web',
  });
  return sameOwner(resolved,accountId) ? resolved : null;
}

/**
 * Unmounted private-only experiment. Do not pass request-supplied owner IDs
 * to issue/revoke; callers must be trusted issuance or lifecycle services.
 * No app handler calls this, and no legacy refresh row is read or changed.
 */
export function createPrivateRefreshFamilyExperiment({ enabled, database, clock=Date.now }={}) {
  if (enabled !== true) return null;
  if (typeof database !== 'function') throw new TypeError('Disposable private-family storage required');

  async function revokeExact(collection, filter) {
    // A revoked family no longer retains a credential digest.
    return collection.updateOne(filter, {
      $set:{ state:'revoked' }, $unset:{ refresh_digest:'' },
    }, WRITE);
  }

  async function stillPublishable(collection,row,expectedDigest,expectedGeneration) {
    const now=clock();
    if (!Number.isFinite(now) || row.expires_at.getTime()<=now) return false;
    const latest=await collection.findOne({
      ...familyFilter(row), refresh_digest:expectedDigest, generation:expectedGeneration,
      expires_at:{$gt:new Date(now)},
    }, { projection:{ _id:1,state:1,generation:1,refresh_digest:1 }, readConcern:{ level:'majority' } });
    return latest?._id===row._id && latest.state==='active' &&
      latest.generation===expectedGeneration && latest.refresh_digest===expectedDigest;
  }

  async function revokeAfterPossibleWrite(collection,row) {
    // An observed uncertain commit can't publish a secret. Best-effort
    // compensate only the same lineage and the old-or-next generation.
    try {
      await revokeExact(collection,{
        _id:row._id, account_id:row.account_id, installation_id:row.installation_id, state:'active',
        generation:{ $gte:row.generation, $lte:row.generation+1 },
      });
    } catch {
      // Storage may still be unavailable. Caller receives no credential.
    }
  }

  return Object.freeze({
    async issue({ accountId, installationId }={}) {
      if (!(accountId instanceof ObjectId)) return deny();
      const canonicalId=new ObjectId(accountId.toHexString());
      let db, now;
      try {
        db=await database();
        now=clock();
        if (!Number.isFinite(now) || !await boundAccount(db,installationId,canonicalId)) return deny();
      } catch {
        return deny();
      }
      const secret=generate();
      const row={
        _id:randomUUID(), account_id:canonicalId, installation_id:installationId,
        refresh_digest:digest(secret), state:'active', generation:0, expires_at:new Date(now+FAMILY_AGE_MS),
      };
      const collection=db.collection(PRIVATE_REFRESH_FAMILIES);
      try {
        await collection.insertOne(row, WRITE);
        if (!await boundAccount(db,installationId,canonicalId) || !await stillPublishable(collection,row,row.refresh_digest,0)) {
          await revokeAfterPossibleWrite(collection,row);
          return deny();
        }
      } catch {
        // If insert committed but its response was lost, there is no raw
        // credential recovery. Do not return or log it.
        await revokeAfterPossibleWrite(collection,row);
        return deny();
      }
      return { valid:true, familyId:row._id, refreshSecret:secret, expiresAt:row.expires_at };
    },

    async rotate({ familyId, refreshSecret }={}) {
      if (typeof familyId!=='string' || !UUID.test(familyId) ||
          typeof refreshSecret!=='string' || !SECRET.test(refreshSecret)) return deny();
      let collection, row, writeStarted=false;
      try {
        const db=await database();
        const now=clock();
        if (!Number.isFinite(now)) return deny();
        collection=db.collection(PRIVATE_REFRESH_FAMILIES);
        const expectedDigest=digest(refreshSecret);
        row=await collection.findOne({
          _id:familyId, refresh_digest:expectedDigest, state:'active', expires_at:{$gt:new Date(now)},
        });
        if (row?._id!==familyId || row.refresh_digest!==expectedDigest || row.state!=='active' ||
            !(row.expires_at instanceof Date) || !Number.isFinite(row.expires_at.getTime()) || row.expires_at.getTime()<=now ||
            !Number.isSafeInteger(row.generation) || row.generation<0 || row.generation>=Number.MAX_SAFE_INTEGER ||
            !await boundAccount(db,row.installation_id,row.account_id)) return deny();

        const next=generate();
        const writeAt=clock();
        if (!Number.isFinite(writeAt) || writeAt<now || row.expires_at.getTime()<=writeAt) return deny();
        writeStarted=true;
        const updated=await collection.findOneAndUpdate({
          ...familyFilter(row), expires_at:{$gt:new Date(writeAt)},
        }, {
          $set:{ refresh_digest:digest(next) }, $inc:{ generation:1 },
        }, { ...WRITE, returnDocument:'after' });
        if (!updated) return deny(); // Another request (or revocation) won.
        if (updated._id!==row._id || !sameOwner(updated.account_id,row.account_id) ||
            updated.installation_id!==row.installation_id || updated.state!=='active' ||
            updated.generation!==row.generation+1 || updated.refresh_digest!==digest(next) ||
            !await boundAccount(db,row.installation_id,row.account_id) ||
            !await stillPublishable(collection,row,digest(next),row.generation+1)) {
          await revokeAfterPossibleWrite(collection,row);
          return deny();
        }
        return { valid:true, familyId:row._id, refreshSecret:next, expiresAt:row.expires_at };
      } catch {
        if (writeStarted && collection && row) await revokeAfterPossibleWrite(collection,row);
        return deny();
      }
    },

    async revoke({ familyId, accountId, installationId }={}) {
      if (typeof familyId!=='string' || !UUID.test(familyId) ||
          !(accountId instanceof ObjectId) || typeof installationId!=='string' || !UUID.test(installationId)) return false;
      const db=await database();
      const result=await revokeExact(db.collection(PRIVATE_REFRESH_FAMILIES),{
        _id:familyId, account_id:accountId, installation_id:installationId, state:'active',
      });
      return result.modifiedCount===1;
    },
  });
}
