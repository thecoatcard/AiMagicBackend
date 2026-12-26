export const MAX_DISCOVERY_RESULTS = 12;
export const MAX_ACTION_SCHEMA_BYTES = 8_000;
const MAX_SCAN = 400;
const slugPattern = /^[A-Z][A-Z0-9_]{1,119}$/;
export const isDiscoverableTool = value => typeof value === 'string' && slugPattern.test(value) && !value.startsWith('COMPOSIO_');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [null, Object.prototype].includes(Object.getPrototypeOf(value));

const unavailableSearch = () => ({ status: 'unavailable', items: [], resultCount: 0, matchCount: null, truncated: false });

// This is discovery only, never a permission classification. Keep the set
// intentionally small: ordinary explicit app reads, with exact server-picked
// slugs whose existence/schema/read classification will be verified remotely.
const readIntent = /\b(?:read|find|search|list|get|fetch|retrieve|check|lookup|look\s+up|show|inspect)\b/i;
const writeIntent = /\b(?:add|create|update|delete|remove|write|send|share|publish|archive|move|copy|rename|modify|edit|append|insert|replace|clear|grant|revoke)\b/i;
export function explicitReadDiscovery(query) {
  if (typeof query !== 'string' || !readIntent.test(query) || writeIntent.test(query)) return null;
  const matches = [
    [/\b(?:google\s*sheets?|google\s+spreadsheets?)\b/i, 'googlesheets'],
    [/\bgoogle\s*drive\b/i, 'googledrive'],
    [/\bgmail\b/i, 'gmail'],
    [/\bgoogle\s*calendar\b/i, 'googlecalendar'],
  ].filter(([pattern]) => pattern.test(query));
  if (matches.length !== 1) return null; // do not guess or cross app boundaries
  const toolkit = matches[0][1];
  let tools;
  if (toolkit === 'googlesheets') {
    const references = /\b(?:find|search|list|named|title)\b/i.test(query);
    const values = /\b(?:rows?|values?|cells?|ranges?|contents?)\b/i.test(query);
    const tabs=/\b(?:tabs?|worksheets?|sheet\s+names?)\b/i.test(query);
    // Leave specialist reads (charts, developer metadata, table schema, etc.)
    // on the general provider search path rather than force unrelated values.
    if (/\b(?:charts?|metadata|tables?|conditional|validation|formatting|filters?)\b/i.test(query) ||
        (!references&&!values&&!tabs&&!/^(?:read|check|get)\s+(?:my\s+)?google\s*sheets?$/i.test(query.trim()))) return null;
    tools = tabs && !values ? ['GOOGLESHEETS_GET_SHEET_NAMES','GOOGLESHEETS_SEARCH_SPREADSHEETS','GOOGLESHEETS_VALUES_GET']
      : !references && values ? ['GOOGLESHEETS_VALUES_GET','GOOGLESHEETS_GET_SHEET_NAMES','GOOGLESHEETS_SEARCH_SPREADSHEETS']
      : ['GOOGLESHEETS_SEARCH_SPREADSHEETS','GOOGLESHEETS_GET_SHEET_NAMES','GOOGLESHEETS_VALUES_GET'];
  } else if (toolkit === 'googledrive') {
    if (!/\b(?:find|search|list|lookup|look\s+up)\b/i.test(query) || !/\b(?:files?|spreadsheets?|sheets?)\b/i.test(query)) return null;
    tools = ['GOOGLEDRIVE_FIND_FILE','GOOGLEDRIVE_LIST_FILES'];
  }
  else if(toolkit==='googlecalendar'){
    if(/\b(?:schedule|reschedule|invite|cancel|book|move|watch)\b/i.test(query))return null;
    tools=/\b(?:calendars?|calendar\s+list)\b/i.test(query)&&!/\b(?:events?|meetings?|appointments?|today|tomorrow|agenda)\b/i.test(query)
      ? ['GOOGLECALENDAR_LIST_CALENDARS','GOOGLECALENDAR_EVENTS_LIST']
      : ['GOOGLECALENDAR_EVENTS_LIST','GOOGLECALENDAR_LIST_CALENDARS','GOOGLECALENDAR_EVENTS_GET'];
  }
  else {
    if (!/\b(?:emails?|mail|inbox|threads?|messages?)\b/i.test(query) && !/^(?:check|read|search|fetch)\s+(?:my\s+)?gmail$/i.test(query.trim())) return null;
    tools = /\bthreads?\b/i.test(query) ? ['GMAIL_FETCH_EMAILS','GMAIL_GET_THREAD'] : ['GMAIL_FETCH_EMAILS'];
  }
  return {toolkit,tools};
}
export function scopedReadCatalogue(catalogue, plan, hints) {
  const rows = new Map(hints.items.map(item=>[item.tool,item]));
  // Verified exact read actions go first. Never present an unrelated write or
  // another toolkit as the answer to an explicitly scoped ordinary read.
  const items = plan.tools.flatMap(tool=>rows.has(tool)?[rows.get(tool)]:[]);
  const connectionState=hints.connectionState;
  const discoveryStatus=items.length?'ready':connectionState==='connected'?'exact_schema_unavailable'
    : ['disconnected','pending'].includes(connectionState)?'connection_required':'connection_unverified';
  return {status:items.length||catalogue.status==='available'?'available':'unavailable',items,resultCount:items.length,matchCount:null,
    // Exact known reads only, never claim exhaustive recall.
    truncated:true,discoveryStatus,connectionState};
}

