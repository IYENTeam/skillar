// The adapter emits these events only for a single run, in pi event order.
// A delivered event requires the full pinned body in a model request and a response start.
export function classifyRead(events, { uri, digest, stepId, requireRequestCoverage = false }) {
  let previous = -1;
  let boundary;
  let ended = false;
  let delivered;
  let inlineReady = false;
  let observedBeforeAction = false;
  const attempts = new Map();
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= previous || ended || event.type === "gap") return "unknown";
    previous = event.seq;
    if (event.type === "end") {
      if (!event.normal) return "unknown";
      ended = true;
    } else if (event.type === "action" && event.stepId === stepId) {
      boundary ??= event.seq;
    } else if (event.type === 'model_request_observed' && boundary === undefined) {
      observedBeforeAction = true;
    } else if ((event.type === "inline_ready" || event.type === "inline_delivered") && event.uri === uri &&
        event.digest === digest.replace(/^sha256:/u, "")) {
      inlineReady = true;
      if (event.type === "inline_delivered") delivered ??= event.seq;
    } else if (event.type === "read" && event.uri === uri && event.digest === digest) {
      if (!event.toolCallId || attempts.has(event.toolCallId)) return "unknown";
      attempts.set(event.toolCallId, "pending");
    } else if (attempts.has(event.toolCallId)) {
      const state = attempts.get(event.toolCallId);
      if (event.type === "read_failed") {
        if (state !== "pending") return "unknown";
        attempts.set(event.toolCallId, "failed");
      } else if (event.type === "delivered") {
        if (state === "failed") return "unknown";
        delivered ??= event.seq;
        attempts.set(event.toolCallId, "delivered");
      }
    }
  }
  if (!ended || boundary === undefined) return "unknown";
  if (delivered !== undefined) return delivered < boundary ? "on_time" : "late";
  if (inlineReady) return "unknown";
  if (attempts.size === 0) return requireRequestCoverage && !observedBeforeAction ? "unknown" : "unread";
  return [...attempts.values()].every(state => state === "failed") ? "failed" : "unknown";
}
