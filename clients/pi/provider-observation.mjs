import { createHash } from 'node:crypto';
import { classifyRead } from './read-observation.mjs';

const digestOf = text => createHash('sha256').update(text, 'utf8').digest('hex');

// One instance per run. The pi adapter must supply the final provider payload,
// not a context snapshot or an intermediate before_provider_request payload.
export function createReadObserver({ runId, expected, write }) {
  const events = [];
  const attempts = new Map();
  let traceId;
  let request;
  let closed = false;
  const emit = (type, fields = {}) => {
    if (closed) return;
    const event = { seq: events.length, type, ...fields };
    events.push(event);
    write({ runId, ...event });
  };
  return {
    search(id) {
      if (traceId || typeof id !== 'string' || !id) return emit('gap');
      traceId = id;
      emit('search', { traceId });
    },
    read({ toolCallId, uri }) {
      const ref = expected.find(item => item.uri === uri);
      if (!ref) return;
      if (!traceId || !toolCallId || attempts.has(toolCallId)) return emit('gap');
      attempts.set(toolCallId, { digest: ref.digest, state: 'pending' });
      emit('read', { uri, digest: ref.digest, toolCallId });
    },
    readResult(toolCallId, result) {
      const attempt = attempts.get(toolCallId);
      if (!attempt) return;
      if (attempt.state !== 'pending') return emit('gap');
      if (result.failed === true) {
        attempt.state = 'failed';
        emit('read_failed', { toolCallId });
      } else if (typeof result.body === 'string' && digestOf(result.body) === attempt.digest) {
        attempt.state = 'verified';
      } else {
        attempt.state = 'unverified';
      }
    },
    // OpenAI Chat Completions wire format. Unknown formats cannot prove delivery.
    providerRequest(requestId, payload) {
      const verified = Array.isArray(payload?.messages) ? payload.messages.flatMap(message => {
        const id = message?.tool_call_id;
        const attempt = attempts.get(id);
        return message?.role === 'tool' && attempt?.state === 'verified' && typeof message.content === 'string' &&
          digestOf(message.content) === attempt.digest ? [id] : [];
      }) : [];
      request = { id: requestId, verified: new Set(verified) };
    },
    providerResponseStarted(requestId) {
      if (!request || request.id !== requestId) return emit('gap');
      for (const toolCallId of request.verified) emit('delivered', { toolCallId });
      request = undefined;
    },
    action(stepId) { emit('action', { stepId }); },
    gap() { emit('gap'); },
    end(normal) {
      if (closed) return;
      if (!traceId) emit('gap');
      emit('end', { normal: normal === true });
      closed = true;
      for (const { uri, digest, stepId } of expected) {
        write({ runId, traceId, uri, digest, stepId, status: classifyRead(events, { uri, digest, stepId }) });
      }
      attempts.clear();
      request = undefined;
    },
  };
}