export function compactComposioSearch(search) {
  if (search?.success !== true) return unavailableSearch();
  const matches = new Set();
  let inspected = 0;
  let partial = false;
  let failedResults = 0;
  let healthyResults = 0;
  const add = slug => {
    if (++inspected > MAX_SCAN) { partial = true; return false; }
    if (isDiscoverableTool(slug)) matches.add(slug);
    return true;
  };
  if (Array.isArray(search.results)) {
    for (const result of search.results) {
      if (++inspected > MAX_SCAN) { partial = true; break; }
      if (!record(result) || result.error) { failedResults++; continue; }
      healthyResults++;
      for (const group of [result?.primaryToolSlugs, result?.relatedToolSlugs]) {
        if (Array.isArray(group)) for (const slug of group) if (!add(slug)) break;
        if (partial) break;
      }
      if (partial) break;
    }
  }
  if (failedResults > 0 && healthyResults === 0) return unavailableSearch();
  if (!partial && record(search.toolSchemas)) {
    for (const slug in search.toolSchemas) {
      if (!Object.hasOwn(search.toolSchemas, slug)) continue;
      // Catalogue map keys are not membership evidence unless the SDK row names that same action.
      if (!add(search.toolSchemas[slug]?.toolSlug === slug ? slug : undefined)) break;
    }
  }
  const items = [...matches].slice(0, MAX_DISCOVERY_RESULTS).map(tool =>
    // Catalogue prose may include model or execution guidance; derive labels instead.
    ({ tool, summary: tool.toLowerCase().replaceAll('_', ' ').slice(0, 96) }));
  return { status: 'available', items, resultCount: items.length,
    matchCount: partial || failedResults > 0 ? null : matches.size,
    truncated: partial || failedResults > 0 || matches.size > items.length };
}

