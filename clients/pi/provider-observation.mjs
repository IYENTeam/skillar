import { createHash } from 'node:crypto';
import { inspectRead } from './read-observation.mjs';
import { splitNextRequired } from '../hosted/next-required.mjs';

const digestOf = text => createHash('sha256').update(text, 'utf8').digest('hex');

// One instance per run. The pi adapter must supply the final provider payload,
// not a context snapshot or an intermediate before_provider_request payload.
export function createReadObserver({ runId, expected, write, captureSearchLink = false,
  captureRequestCoverage = false, umlSelectionBounds = false }) {
  const events = [];
  const attempts = new Map();
  const responseCalls = new Map();
  const inlineCalls = new Map();
  const inlineMatches = (id, output) => {
    const inline = inlineCalls.get(id);
    return inline && typeof output === 'string' && inline.wireDigest === digestOf(output) ? inline.refs : [];
  };
  const inlineDelivered = (id, refs, requestId) => {
    for (const ref of refs) emit('inline_delivered', { ...ref, toolCallId: id, requestId });
  };
  let traceId;
  let searchCallId;
  let request;
  let closed = false;
  const emit = (type, fields = {}) => {
    if (closed) return;
    const event = { seq: events.length, type, ...fields };
    events.push(event);
    write({ runId, ...event });
  };
  return {
    search(id, readPlan, toolCallId, content, coverage) {
      if (traceId || typeof id !== 'string' || !id) {
        if (captureSearchLink) emit('search_link', { stage: 'result_not_linked', toolCallId });
        return emit('gap');
      }
      traceId = id;
      searchCallId = typeof toolCallId === 'string' ? toolCallId.split('|', 1)[0] : undefined;
      const safePlan = captureRequestCoverage ? readPlan?.map(step => ({ step_id: step.step_id,
        required: step.required.filter(ref => expected.some(pin => pin.uri === ref.uri && pin.digest === ref.digest)),
      })) : readPlan;
      emit('search', { traceId, ...(captureRequestCoverage && { toolCallId }),
        ...(safePlan !== undefined && { readPlan: safePlan }), ...(coverage && { coverage }) });
      if (!readPlan || typeof toolCallId !== 'string') {
        if (captureSearchLink) emit('search_link', { stage: 'inline_not_verified', toolCallId });
        return;
      }
      const planned = readPlan.flatMap(step => step.required);
      for (const block of content ?? []) {
        if (block?.type !== 'text' || typeof block.text !== 'string') continue;
        let result;
        try { result = JSON.parse(block.text); } catch { continue; }
        if (result?.trace_id !== id || !Array.isArray(result.required_bodies) || result.required_bodies.length > 2) continue;
        const refs = result.required_bodies.flatMap(entry => {
          if (typeof entry?.text !== 'string') return [];
          const digest = digestOf(entry.text);
          return expected.some(ref => ref.uri === entry.uri && ref.digest.replace(/^sha256:/u, '') === digest) &&
            planned.some(ref => ref.uri === entry.uri && ref.digest === entry.digest) &&
            entry.digest.replace(/^sha256:/u, '') === digest ? [{ uri: entry.uri, digest }] : [];
        });
        if (refs.length) {
          const key = toolCallId.split('|', 1)[0];
          inlineCalls.set(key, { refs, wireDigest: digestOf(block.text) });
          for (const ref of refs) emit('inline_ready', { ...ref, toolCallId });
          return;
        }
      }
      if (captureSearchLink) emit('search_link', { stage: 'inline_not_verified', toolCallId });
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
        const pinnedDigest = attempt.digest.replace(/^sha256:/u, '');
        const trailer = wireDigest === pinnedDigest ? undefined : splitNextRequired(result.body);
        if (wireDigest === pinnedDigest || (trailer && digestOf(trailer.body) === pinnedDigest)) {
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
      const inline = Array.isArray(payload?.messages) ? payload.messages.flatMap(message => {
        if (message?.role !== 'tool' || typeof message.tool_call_id !== 'string') return [];
        const id = message.tool_call_id;
        const refs = inlineMatches(id.split('|', 1)[0], message.content);
        return refs.length ? [[id, refs]] : [];
      }) : [];
      request = { id: requestId, verified: new Set(verified), inline };
    },
    providerResponseStarted(requestId) {
      if (!request || request.id !== requestId) return emit('gap');
      for (const toolCallId of request.verified) emit('delivered', { toolCallId });
      for (const [id, refs] of request.inline) inlineDelivered(id, refs, requestId);
      request = undefined;
    },
    observeResponsesAttempt(requestId, payload) {
      const matched = new Set();
      const inline = new Map();
      const seen = new Set();
      for (const item of Array.isArray(payload?.input) ? payload.input : []) {
        if (item?.type !== 'function_call_output' || typeof item.call_id !== 'string') continue;
        const id = responseCalls.get(item.call_id);
        const attempt = attempts.get(id);
        if (seen.has(item.call_id)) matched.delete(id);
        else if (attempt?.state === 'verified' && typeof item.output === 'string' &&
          digestOf(item.output) === attempt.wireDigest) matched.add(id);
        if (seen.has(item.call_id)) inline.delete(item.call_id);
        else {
          const refs = inlineMatches(item.call_id, item.output);
          if (refs.length) inline.set(item.call_id, refs);
        }
        seen.add(item.call_id);
      }
      if (captureSearchLink && inlineCalls.size) {
        emit('search_link', { stage: inline.size ? 'request_matched' : 'request_not_matched', requestId });
      }
      const observed = captureRequestCoverage && ((searchCallId && seen.has(searchCallId)) ||
        (umlSelectionBounds && [...seen].some(id => responseCalls.has(id))));
      if (!observed && !matched.size && !inline.size) return;
      let started = false;
      return () => {
        if (started || closed) return;
        started = true;
        if (observed) emit('model_request_observed', { requestId, traceId });
        for (const [id, refs] of inline) inlineDelivered(id, refs, requestId);
        for (const toolCallId of matched) {
          const callId = toolCallId.split('|', 1)[0];
          if (responseCalls.get(callId) === toolCallId) emit('delivered', { toolCallId, requestId });
        }
      };
    },
    action(stepId) { emit('action', { stepId }); },
    umlMention(location) { emit('uml_mention', location); },
    gap() { emit('gap'); },
    end(normal) {
      if (closed) return;
      if (!traceId) emit('gap');
      emit('end', { normal: normal === true });
      closed = true;
      for (const { uri, digest, stepId } of expected) {
        const useBounds = umlSelectionBounds && stepId === 'uml-select';
        const { status, fullBody } = inspectRead(events,
          { uri, digest, stepId, requireRequestCoverage: captureRequestCoverage, umlSelectionBounds: useBounds });
        const summary = { runId, traceId, uri, digest, stepId, status };
        if (captureRequestCoverage) {
          const boundary = events.find(event => event.type === 'action' && event.stepId === stepId)?.seq;
          const observed = events.some(event => event.type === 'model_request_observed' && (useBounds || event.seq < boundary));
          summary.requestEvidence = (useBounds ? fullBody : status === 'on_time') ? 'full_body' :
            normal && !events.some(event => event.type === 'gap') && observed ? 'no_verified_full_body' : 'unobserved';
        }
        write(summary);
      }
      attempts.clear();
      responseCalls.clear();
      inlineCalls.clear();
      request = undefined;
    },
  };
}
