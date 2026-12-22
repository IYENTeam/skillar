// The adapter emits these events only for a single run, in pi event order.
// A delivered event requires the full pinned body in a model request and a response start.
export function classifyRead(events, options) {
  return inspectRead(events, options).status;
}

export function inspectRead(events, { uri, digest, stepId, requireRequestCoverage = false, umlSelectionBounds = false }) {
  const inconclusive = { status: "unknown", fullBody: false };
  let previous = -1;
  let boundary;
  let firstMention;
  let ended = false;
  let delivered;
  let inlineReady = false;
  let observedBeforeAction = false;
  const attempts = new Map();
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= previous || ended || event.type === "gap") return inconclusive;
    previous = event.seq;
    if (event.type === "end") {
      if (!event.normal) return inconclusive;
      ended = true;
    } else if (event.type === "action" && event.stepId === stepId) {
      boundary ??= event.seq;
    } else if (umlSelectionBounds && event.type === 'uml_mention') {
      firstMention ??= event.seq;
    } else if (event.type === 'model_request_observed' && boundary === undefined) {
      observedBeforeAction = true;
    } else if ((event.type === "inline_ready" || event.type === "inline_delivered") && event.uri === uri &&
        event.digest === digest.replace(/^sha256:/u, "")) {
      inlineReady = true;
      if (event.type === "inline_delivered") delivered ??= event.seq;
    } else if (event.type === "read" && event.uri === uri && event.digest === digest) {
      if (!event.toolCallId || attempts.has(event.toolCallId)) return inconclusive;
      attempts.set(event.toolCallId, "pending");
    } else if (attempts.has(event.toolCallId)) {
      const state = attempts.get(event.toolCallId);
      if (event.type === "read_failed") {
        if (state !== "pending") return inconclusive;
        attempts.set(event.toolCallId, "failed");
      } else if (event.type === "delivered") {
        if (state === "failed") return inconclusive;
        delivered ??= event.seq;
        attempts.set(event.toolCallId, "delivered");
      }
    }
  }
  if (!ended) return inconclusive;
  if (delivered !== undefined) {
    let status = "unknown";
    if (boundary !== undefined && boundary < delivered) status = "late";
    else if (umlSelectionBounds && firstMention !== undefined) {
      status = delivered < firstMention ? "on_time" : "needs_review";
    } else if (!umlSelectionBounds && boundary !== undefined) status = "on_time";
    return { status, fullBody: true };
  }
  if (boundary === undefined || inlineReady) return inconclusive;
  if (attempts.size === 0) {
    return requireRequestCoverage && !observedBeforeAction ? inconclusive : { status: "unread", fullBody: false };
  }
  return [...attempts.values()].every(state => state === "failed") ? { status: "failed", fullBody: false } : inconclusive;
}