const annotations = new Set(['title', 'description', 'examples', 'example', 'default', '$comment', 'readOnly', 'writeOnly', 'deprecated']);
const childMaps = new Set(['properties', 'patternProperties', 'dependentSchemas']);
const children = new Set(['items', 'additionalProperties', 'contains', 'propertyNames', 'not', 'if', 'then', 'else']);
const childLists = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const numeric = new Set(['minItems', 'maxItems', 'minProperties', 'maxProperties', 'minLength', 'maxLength', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minContains', 'maxContains']);
const types = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);
const UNSUPPORTED = Symbol('unsupported schema');
const TOO_LARGE = Symbol('oversize schema');

function boundedJsonInput(input, tool) {
  let count = 0;
  let bytes = 0;
  const spend = value => {
    bytes += Buffer.byteLength(JSON.stringify(value)) + 1;
    if (bytes > MAX_ACTION_SCHEMA_BYTES) throw TOO_LARGE;
    return value;
  };
  const string = value => {
    if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw UNSUPPORTED;
    if (value.length > 600) throw TOO_LARGE;
    if (/(?:bearer\s|AIza[0-9A-Za-z_-]{20,}|(?:ghp_|gho_|github_pat_|ntn_|sk-|cmp_)[0-9A-Za-z_-]{16,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})/i.test(value)) throw UNSUPPORTED;
    return spend(value);
  };
  const list = (value, fn) => {
    if (!Array.isArray(value)) throw UNSUPPORTED;
    if (value.length > 120) throw TOO_LARGE;
    return value.map(fn);
  };
  const scalar = value => value === null || typeof value === 'boolean' || Number.isFinite(value) ? spend(value) : string(value);
  // Provider input contracts can use local definitions (notably optional Gmail
  // attachments). Inline exact reachable definitions; never fetch or guess refs.
  const definitions = new Map();
  for (const key of ['$defs', 'definitions']) {
    if (!record(input) || !Object.hasOwn(input, key)) continue;
    const map = input[key];
    if (!record(map)) throw UNSUPPORTED;
    if (Object.keys(map).length > 120) throw TOO_LARGE;
    for (const name of Object.keys(map)) {
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(name) || ['__proto__','constructor','prototype'].includes(name)) throw UNSUPPORTED;
      definitions.set('#/' + key + '/' + name, map[name]);
    }
  }
  const activeRefs = new Set();
  const optionalGmailAttachment = (tool === 'GMAIL_CREATE_EMAIL_DRAFT' || tool === 'GMAIL_SEND_EMAIL') &&
    record(input?.properties) && Object.hasOwn(input.properties, 'attachment') &&
    !(Array.isArray(input.required) && input.required.includes('attachment'));
  const walk = (node, depth, inAttachment = false) => {
    if (++count > 500 || depth > 14) throw TOO_LARGE;
    if (typeof node === 'boolean') return spend(node);
    if (!record(node)) throw UNSUPPORTED;
    if (Object.hasOwn(node, '$ref')) {
      const ref = node.$ref;
      if (typeof ref !== 'string' || !definitions.has(ref) || activeRefs.has(ref) ||
          Object.keys(node).some(key => key !== '$ref' && !annotations.has(key) &&
            !(inAttachment && key === 'file_uploadable' && typeof node[key] === 'boolean'))) throw UNSUPPORTED;
      activeRefs.add(ref);
      try { return walk(definitions.get(ref), depth + 1, inAttachment); }
      finally { activeRefs.delete(ref); }
    }
    const result = Object.create(null);
    for (const key of Object.keys(node)) {
      if (annotations.has(key)) continue;
      if (depth === 0 && (key === '$defs' || key === 'definitions')) continue;
      const value = node[key];
      // SDK extension flags file staging; it is not a JSON Schema assertion.
      // Do not grant staging capability from schema metadata.
      // Only the documented, optional root attachment property is safe to
      // normalize: Gmail execution refuses every non-null value for it.
      if (key === 'file_uploadable' && typeof value === 'boolean' && inAttachment) continue;
      string(key);
      if (childMaps.has(key)) {
        if (!record(value)) throw UNSUPPORTED;
        result[key] = Object.fromEntries(Object.keys(value).map(name => [string(name), walk(value[name], depth + 1,
          inAttachment || (optionalGmailAttachment && depth === 0 && key === 'properties' && name === 'attachment'))]));
      } else if (children.has(key)) result[key] = walk(value, depth + 1, inAttachment);
      else if (childLists.has(key)) result[key] = list(value, entry => walk(entry, depth + 1, inAttachment));
      else if (key === 'type') {
        const addType = name => { if (!types.has(name)) throw UNSUPPORTED; return string(name); };
        result[key] = Array.isArray(value) ? list(value, addType) : addType(value);
      } else if (key === 'required') result[key] = list(value, string);
      else if (key === 'enum') result[key] = list(value, scalar);
      else if (key === 'const') result[key] = scalar(value);
      else if (key === 'pattern') result[key] = string(value);
      else if (key === 'format' && typeof value === 'string' && /^[a-z][a-z0-9_-]{0,79}$/i.test(value)) result[key] = string(value);
      else if (key === 'uniqueItems' && typeof value === 'boolean') result[key] = spend(value);
      else if (numeric.has(key) && typeof value === 'number' && Number.isFinite(value)) result[key] = spend(value);
      else throw UNSUPPORTED; // Never discard unknown validation constraints.
    }
    return result;
  };
  if (!record(input) || (input.type !== 'object' && !record(input.properties))) throw UNSUPPORTED;
  const schema = walk(input, 0);
  if (Buffer.byteLength(JSON.stringify(schema)) > MAX_ACTION_SCHEMA_BYTES) throw TOO_LARGE;
  return schema;
}

export function exactComposioSchema(tool, metadata) {
  const unsupported = { tool, schemaStatus: 'unsupported' };
  if (!isDiscoverableTool(tool) || metadata?.slug !== tool) return unsupported;
  try {
    return { tool, schemaStatus: 'available', inputSchema: boundedJsonInput(metadata.inputParameters, tool) };
  } catch (error) {
    return error === TOO_LARGE ? { tool, schemaStatus: 'too_large' } : unsupported;
  }
}