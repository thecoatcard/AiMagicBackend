import { createHash } from 'node:crypto';
import { RETENTION_THRESHOLD_BYTES } from './temporary-artifact-service.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * Experiment only. Storage must enforce an immutable write, verify stored bytes,
 * and fence abandoned writes before cleanup. Only inject a private adapter.
 */
export function createPrivateArtifactStorage({ ledger, objectStore, now = Date.now }) {
  return {
    async retain(actor, workspaceId, { filename, bytes } = {}) {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
        throw Object.assign(new Error('Invalid generated file'), { status: 400 });
      }
      // Metadata/authorization is checked even for download-only output.
      const reservation = await ledger.reserve(actor, workspaceId, {
        filename, byteLength: bytes.byteLength,
      });
      if (reservation.retention !== 'temporary') return reservation;
      const { objectKey, writeToken, leaseUntil } = reservation.internalUpload;
      const snapshot = Buffer.from(bytes);
      if (snapshot.byteLength >= RETENTION_THRESHOLD_BYTES ||
          snapshot.byteLength !== reservation.artifact.byteLength) throw new Error('Invalid reserved file size');
      const sha256 = digest(snapshot);
      if (now() >= leaseUntil) throw new Error('Artifact write lease elapsed');
      const receipt = await objectStore.putVerifiedOnce({
        objectKey, writeToken, leaseUntil, bytes: snapshot, sha256,
      });
      if (receipt?.sha256 !== sha256 || receipt?.byteLength !== snapshot.byteLength) {
        // Leave the reservation pending; worker cleanup must fence and delete it.
        throw new Error('Private object integrity check failed');
      }
      const artifact = await ledger.commitUpload(actor, workspaceId, reservation.artifact.id, writeToken, {
        objectKey, versionId: receipt.versionId, sha256, byteLength: receipt.byteLength,
      });
      return { retention: 'temporary', artifact };
    },

    async download(actor, workspaceId, id) {
      const first = await ledger.findDownload(actor, workspaceId, id);
      const stored = await objectStore.readBounded({
        objectKey: first.internalObjectKey, versionId: first.versionId, sha256: first.sha256, maxBytes: first.artifact.byteLength,
      });
      // Recheck access and expiry after the object read, before returning any bytes.
      const latest = await ledger.findDownload(actor, workspaceId, id);
      if (latest.internalObjectKey !== first.internalObjectKey || latest.versionId !== first.versionId ||
          latest.sha256 !== first.sha256 || now() >= latest.artifact.expiresAt ||
          !(stored instanceof Uint8Array) || stored.byteLength !== latest.artifact.byteLength || digest(stored) !== latest.sha256) {
        throw Object.assign(new Error('Workspace file not found'), { status: 404 });
      }
      return { artifact: latest.artifact, bytes: stored };
    },

    async clean(ownerId, id) {
      await ledger.markExpired(ownerId, id);
      await ledger.confirmAbandonedUploadFenced(ownerId, id);
      const claim = await ledger.claimCleanup(ownerId, id);
      if (!claim || now() >= claim.expiresAt) return false;
      const receipt = await objectStore.deleteAndConfirmAbsent({ objectKey: claim.objectKey, versionId: claim.versionId });
      if (receipt?.confirmedAbsent !== true) return false;
      return ledger.completeCleanup(ownerId, id, claim.cleanupToken);
    },
  };
}
