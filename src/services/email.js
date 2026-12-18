import { config } from '../config.js';

/**
 * Sends an email by calling the Frontend's email API.
 * 
 * @param {string} to - Recipient address
 * @param {string} template - Name of the template to use
 * @param {object} data - Data to pass to the template
 */
export async function sendEmail(to, template, data = {}) {
  if (!config.emailApiSecret) {
    throw Object.assign(new Error('EMAIL_API_SECRET is not configured'), { deliveryOutcome: 'rejected_before_send' });
  }

  let url;
  try {
    // Extract origin to avoid issues if user provides a URL with a path (e.g., /login)
    const base = new URL(config.frontendEmailUrl).origin;
    url = `${base}/api/email/send`;
  } catch (e) {
    // Fallback if URL parsing fails (e.g. if it's just a hostname)
    url = config.frontendEmailUrl.replace(/\/$/, '') + '/api/email/send';
  }


  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.emailApiSecret}`
      },
      body: JSON.stringify({ to, template, data }),
      signal: AbortSignal.timeout(config.requestTimeoutMs ?? 10_000),
    });

    let result;
    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      result = await response.json();
    } else {
      const text = await response.text();
      result = { error: text.slice(0, 200) };
    }


    if (!response.ok) {
      const error = new Error(result.error || `HTTP error ${response.status}`);
      // These exact broker replies are emitted by validation before it calls
      // the mail provider. Timeout, unknown replies and provider errors are ambiguous.
      const preSend = contentType?.includes('application/json') && (
        (response.status === 401 && result.error === 'Unauthorized') ||
        (response.status === 404 && result.error === 'Template not found') ||
        (response.status === 400 && ['A recipient address and template are required', 'Invalid template data'].includes(result.error))
      );
      if (preSend) error.deliveryOutcome = 'rejected_before_send';
      throw error;
    }

    return result;
  } catch (err) {
    console.error(`[email] Failed to send ${template} email to ${to}:`, err.message);
    throw err;
  }
}
