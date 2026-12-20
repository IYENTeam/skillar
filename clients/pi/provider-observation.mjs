import { createHash } from 'node:crypto';
import { classifyRead } from './read-observation.mjs';
import { splitNextRequired } from '../hosted/next-required.mjs';

const digestOf = text => createHash('sha256').update(text, 'utf8').digest('hex');

// One instance per run. The pi adapter must supply the final provider payload,
// not a context snapshot or an intermediate before_provider_request payload.
export function createReadObserver({ runId, expected, write }) {
  const events = [];
  const attempts = new Map();
  const responseCalls = new Map();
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
    search(id, readPlan) {
      if (traceId || typeof id !== 'string' || !id) return emit('gap');
      traceId = id;
      emit('search', readPlan === undefined ? { traceId } : { traceId, readPlan });
    },
    read({ toolCallId, uri }) {
      const ref = expected.find(item => item.uri === uri);
      if (!ref) return;
      if (!traceId || typeof toolCallId !== 'string' || !toolCallId || attempts.has(toolCallId)) return emit('gap');
      attempts.set(toolCallId, { digest: ref.digest, state: 'pending' });
      // Pi can carry both the Responses call ID and the output item ID.
      const callId = toolCallId.split('|', 1)[0];
      responseCalls.set(callId, responseCalls.has(callId) ? null : toolCallId);
      emit('read', { uri, digest: ref.digest, toolCallId });
    },
    readResult(toolCallId, result) {
      const attempt = attempts.get(toolCallId);
      if (!attempt) return;
      if (attempt.state !== 'pending') return emit('gap');
      if (result.failed === true) {
        attempt.state = 'failed';
        emit('read_failed', { toolCallId });
      } else if (typeof result.body === 'string') {
        const wireDigest = digestOf(result.body);
        const trailer = wireDigest === attempt.digest ? undefined : splitNextRequired(result.body);
        if (wireDigest === attempt.digest || (trailer && digestOf(trailer.body) === attempt.digest)) {
          attempt.state = 'verified';
          attempt.wireDigest = wireDigest;
          if (trailer) emit('next_required', { toolCallId, ...trailer.ref });
        } else attempt.state = 'unverified';
      } else attempt.state = 'unverified';
    },
    // OpenAI Chat Completions wire format. Unknown formats cannot prove delivery.
    providerRequest(requestId, payload) {
      const verified = Array.isArray(payload?.messages) ? payload.messages.flatMap(message => {
        const id = message?.tool_call_id;
        const attempt = attempts.get(id);
        return message?.role === 'tool' && attempt?.state === 'verified' && typeof message.content === 'string' &&
          digestOf(message.content) === attempt.wireDigest ? [id] : [];
      }) : [];
      request = { id: requestId, verified: new Set(verified) };
    },
    providerResponseStarted(requestId) {
      if (!request || request.id !== requestId) return emit('gap');
      for (const toolCallId of request.verified) emit('delivered', { toolCallId });
      request = undefined;
    },
    observeResponsesAttempt(requestId, payload) {
      const matched = new Set();
      const seen = new Set();
      for (const item of Array.isArray(payload?.input) ? payload.input : []) {
        if (item?.type !== 'function_call_output' || typeof item.call_id !== 'string') continue;
        const id = responseCalls.get(item.call_id);
        const attempt = attempts.get(id);
        if (seen.has(item.call_id)) matched.delete(id);
        else if (attempt?.state === 'verified' && typeof item.output === 'string' &&
          digestOf(item.output) === attempt.wireDigest) matched.add(id);
        seen.add(item.call_id);
      }
      if (!matched.size) return;
      let started = false;
      return () => {
        if (started || closed) return;
        started = true;
        for (const toolCallId of matched) {
          const callId = toolCallId.split('|', 1)[0];
          if (responseCalls.get(callId) === toolCallId) emit('delivered', { toolCallId, requestId });
        }
      };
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
      responseCalls.clear();
      request = undefined;
    },
  };
}
