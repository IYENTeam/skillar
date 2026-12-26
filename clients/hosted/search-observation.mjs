import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const searchCallKey = 'sh.skillar/dev-search-call-id';
const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

function intentMatcher(config) {
  if (!config || config.length > 8192) return;
  try {
    const rules = JSON.parse(config);
    const keys = ['project', 'uml'];
    if (!keys.every(key => Array.isArray(rules[key]) && rules[key].length &&
      rules[key].every(term => typeof term === 'string' && term.trim()))) return;
    const normalize = text => text.normalize('NFKC').toLowerCase().trim();
    return args => Object.fromEntries(keys.map(key => {
      const fields = [args?.current_task, args?.next_action];
      return [key, fields.every(field => typeof field !== 'string') ? 'unknown' :
        rules[key].some(term => fields.some(field => typeof field === 'string' &&
          normalize(field).includes(normalize(term)))) ? 'present' : 'absent'];
    }));
  } catch { /* Invalid observer configuration is inconclusive. */ }
}

export function createSearchObservation({ runtime, destination, file, write, intentConfig }) {
  const matchIntent = intentMatcher(intentConfig);
  if (runtime !== 'pi' || destination !== 'https://dev.skillar.sh/mcp' || !file) return;
  let gap = false;
  const record = (type, fields) => {
    try {
      (write ?? (entry => appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 })))(
        { type, ts: Date.now(), ...fields });
    } catch { gap = true; /* Telemetry must not change MCP behavior. */ }
  };
  const pending = new Map();
  let initialized = false, closed = false;
  let sent = 0, settled = 0;
  record('bridge_start');
  return {
    ready() {
      initialized = true;
      record('bridge_ready');
    },
    outbound(message) {
      if (message.method !== 'tools/call' || message.params?.name !== 'search_skills') return message;
      const callId = pending.get(message.id) ?? randomUUID();
      pending.set(message.id, callId);
      return { ...message, params: { ...message.params, _meta: { ...message.params._meta, [searchCallKey]: callId } } };
    },
    dispatch(body) {
      if (typeof body !== 'string') return;
      let message;
      try { message = JSON.parse(body); } catch { return; }
      const callId = pending.get(message?.id);
      if (!callId || message.params?._meta?.[searchCallKey] !== callId) return;
      const ordinal = ++sent;
      record('search_sent', { callId, ordinal, ...(ordinal === 1 && {
        intents: matchIntent?.(message.params.arguments) ?? { project: 'unknown', uml: 'unknown' },
      }) });
    },
    settle(id, result) {
      const callId = pending.get(id);
      if (!callId) return;
      pending.delete(id);
      settled++;
      const traceId = result?.structuredContent?.trace_id;
      record('search_settled', { callId,
        ...(isUuid(traceId) ? { traceId } : {}) });
    },
    close() {
      if (closed) return;
      closed = true;
      record('bridge_end', { initialized, gap, sent, settled, pending: pending.size });
    },
  };
}

export function observedSearchRoute(event, searchTool = 'mcp_skillar_search_skills') {
  if (event.toolName !== searchTool || event.isError || typeof event.toolCallId !== 'string') return;
  if (event.parentToolCallId !== undefined && (typeof event.parentToolCallId !== 'string' || !event.parentToolCallId)) return;
  const traces = new Set();
  for (const block of Array.isArray(event.content) ? event.content : []) {
    if (block?.type !== 'text') continue;
    try {
      const { trace_id } = JSON.parse(block.text);
      if (isUuid(trace_id)) traces.add(trace_id);
    } catch { /* Ignore non-JSON blocks. */ }
  }
  if (traces.size !== 1) return;
  return { traceId: [...traces][0], route: event.parentToolCallId ? 'indirect' : 'direct' };
}

// Route attribution uses the search trace ID from the tool-result hook, not time proximity.
export function classifySearch({ events, received, routes, coverageComplete }) {
  const [start, ready, end] = ['bridge_start', 'bridge_ready', 'bridge_end']
    .map(type => events.filter(event => event.type === type));
  const sent = events.filter(event => event.type === 'search_sent');
  const settled = events.filter(event => event.type === 'search_settled');
  if (!sent.length) {
    return coverageComplete && start.length === 1 && ready.length === 1 && end.length === 1 &&
      start[0].ts <= ready[0].ts && ready[0].ts <= end[0].ts && end[0].initialized &&
      end[0].gap === false && end[0].sent === 0 && end[0].settled === 0 && end[0].pending === 0 &&
      settled.length === 0 && received.length === 0 && routes.length === 0 ? 'not_called' : 'unknown';
  }
  if (start.length !== 1 || ready.length !== 1 || end.length !== 1 || end[0].gap ||
      end[0].sent !== sent.length || end[0].settled !== settled.length || end[0].pending !== 0 ||
      received.some(event => !sent.some(attempt => attempt.callId === event.callId))) return 'unknown';
  const kinds = new Set();
  for (const { callId } of sent) {
    if (!received.some(event => event.callId === callId)) return 'unknown';
    const traceId = settled.find(event => event.callId === callId)?.traceId;
    const matched = traceId ? routes.filter(event => event.traceId === traceId) : [];
    if (matched.length !== 1 || !['direct', 'indirect'].includes(matched[0].route)) return 'unknown';
    kinds.add(matched[0].route);
  }
  return kinds.size === 1 ? [...kinds][0] : 'both';
}
