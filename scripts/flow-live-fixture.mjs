// Only loaded by benchmark-integrations.mjs --flow-live on an isolated loopback server.
// Real auth, quota, tickets, WebSocket, usage and cleanup. Synthetic PCM selects a provider event sequence.
import { createGatewayWiring } from '../src/gateway/gatewayWiring.js';
import { createGatewayLiveWiring } from '../src/gateway/gatewayLiveWiring.js';

export async function flowFixture() {
  const dropped = new Set();
  function createUpstreamImpl() {
    let emit, scenario, bytes = 0;
    const transcript = text => emit({ type: 'transcript', role: 'input', text, final: true });
    return {
      onFrame: fn => { emit = fn; },
      async connect() {},
      async close() {},
      abort() {},
      async sendFrame(frame) {
        if (frame.type === 'audio') {
          bytes += frame.data.length;
          if (scenario !== undefined) return;
          scenario = frame.data[0];
          if (scenario === 2) transcript('the quick brown fox');
          // The second byte identifies one interrupted take and its replay.
          if (scenario === 3 && !dropped.has(frame.data[1])) {
            dropped.add(frame.data[1]);
            transcript('The quick');
            emit({ type: 'end', clean: false });
          }
        }
        if (frame.type !== 'audio_end' || !bytes) return;
        if (scenario === 4 && bytes !== 80 * 1280) throw new Error('Buffered PCM lost');
        if (scenario === 6 && bytes !== 290 * 32000) throw new Error('Long replay lost audio');
        if (scenario !== 2) transcript(scenario === 5 ? 'the quick brown fox' : 'The quick brown fox.');
        emit({ type: 'turn_complete' });
      },
    };
  }
  return { ...createGatewayWiring(), ...createGatewayLiveWiring({ createUpstreamImpl }) };
}
