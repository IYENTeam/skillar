import { createContext, useContext, useEffect, useState } from "react";
import type { SessionSkillReportDto, TraceStep } from "../../src/types.js";
import { hostedSkillLabel, skillKey } from "../state";

let catalogNames: ReadonlyMap<string, string> | undefined;
/** 보관함 스킬 이름표(같은 출처 /api/skills). 못 읽으면 빈 표로 두고 이름 대신 "비공개 스킬 …"을 보인다. */
export function useSkillNames(): ReadonlyMap<string, string> {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(catalogNames ?? new Map());
  useEffect(() => {
    if (catalogNames !== undefined) return;
    const controller = new AbortController();
    fetch("/api/skills", { credentials: "same-origin", signal: controller.signal }).then(r => r.ok ? r.json() : Promise.reject(new Error("skills"))).then((body: unknown) => {
      const list = (body as { skills?: { skillId?: unknown; name?: unknown }[] }).skills ?? [];
      catalogNames = new Map(list.flatMap(item => typeof item.skillId === "string" && typeof item.name === "string" ? [[item.skillId, item.name] as const] : []));
      setNames(catalogNames);
    }, () => undefined);
    return () => controller.abort();
  }, []);
  return names;
}

/** 보고서 안의 컴포넌트가 함께 쓰는 이름표. */
export const SkillNames = createContext<ReadonlyMap<string, string>>(new Map());
export function useSkillLabel(): (uri: string) => string {
  const names = useContext(SkillNames);
  return uri => hostedSkillLabel(uri, names);
}

const isPrivate = (uri: string): boolean => skillKey(uri) !== uri;

/** 서버가 만든 요약 문장은 비공개 스킬을 digest로 부르므로 화면에 그리기 전에 이름으로 바꾼다. */
export function namedStep(step: TraceStep, names: ReadonlyMap<string, string>): TraceStep {
  const { uri, skillUri, manifestDigest, bytes } = step.detail;
  if (step.kind === "load" && typeof uri === "string" && isPrivate(uri)) {
    const version = typeof manifestDigest === "string" ? manifestDigest.replace(/^sha256[:-]/, "").slice(0, 8) : "";
    return { ...step, summary: `load ${hostedSkillLabel(uri, names)}${version && ` @${version}`}` };
  }
  if (step.kind === "read_file" && typeof uri === "string") {
    const owner = typeof skillUri === "string" && isPrivate(skillUri) ? skillUri : isPrivate(uri) ? uri : undefined;
    if (owner === undefined) return step;
    // skill://private/<id>/<digest>/<path>
    const path = uri.split("/").slice(5).join("/");
    return { ...step, summary: `read ${hostedSkillLabel(owner, names)}${path && `/${path}`} (${String(bytes)} bytes)` };
  }
  return step;
}

export function namedReport(report: SessionSkillReportDto, names: ReadonlyMap<string, string>): SessionSkillReportDto {
  return { ...report, tree: { ...report.tree, turns: report.tree.turns.map(turn => ({ ...turn,
    skillSpans: turn.skillSpans.map(span => span.uri !== null && isPrivate(span.uri) ? { ...span, name: hostedSkillLabel(span.uri, names) } : span) })) } };
}
