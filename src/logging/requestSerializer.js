// Match developer credentials in misdirected URL or Host input, including percent-encoded URLs.
const DEVELOPER_KEY_IN_LOG = /(?:a|%61)(?:i|%69)(?:m|%6d)(?:_|%5f)(?:l|%6c)(?:i|%69)(?:v|%76)(?:e|%65)(?:_|%5f)(?:[a-z0-9]|%(?:3[0-9]|[46][1-9a-f]|[57][0-9a])){40,}/gi;

export function redactDeveloperKey(value) {
  return typeof value === 'string' ? value.replace(DEVELOPER_KEY_IN_LOG, 'REDACTED') : value;
}


// Only fixed route labels, never raw URL path segments, query, host or IP.
// Dynamic route identifiers intentionally collapse to bounded namespaces.
const METHODS=new Set(['GET','POST','PUT','PATCH','DELETE','OPTIONS','HEAD']);
const ROUTES=new Set(['/health','/healthz','/ready','/v1/health','/v1/ready','/v1/health/deep','/internal/metrics','/v1/metrics','/auth/login','/auth/verify','/auth/logout','/auth/me','/auth/capabilities','/auth/v2/identity','/auth/v2/installations/session','/auth/v2/installations/refresh','/auth/v2/installations/logout','/v1/ai/stream','/v1/ai/generate','/v1/ai/models','/v1/ai/embed','/v1/ai/speak','/v2/ai/recovery/status','/v1/generate','/v1/stream','/v1/usage','/v1/logs','/v1/errors','/v1/users/me','/v1/apps']);
const GROUPS=[
 [/^\/v[123]\/composio(?:\/|$)/i,'/composio/[redacted]'],
 [/^\/v[12]\/tickets(?:\/|$)/,'/v1/tickets/[redacted]'],
 [/^\/v[12]\/ai\/(?:live|recovery)(?:\/|$)/,'/v1/ai/session/[redacted]'],
 [/^\/v[12]\/(?:flow|tasks)(?:\/|$)/,'/flow/[route]'],
 [/^\/v1\/admin(?:\/|$)/,'/v1/admin/[route]'],
 [/^\/api\/v1(?:\/|$)/,'/api/v1/[route]'],
 [/^\/auth(?:\/|$)/,'/auth/[route]'],
 [/^\/v1\/(?:analytics|users|keys|developer|announcements)(?:\/|$)/,'/v1/[route]'],
];
export function serializeRequestForLog(request) {
  let url='[unknown-route]',method='OTHER';
  try{
    if(METHODS.has(request?.method))method=request.method;
    const raw=typeof request?.url==='string'&&request.url.length<=4096?request.url:'';
    // Inspect only the pathname; emit neither this input nor query/host.
    const parsed=new URL(raw,'http://localhost'),path=parsed.pathname;
    if(ROUTES.has(path))url=path;
    else{const group=GROUPS.find(([pattern])=>pattern.test(path));if(group)url=group[1];}
  }catch{}
  return {method,url};
}

