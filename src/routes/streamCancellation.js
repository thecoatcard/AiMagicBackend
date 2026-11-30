function disconnectedError() {
  return Object.assign(new Error('Client disconnected'), { code: 'CLIENT_DISCONNECTED' });
}

/** Tracks the response socket from before provider dispatch through SSE completion. */
export function watchStreamDisconnect(response, onDisconnect) {
  const controller = new AbortController();
  function cleanup() {
    response.removeListener('close', onClose);
    response.removeListener('finish', cleanup);
  }
  function onClose() {
    cleanup();
    if (response.writableFinished) return;
    const error = disconnectedError();
    controller.abort(error);
    onDisconnect(error);
  }
  response.once('close', onClose);
  response.once('finish', cleanup);
  if (response.destroyed) onClose();
  return controller.signal;
}

/** Waits for writability without allowing a paused client to pin the stream. */
export function waitForStreamDrain(response, signal, timeoutMs) {
  if (signal.aborted || response.destroyed || response.writableEnded) {
    return Promise.reject(signal.reason ?? disconnectedError());
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(Object.assign(new Error('Client did not read the stream in time'), { code: 'STREAM_DRAIN_TIMEOUT' }));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      response.removeListener('drain', onDrain);
      signal.removeEventListener('abort', onAbort);
    }
    function onDrain() {
      cleanup();
      resolve();
    }
    function onAbort() {
      cleanup();
      reject(signal.reason);
    }
    response.once('drain', onDrain);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
