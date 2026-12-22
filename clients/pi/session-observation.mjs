import { createReadObserver } from './provider-observation.mjs';
import { observeResponsesFetch } from './responses-transport.mjs';
import { umlChoiceExcerpts } from './uml-choice-excerpts.mjs';
import { selectionEvidence, umlMentionLocation, umlWritingInput } from './selection-evidence.mjs';
import { observedSearchRoute } from '../hosted/search-observation.mjs';

function oneText(content) {
  return content?.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined;
}

export function searchObservation(content, expected) {
  // Native MCP prefers content blocks; some pi builds also append structuredContent.
  const traces = new Set();
  const plans = new Map();
  const coverage = new Map();
  for (const part of content ?? []) {
    if (part.type !== 'text') continue;
    try {
      const result = JSON.parse(part.text);
      const trace = result?.trace_id;
      if (typeof trace !== 'string' || !trace || trace.length > 128) continue;
      traces.add(trace);
      const plan = result.discovery?.version === 1 && result.discovery.read_plan;
      if (expected && result.discovery?.version === 1 && Array.isArray(result.discovery.axes)) {
        const projection = expected.map(({ uri, digest, axisId }) => {
          const axis = result.discovery.axes.find(axis => axis?.id === axisId);
          return { uri, digest, axis: !axisId ? 'unknown' : axis ? 'present' : 'absent',
            candidate: !axisId || (axis && !Array.isArray(axis.candidates)) ? 'unknown' :
              axis?.candidates.some(ref => ref?.uri === uri && ref.digest === digest) ? 'present' : 'absent' };
        });
        coverage.set(JSON.stringify(projection), projection);
      }
      if (!Array.isArray(plan) || !plan.every(step =>
        typeof step?.step_id === 'string' && typeof step.before_action === 'string' &&
        Array.isArray(step.required) && step.required.every(ref =>
          typeof ref?.uri === 'string' && typeof ref.digest === 'string'))) continue;
      const projected = plan.map(({ step_id, before_action, required }) => ({
        step_id, before_action, required: required.map(({ uri, digest }) => ({ uri, digest })),
      }));
      plans.set(JSON.stringify(projected), projected);
    } catch { /* not a JSON response block */ }
  }
  if (traces.size !== 1) return {};
  return { traceId: [...traces][0], readPlan: plans.size === 1 ? [...plans.values()][0] : undefined,
    ...(coverage.size === 1 && { coverage: [...coverage.values()][0] }) };
}

// Register last in a controlled, non-persisted pi profile. Pi's payload hook
// chains modifiers; earlier observers cannot attest to what later modifiers send.
export function attachReadObservation(pi, { runId, expected, write, actionSteps,
  searchTool = 'mcp_skillar_search_skills', readServer = 'skillar', responsesEndpoint,
  captureUmlChoiceExcerpts = false, captureSearchLink = false, captureSearchRoute = false,
  captureRequestCoverage = false, umlSelectionBounds = false }) {
  let observer, pending, requestSequence = 0, started = false;
  let assistantMessage = 0;
  const executions = new Map();
  let sawSearchCall = false;
  const searchLink = (stage, fields = {}) => {
    if (captureSearchLink) write({ runId, type: 'search_link', stage, ...fields });
  };
  const action = event => {
    for (const step of actionSteps(event)) {
      if (!umlSelectionBounds || step !== 'uml-select') observer.action(step);
    }
  };
  let restoreFetch = () => {};
  if (responsesEndpoint) {
    const fetch = globalThis.fetch;
    const wrapped = observeResponsesFetch(fetch, responsesEndpoint, payload =>
      observer?.observeResponsesAttempt(++requestSequence, payload));
    globalThis.fetch = wrapped;
    restoreFetch = () => { if (globalThis.fetch === wrapped) globalThis.fetch = fetch; };
  }
  pi.on('before_agent_start', () => {
    if (started) {
      observer?.gap();
      return;
    }
    started = true;
    observer = createReadObserver({ runId, expected, write, captureSearchLink, captureRequestCoverage, umlSelectionBounds });
  });
  pi.on('tool_call', event => {
    if (!observer) return;
    if (umlSelectionBounds && umlWritingInput(event)) observer.action('uml-select');
    action(event);
    if (event.toolName === searchTool) {
      if (executions.has(event.toolCallId)) observer.gap();
      executions.set(event.toolCallId, 'search');
      sawSearchCall = true;
      searchLink('tool_called', { toolCallId: event.toolCallId });
    } else if (event.toolName === 'mcp_read_resource' && event.input?.server === readServer) {
      observer.read({ toolCallId: event.toolCallId, uri: event.input.uri });
      executions.set(event.toolCallId, 'read');
    }
  });
  pi.on('tool_result', event => {
    if (observer && captureSearchRoute) {
      const route = observedSearchRoute(event, searchTool);
      if (route) write({ runId, type: 'search_route', toolCallId: event.toolCallId,
        ...(route.route === 'indirect' ? { parentToolCallId: event.parentToolCallId } : {}), ...route });
    }
    const execution = executions.get(event.toolCallId);
    executions.delete(event.toolCallId);
    if (execution === 'search') {
      const { traceId, readPlan, coverage } = event.isError ? {} :
        searchObservation(event.content, captureRequestCoverage ? expected : undefined);
      searchLink(event.isError ? 'tool_error' : 'tool_returned', { toolCallId: event.toolCallId });
      observer.search(traceId, readPlan, event.toolCallId, event.content, coverage);
    }
    if (execution === 'read') observer.readResult(event.toolCallId, { failed: event.isError, body: oneText(event.content) });
  });
  pi.on('before_provider_request', event => {
    if (!observer || responsesEndpoint) return;
    if (pending) observer.gap();
    pending = { id: ++requestSequence, accepted: false };
    observer.providerRequest(pending.id, event.payload);
  });
  pi.on('after_provider_response', event => {
    if (!pending) return;
    if (pending.accepted) observer.gap();
    if (event.status >= 200 && event.status < 300) pending.accepted = true;
    else pending = undefined;
  });
  pi.on('message_start', event => {
    if (event.message.role !== 'assistant' || !pending) return;
    if (pending.accepted && !['error', 'aborted'].includes(event.message.stopReason)) {
      observer.providerResponseStarted(pending.id);
    }
    pending = undefined;
  });
  pi.on('message_end', event => {
    if (!observer || event.message.role !== 'assistant') return;
    if (umlSelectionBounds) {
      assistantMessage++;
      const location = umlMentionLocation(event.message);
      if (location) observer.umlMention({ assistantMessage, ...location, atMs: Date.now(),
        adoptionHint: selectionEvidence(event, 'uml-select') });
    } else if (captureUmlChoiceExcerpts) {
      const excerpts = umlChoiceExcerpts(event.message);
      write({ runId, type: 'uml_choice_message', stopReason: event.message.stopReason, excerpts });
    }
    action(event);
  });
  pi.on('agent_end', event => {
    restoreFetch();
    if (!observer) return;
    if (!sawSearchCall) searchLink('tool_call_not_observed');
    if ([...executions.values()].includes('search')) searchLink('tool_result_not_observed');
    if (pending || executions.size) observer.gap();
    const last = event.messages?.at(-1);
    observer.end(last?.role === 'assistant' && last.stopReason === 'stop');
    observer = pending = undefined;
    executions.clear();
  });
  pi.on('session_shutdown', () => {
    restoreFetch();
    observer?.end(false);
    observer = pending = undefined;
    executions.clear();
  });
}
