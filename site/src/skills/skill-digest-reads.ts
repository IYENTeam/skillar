import {createElement as h} from "react";
import { useEffect, useState } from "react";
import { dashboardPaths, dashboardSkillReadsResultSchema } from "../../../shared/dist/activity-dashboard.js";
import type { DashboardSource } from "../../../shared/dist/activity-dashboard.js";
import type { PrivateSkillDetail } from "../../../shared/dist/private-skills.js";
import { describeFailure, isUnauthorized, readProfiles } from "../dashboard/api";
import { EXPIRED_EMPTY_NOTICE } from "./activity-filters.ts";
import { isMetricsUnauthorized, postDashboard } from "./version-metrics.ts";

import { KitIcon, StateBox } from "../kit/parts.ts";
import { versionName } from "./version-label.ts";
import { mergeDigestReads } from "./skill-digest-reads-core.ts";
import type { DigestReads } from "./skill-digest-reads-core.ts";

export async function readDigestReads(
  sources: readonly DashboardSource[], skillId: string, fromMs: number, signal: AbortSignal,
): Promise<DigestReads> {
  const results = await Promise.all(sources.map(async source => dashboardSkillReadsResultSchema.parse(
    await postDashboard(dashboardPaths.skillReads, {
      profile: source, requestId: crypto.randomUUID(), skillId, firstReadFromMs: fromMs,
    }, signal))));
  return mergeDigestReads(results);
}

type State =
  | { readonly kind: "loading" } | { readonly kind: "no-sources" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "ready"; readonly data: DigestReads };

/** 버전 표와 "처음 읽은 세션" 칸이 함께 쓰는 조회. */
export function useDigestReads(
  skillId: string, active: boolean, period: number, signal: AbortSignal, onUnauthorized: () => void,
): { readonly state: State; readonly retry: () => void } {
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<State>({ kind: "loading" });
  useEffect(() => {
    if (!active) return;
    let live = true;
    setState({ kind: "loading" });
    (async () => {
      const data = await readProfiles(signal);
      const ready = data.profiles.filter(profile => profile.availability === "ready")
        .map(profile => ({ deviceId: profile.deviceId, sourceDomain: profile.sourceDomain }));
      if (!live) return;
      if (ready.length === 0) { setState({ kind: "no-sources" }); return; }
      const merged = await readDigestReads(ready, skillId, Date.now() - period * 24 * 3600000, signal);
      if (live) setState({ kind: "ready", data: merged });
    })().catch((error: unknown) => {
      if (!live || (error instanceof DOMException && error.name === "AbortError")) return;
      if (isUnauthorized(error) || isMetricsUnauthorized(error)) { onUnauthorized(); return; }
      setState({ kind: "failed", message: describeFailure(error, "버전별 읽힘") });
    });
    return () => { live = false; };
  }, [active, period, retry, skillId]);
  return { state, retry: () => setRetry(value => value + 1) };
}

/** 버전(digest)별 "처음 읽은 세션" 수. 저장된 값은 처음 읽은 시각과 세션별 누적 읽기 수뿐이라
 *  기간은 "기간 안에 처음 읽은 세션"이고, 읽기 수는 그 세션들의 누적(기간 밖 읽기 포함)이다. */
export function DigestReadsPanel({ detail, reads: { state, retry }, period, incomplete, onVersion }: {
  readonly detail: PrivateSkillDetail; readonly reads: ReturnType<typeof useDigestReads>; readonly period: number;
  /** 확인할 수 없는 기록이 있으면 빈 표를 "기록이 없다"고 단정하지 않는다. */
  readonly incomplete: boolean;
  readonly onVersion?: ((digest: string) => void) | undefined;
}) {
  // A retained version without a row has no first read in this period, unless records are missing.
  const none = incomplete ? "—" : "0";
  const kept = (digest: string | null) => digest !== null && detail.versions.some(version => version.digest === digest);
  const label = (digest: string | null) => digest === null ? "버전 알 수 없음" :
    kept(digest) ? versionName(detail, digest) : "보관 밖 버전";
  const age = (digest: string | null) => digest === detail.skill.head.digest ? Number.MAX_SAFE_INTEGER
    : detail.versions.find(version => version.digest === digest)?.createdAt ?? 0;
  return h("section", { className: "digest-reads", "aria-labelledby": "digest-reads-title" },
    h("div", { className: "k-colhead" },
      h("h2", { id: "digest-reads-title" }, "버전별 읽기"),
      h("a", { className: "k-ctl", href: sessionsHref(detail.skill.skillId, period) }, "읽은 세션 보기 ↗")),
    state.kind === "loading" ? h(StateBox, { busy: true }, "불러오는 중…") :
    state.kind === "no-sources" ? h(StateBox, null, "준비된 활동 출처가 없어 집계하지 않았습니다.") :
    state.kind === "failed" ? h(StateBox, { live: "alert", action: h("button", { className: "k-ctl", type: "button", onClick: retry }, "다시 시도") }, state.message) :
    state.data.rows.length === 0 ? h(StateBox, null, incomplete ? EXPIRED_EMPTY_NOTICE : `최근 ${period}일 안에 처음 읽힌 기록이 없습니다.`) :
      h("table", { className: "digest-reads__table" },
        h("caption", { className: "sr-only" }, `최근 ${period}일간 각 버전을 처음 읽은 세션과 해당 세션의 누적 읽기 수입니다.`),
        h("thead", null, h("tr", null, h("th", { scope: "col" }, "버전"),
          h("th", { scope: "col" }, "처음 읽은 세션"), h("th", { scope: "col" }, "누적 읽기"),
          onVersion && h("th", { scope: "col" }, "문서"))),
        h("tbody", null, [...state.data.rows, ...detail.versions.filter(version => !state.data.rows.some(row => row.digest === version.digest))
          .map(version => ({ digest: version.digest as string, sessions: null, reads: null }))]
          // The version in use first, then the newest; what is no longer kept goes last.
          .sort((a, b) => age(b.digest) - age(a.digest)).map(row => {
          const digest = row.digest;
          return h("tr", { key: digest ?? "unknown", className: "k-box", "data-current": digest === detail.skill.head.digest || undefined },
            h("td", null, h("b", null, label(digest), digest === detail.skill.head.digest ? " · 현재" : kept(digest) ? " · 보관" : ""), digest !== null && h("code", null, digest.slice(0, 8))),
            h("td", { "data-field": "처음 읽은 세션", title: "그 버전을 읽은 서로 다른 세션 수" }, `${row.sessions ?? none}`),
            h("td", { "data-field": "누적 읽기", title: "그 세션들의 누적 읽기 수(기간 밖 읽기 포함)" }, `${row.reads ?? none}`),
            onVersion && h("td", null, digest !== null && kept(digest) && h("button", { className: "digest-reads__open", type: "button",
              "aria-label": `${label(digest)} 문서 보기`, onClick: () => onVersion(digest) }, h(KitIcon, { name: "right" }))));
        }))));
}

/** 호스팅 세션 화면(스킬 필터 + 기간 + 활동 기간은 최근 활동 기준). 본문은 열지 않는다. */
export function sessionsHref(skillId: string, period: number): string {
  const p = `&period=${period}`;
  return `/dashboard/#/sessions?skill=${encodeURIComponent(skillId)}${p}`;
}
