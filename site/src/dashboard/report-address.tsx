import { useEffect, useState, useSyncExternalStore } from "react";
import type { DashboardProfile } from "../../../shared/dist/activity-dashboard.js";
import { createCloudApi } from "../../../local/dashboard/cloud";
import { EmptyState } from "../../../local/dashboard/foundation/widgets/messages";
import { buildHash, parseHash } from "../../../local/dashboard/state";
import { availabilityCopy, sourceKey } from "./status";

/** What the address asks for. "list" is every address that is not about one device. */
export type ReportAddress =
  | { readonly kind: "list" | "checking" | "unknown" }
  | { readonly kind: "open" | "unavailable"; readonly profile: DashboardProfile }
  | { readonly kind: "failed"; readonly retry: () => void };

// Capture runs before the views' own listener, so a report is never drawn with the previous device.
const subscribe = (listener: () => void) => {
  window.addEventListener("hashchange", listener, true);
  return () => window.removeEventListener("hashchange", listener, true);
};

/** The device of a report comes from its address. Old addresses have none: unless the account has one device only, the session index of each viewable one is asked instead. */
export function useReportAddress(
  enabled: boolean, profiles: readonly DashboardProfile[] | null, signal: AbortSignal, onUnauthorized: () => void,
): ReportAddress {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  const route = parseHash(hash);
  const ready = (profiles ?? []).filter(profile => profile.availability === "ready");
  // The only device needs no search: its reports may have a session that its index does not have.
  // Any other device, also one that cannot be viewed, may be the one the address was made for.
  const only = profiles?.length === 1 ? ready[0] : undefined;
  const sessionId = enabled && route.view === "trace" ? route.sessionId : undefined;
  const search = sessionId !== undefined && route.source === undefined && only === undefined && ready.length > 0
    ? JSON.stringify([sessionId, ready.map(sourceKey)]) : null;
  const [result, setResult] = useState<{ readonly search: string; readonly kind: "unknown" | "failed" }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (search === null || sessionId === undefined) return;
    const controller = new AbortController();
    void Promise.allSettled(ready.map(async profile => {
      const api = createCloudApi({ deviceId: profile.deviceId, sourceDomain: profile.sourceDomain }, { signal, onUnauthorized });
      try {
        return (await api.sessionIndex.events(sessionId, { limit: 1 }, controller.signal)).events.length > 0 ? [sourceKey(profile)] : [];
      } finally { api.dispose(); }
    })).then(answers => {
      if (controller.signal.aborted || signal.aborted) return;
      const found = answers.flatMap(answer => answer.status === "fulfilled" ? answer.value : []);
      if (found.length === 1) location.replace(buildHash({ ...parseHash(location.hash), source: found[0] }));
      else setResult({ search, kind: found.length === 0 && answers.some(answer => answer.status === "rejected") ? "failed" : "unknown" });
    });
    return () => controller.abort();
  }, [search, attempt]);

  // The records page (skills and first prompts) shows one device too. Without a device it keeps the open one.
  const key = sessionId !== undefined ? route.source : enabled && route.view === "dashboard" ? route.src : undefined;
  if (sessionId === undefined && key === undefined) return { kind: "list" };
  if (profiles === null) return { kind: "checking" };
  if (key !== undefined) {
    const profile = profiles.find(item => sourceKey(item) === key);
    return profile === undefined ? { kind: "unknown" } : { kind: profile.availability === "ready" ? "open" : "unavailable", profile };
  }
  if (only !== undefined) return { kind: "open", profile: only };
  // Without any viewable device the page has its own empty state.
  if (search === null) return { kind: "list" };
  if (result?.search !== search) return { kind: "checking" };
  return result.kind === "unknown" ? { kind: "unknown" } :
    { kind: "failed", retry: () => { setResult(undefined); setAttempt(value => value + 1); } };
}

export function ReportAddressNotice({ address }: { readonly address: ReportAddress }) {
  const list = <a className="btn" href={buildHash({ view: "sessions", filter: {} })}>세션 목록으로 가기</a>;
  switch (address.kind) {
    case "unknown": return <EmptyState title="어느 기기의 보고서인지 알 수 없습니다"
      description="이 주소만으로는 기기를 찾을 수 없습니다. 세션 목록에서 세션을 골라 보고서를 다시 여세요." action={list} />;
    case "unavailable": return <EmptyState title="이 기기의 보고서를 볼 수 없습니다"
      description={availabilityCopy(address.profile.availability).explanation} action={list} />;
    case "failed": return <EmptyState title="어느 기기의 보고서인지 확인하지 못했습니다"
      description="연결 상태를 확인하고 다시 시도하세요."
      action={<><button type="button" className="btn" onClick={address.retry}>다시 시도</button> {list}</>} />;
    default: return null;
  }
}
