// Accounting is side-band only. Limit pending decoded event data even if the provider
// sends an oversized event, without changing any bytes forwarded to the client.
const MAX_EVENT_CHARS = 1024 * 1024;
const MAX_EVENT_DATA_LINES = 4096;
const MAX_OBSERVED_TOKEN_COUNT = 2_147_483_647;
const SUCCESS_FINISH_REASONS = new Set(['STOP', 'MAX_TOKENS']);
const PROVIDER_TOKEN_COUNTERS = [
  'promptTokenCount', 'candidatesTokenCount', 'responseTokenCount', 'totalTokenCount',
  'cachedContentTokenCount', 'thoughtsTokenCount',
];

function sanitizedUsage(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const counters = {};
  for (const field of PROVIDER_TOKEN_COUNTERS) {
    const count = metadata[field];
    if (Object.hasOwn(metadata, field) && Number.isInteger(count) && count >= 0 && count <= MAX_OBSERVED_TOKEN_COUNT) {
      counters[field] = count;
    }
  }
  return Object.keys(counters).length ? counters : null;
}

function candidateHasOutput(candidate) {
  const parts = candidate?.content?.parts;
  return Array.isArray(parts) && parts.some(part => part && part.thought !== true && (
    (typeof part.text === 'string' && part.text.length > 0) ||
    (typeof part.inlineData?.mimeType === 'string' && typeof part.inlineData?.data === 'string' && part.inlineData.data.length > 0) ||
    (typeof part.functionCall?.name === 'string' && part.functionCall.name.length > 0) ||
    (typeof part.executableCode?.code === 'string' && part.executableCode.code.length > 0) ||
    (typeof part.codeExecutionResult?.outcome === 'string' && part.codeExecutionResult.outcome.length > 0)
  ));
}

export function createLegacySseUsageObserver() {
  const decoder = new TextDecoder();
  let line = '';
  let hasLine = false;
  let skipLf = false;
  let dropped = false;
  let data = [];
  let dataSize = 0;
  let latest = null;
  let hasProviderOutput = false;
  let invalidData = false;
  let terminalSuccess = false;
  let providerFailure = false;

  function discardEvent() {
    dropped = true;
    line = '';
    data = [];
  }

  function finishEvent() {
    if (!dropped && data.length) {
      const text = data.join('\n').trim();
      if (text === '[DONE]') {
        // A marker without a well-formed provider result is not completion.
        if (hasProviderOutput && !invalidData) terminalSuccess = true;
      } else if (text) {
        try {
          const event = JSON.parse(text);
          const snapshot = sanitizedUsage(event?.usageMetadata);
          // Snapshots are cumulative. Replace, never add or invent missing counters.
          if (snapshot) latest = snapshot;
          if (event?.error) providerFailure = true;
          const reason = event?.promptFeedback?.blockReason;
          if (typeof reason === 'string' && reason && reason !== 'BLOCK_REASON_UNSPECIFIED') providerFailure = true;
          const candidate = Array.isArray(event?.candidates) ? event.candidates[0] : null;
          if (candidateHasOutput(candidate)) hasProviderOutput = true;
          const finishReason = candidate?.finishReason;
          if (SUCCESS_FINISH_REASONS.has(finishReason)) terminalSuccess = true;
          else if (typeof finishReason === 'string' && finishReason && finishReason !== 'FINISH_REASON_UNSPECIFIED') providerFailure = true;
        } catch { invalidData = true; }
      }
    }
    dropped = false;
    data = [];
    dataSize = 0;
  }

  function append(text) {
    if (!text.length) return;
    hasLine = true;
    if (dropped) return;
    if (line.length + text.length > MAX_EVENT_CHARS) discardEvent();
    else line += text;
  }

  function finishLine() {
    if (!hasLine) finishEvent();
    else if (!dropped && (line === 'data' || line.startsWith('data:'))) {
      const value = line.slice(5).replace(/^ /, ''); // SSE strips one optional space.
      dataSize += value.length + 1;
      if (dataSize > MAX_EVENT_CHARS || data.length >= MAX_EVENT_DATA_LINES) discardEvent();
      else data.push(value);
    }
    line = '';
    hasLine = false;
  }

  function consume(text) {
    if (text.length === 0) return;
    let start = skipLf && text[0] === '\n' ? 1 : 0;
    skipLf = false;
    const newline = /[\r\n]/g;
    newline.lastIndex = start;
    for (let match; (match = newline.exec(text)) !== null;) {
      append(text.slice(start, match.index));
      finishLine();
      if (match[0] === '\r') {
        if (text[newline.lastIndex] === '\n') newline.lastIndex++;
        else if (newline.lastIndex === text.length) skipLf = true;
      }
      start = newline.lastIndex;
    }
    append(text.slice(start));
  }

  return {
    push(chunk) { consume(decoder.decode(typeof chunk === 'string' ? Buffer.from(chunk) : chunk, { stream: true })); },
    finish() {
      consume(decoder.decode());
      if (hasLine) finishLine();
      finishEvent();
    },
    get latest() { return latest; },
    get succeeded() { return terminalSuccess && !providerFailure; },
  };
}
