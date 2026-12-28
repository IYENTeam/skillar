// SPDX-License-Identifier: AGPL-3.0-only
export const mcpSearchTimingHeader = "x-skillar-internal-search-timing";

function parseMcpSearchTiming(value: string | null) {
  const match = /^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}):(\d{13}):(\d{13})$/.exec(value ?? "");
  if (!match) return undefined;
  const [, requestId, received, dispatched] = match;
  const activityReceivedAtMs = Number(received), doDispatchedAtMs = Number(dispatched);
  if (doDispatchedAtMs < activityReceivedAtMs) return undefined;
  return { requestId, activityReceivedAtMs, doDispatchedAtMs };
}

type Stage = "doEnteredAtMs" | "authorityCheckedAtMs" | "providerSettingsReadAtMs" | "assignmentsReadAtMs"
  | "privateCandidatesReadAtMs" | "publicCandidatesReadAtMs" | "packCandidatesReadAtMs" | "candidatesReadyAtMs"
  | "selectionReadyAtMs" | "referencesCheckedAtMs" | "responseAssembledAtMs" | "finalAuthorityCheckedAtMs";

export function mcpSearchTiming(value: string | null, doFetchAtMs: number) {
  const route = parseMcpSearchTiming(value);
  if (!route) return undefined;
  const stages: Partial<Record<Stage, number>> = {};
  let discoveryV1: boolean | undefined;
  let traceId: string | undefined;
  return {
    requestId: route.requestId,
    mark(stage: Stage) { stages[stage] = Date.now(); },
    activate(extended: boolean) { discoveryV1 = extended; },
    correlate(trace: string) { traceId = trace; },
    report() {
      if (discoveryV1 !== undefined) console.info({ event: "mcp_search_activity_timing", ...route, discoveryV1,
        ...(traceId === undefined ? {} : { traceId }), doFetchAtMs, ...stages,
        doFinishedAtMs: Date.now() });
    },
  };
}
