const marker = '\n\n[next_required] ';

export function nextRequiredText(ref) {
  return `${marker}${JSON.stringify(ref)}\nRead this pinned skill with mcp_read_resource before applying any skill from read_plan. Apply an explicit-invocation skill only if the user asked for it; otherwise say its need is not covered. Preserve any pack rules from read_plan.`;
}

// Only the exact bridge trailer may follow the verified skill body.
export function splitNextRequired(text) {
  if (typeof text !== 'string') return;
  const offset = text.lastIndexOf(marker);
  if (offset < 0) return;
  try {
    const ref = JSON.parse(text.slice(offset + marker.length).split('\n', 1)[0]);
    if (text.slice(offset) === nextRequiredText(ref) && typeof ref.uri === 'string' &&
        typeof ref.digest === 'string' && typeof ref.before_action === 'string' && typeof ref.step_id === 'string') {
      return { body: text.slice(0, offset), ref };
    }
  } catch { /* not a bridge trailer */ }
}

function requiredRefs(result) {
  const { discovery } = result?.structuredContent ?? {};
  if (result?.isError || discovery?.version !== 1 || !Array.isArray(discovery.read_plan)) return [];
  const refs = new Map();
  for (const step of discovery.read_plan) {
    const { step_id, before_action, required } = step ?? {};
    if (typeof step_id !== 'string' || typeof before_action !== 'string' || !Array.isArray(required)) return [];
    for (const ref of required) {
      const { uri, digest } = ref ?? {};
      if (typeof uri !== 'string' || !uri || typeof digest !== 'string' || !digest) return [];
      if (!refs.has(uri)) refs.set(uri, { uri, digest, step_id, before_action });
      else if (refs.get(uri).digest !== digest) return [];
    }
  }
  return [...refs.values()];
}

export function createNextRequired() {
  let plan = { refs: [], read: new Set() };
  const pending = new Map();
  return {
    request({ id, method, params }) {
      if (method === 'notifications/cancelled') pending.delete(params?.requestId);
      if (id === undefined) return;
      if (method === 'tools/call' && params?.name === 'search_skills') {
        plan = { refs: [], read: new Set() };
        pending.set(id, { plan });
      } else if (method === 'resources/read' && plan.refs.some(ref => ref.uri === params?.uri)) {
        pending.set(id, { plan, uri: params.uri });
      }
    },
    failed(id) { pending.delete(id); },
    response(message) {
      if (message.id === undefined || message.method) return message;
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (!request || request.plan !== plan || message.error) return message;
      const { result } = message;
      if (!request.uri) {
        plan.refs = requiredRefs(result);
        return message;
      }
      const [resource] = result?.contents ?? [];
      if (result?.contents?.length !== 1 || resource?.uri !== request.uri ||
          typeof resource.text !== 'string' || !resource.text) return message;
      plan.read.add(request.uri);
      const next = plan.refs.find(ref => !plan.read.has(ref.uri));
      return next ? { ...message, result: { ...result, contents: [
        { ...resource, text: resource.text + nextRequiredText(next) },
      ] } } : message;
    },
  };
}
