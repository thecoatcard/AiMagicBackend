export function serializeRequestForLog(request) {
  const rawUrl = typeof request.url === 'string' ? request.url : '';
  let url = rawUrl;

  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    for (const name of new Set(parsed.searchParams.keys())) {
      if (name.toLowerCase() === 'token') parsed.searchParams.set(name, 'REDACTED');
    }
    url = `${parsed.pathname}${parsed.search}`;
  } catch {
    url = rawUrl.replace(/([?&]token=)[^&#]*/gi, '$1REDACTED');
  }

  return {
    method: request.method,
    url,
    host: request.headers?.host ?? request.host,
    remoteAddress: request.socket?.remoteAddress ?? request.remoteAddress,
    remotePort: request.socket?.remotePort ?? request.remotePort,
  };
}
