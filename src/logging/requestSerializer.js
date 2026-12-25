// Match developer credentials in misdirected URL or Host input, including percent-encoded URLs.
const DEVELOPER_KEY_IN_LOG = /(?:a|%61)(?:i|%69)(?:m|%6d)(?:_|%5f)(?:l|%6c)(?:i|%69)(?:v|%76)(?:e|%65)(?:_|%5f)(?:[a-z0-9]|%(?:3[0-9]|[46][1-9a-f]|[57][0-9a])){40,}/gi;

export function redactDeveloperKey(value) {
  return typeof value === 'string' ? value.replace(DEVELOPER_KEY_IN_LOG, 'REDACTED') : value;
}

export function serializeRequestForLog(request) {
  const rawUrl = typeof request.url === 'string' ? request.url : '';
  let url = rawUrl;

  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    for (const name of new Set(parsed.searchParams.keys())) {
      if (name.toLowerCase() === 'token') parsed.searchParams.set(name, 'REDACTED');
    }
    const normalizedPath=parsed.pathname.replace(/%([0-9a-f]{2})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16)));
    // Connected callbacks/review URLs may contain opaque correlation, auth
    // provider state or credential material. Log only the namespace.
    url = /^\/v[12]\/composio(?:\/|$)/i.test(normalizedPath)?'/composio/[redacted]':`${parsed.pathname}${parsed.search}`;
  } catch {
    url = /^\/v[12]\/composio(?:\/|$)/i.test(rawUrl)?'/composio/[redacted]':rawUrl.replace(/([?&]token=)[^&#]*/gi, '$1REDACTED');
  }

  return {
    method: request.method,
    url: redactDeveloperKey(url),
    host: redactDeveloperKey(request.headers?.host ?? request.host),
    remoteAddress: request.socket?.remoteAddress ?? request.remoteAddress,
    remotePort: request.socket?.remotePort ?? request.remotePort,
  };
}
