import { readPaymentQrFromDisk, readPaymentQrFromGrid } from '../services/paymentQr.js';
import { getAllSystemConfig } from '../redis/systemConfig.js';
import { getToolsBucket } from '../db/gridfs.js';

export async function systemRoutes(fastify) {
  // ── GET /v1/system/payment-details ─────────────────────────────────────────
  fastify.get('/v1/system/payment-details', async () => {
    const cfg = await getAllSystemConfig();
    // Note: payment_qr_path (raw filesystem path) is intentionally NOT exposed.
    // Clients should fetch /v1/system/payment-qr or use qr_id (GridFS ObjectId).
    return {
      upi_1: cfg.payment_upi_1 || '',
      upi_2: cfg.payment_upi_2 || '',
      has_qr: !!(cfg.payment_qr_file_id || cfg.payment_qr_path),
      qr_id: cfg.payment_qr_file_id || null,
    };
  });

  // ── GET /v1/system/payment-qr ──────────────────────────────────────────────
  fastify.get('/v1/system/payment-qr', async (request, reply) => {
    const cfg = await getAllSystemConfig();
    
    let image;
    if (cfg.payment_qr_file_id) {
      try {
        image = await readPaymentQrFromGrid(await getToolsBucket(), cfg.payment_qr_file_id);
      } catch { /* No response has started, so disk is still a viable fallback. */ }
    }

    if (!image && cfg.payment_qr_path) {
      try { image = await readPaymentQrFromDisk(cfg.payment_qr_path); }
      catch (err) {
        if (err?.code === 'QR_PATH_FORBIDDEN') {
          reply.status(403);
          return { error: 'Forbidden: invalid file path', code: 'FORBIDDEN' };
        }
      }
    }
    if (image) {
      return reply.type(image.mime).header('X-Content-Type-Options', 'nosniff').send(image.body);
    }

    reply.status(404);
    return { error: 'QR code not found', code: 'QR_NOT_FOUND' };
  });
}
