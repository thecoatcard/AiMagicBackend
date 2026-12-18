// Accounting is side-band only. Limit pending decoded event data even if the provider
// sends an oversized event, without changing any bytes forwarded to the client.
const MAX_EVENT_CHARS = 1024 * 1024;
const MAX_EVENT_DATA_LINES = 4096;
const MAX_OBSERVED_TOKEN_COUNT = 2_147_483_647;
const SUCCESS_FINISH_REASONS = new Set(['STOP', 'MAX_TOKENS']);
const PROVIDER_TOKEN_COUNTERS = [
  'promptTokenCount', 'candidatesTokenCount', 'responseTokenCount', 'totalTokenCount',
  'cachedContentTokenCount', 'thoughtsTokenCount', 'toolUsePromptTokenCount',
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

export function projectHiddenTerminalMetadata(event) {
  const result = {};
  const usage = sanitizedUsage(event?.usageMetadata);
  if (usage) result.usageMetadata = usage;
  const reason = event?.candidates?.[0]?.finishReason;
  if (typeof reason === 'string' && reason && reason !== 'FINISH_REASON_UNSPECIFIED') {
    // Unknown reasons remain non-successful without exposing provider text.
    const finishReason = SUCCESS_FINISH_REASONS.has(reason) || reason === 'SAFETY' ? reason : 'OTHER';
    result.candidates = [{ finishReason }];
  }
  return Object.keys(result).length ? result : null;
}

function candidateHasOutput(candidate) {
  const parts = candidate?.content?.parts;
  return Array.isArray(parts) && parts.some(part => part && part.thought !== true && (
    (typeof part.text === 'string' && part.text.trim().length > 0) ||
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
  let ended = false;
  let finished = false;

  function discardEvent() {
    dropped = true;
    line = '';
    data = [];
  }

  function finishEvent(completeFrame = true) {
    if (dropped) invalidData = true;
    if (!ended && !dropped && data.length) {
      const text = data.join('\n').trim();
      if (text === '[DONE]') {
        // A marker without a well-formed provider result is not completion.
        if (completeFrame && hasProviderOutput && !invalidData && !providerFailure) terminalSuccess = true;
        else invalidData = true;
        ended = true;
      } else if (text) {
        try {
          const event = JSON.parse(text);
          const snapshot = sanitizedUsage(event?.usageMetadata);
          // Cumulative updates can be sparse: replace each reported field,
          // retain other observed counters without summing or inventing values.
          if (snapshot) latest = { ...latest, ...snapshot };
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
    if (ended || text.length === 0) return;
    let start = skipLf && text[0] === '\n' ? 1 : 0;
    skipLf = false;
    const newline = /[\r\n]/g;
    newline.lastIndex = start;
    for (let match; (match = newline.exec(text)) !== null;) {
      append(text.slice(start, match.index));
      finishLine();
      if (ended) return;
      if (match[0] === '\r') {
        if (text[newline.lastIndex] === '\n') newline.lastIndex++;
        else if (newline.lastIndex === text.length) skipLf = true;
      }
      start = newline.lastIndex;
    }
    append(text.slice(start));
  }

  return {
    push(chunk) {
      if (ended || finished) return;
      // Decode bounded slices too; the caller may deliver a large byte chunk.
      const sliceSize = 64 * 1024;
      if (typeof chunk === 'string') {
        for (let i = 0; !ended && i < chunk.length; i += sliceSize) consume(chunk.slice(i, i + sliceSize));
      } else {
        for (let i = 0; !ended && i < chunk.byteLength; i += sliceSize) {
          consume(decoder.decode(chunk.subarray(i, i + sliceSize), { stream: true }));
        }
      }
    },
    finish({ clean = true } = {}) {
      if (finished) return;
      finished = true;
      if (ended) return;
      consume(decoder.decode());
      if (clean) {
        // Published compatibility: some providers close cleanly immediately
        // after their final complete JSON event, without the blank separator.
        // JSON parsing still rejects truncation, and [DONE] still needs framing.
        if (hasLine) finishLine();
        finishEvent(false);
      } else {
        if (dropped || data.length || line === 'data' || line.startsWith('data:')) invalidData = true;
        line = '';
        data = [];
      }
    },
    get latest() { return latest ? { ...latest } : null; },
    get succeeded() { return terminalSuccess && hasProviderOutput && !providerFailure && !invalidData; },
  };
}
