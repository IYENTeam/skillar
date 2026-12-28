import {createElement as h} from "react";
import { useEffect, useState } from "react";
import type { PrivateSkillDetail, PrivateSkillDigest } from "../../../shared/dist/private-skills.js";
import { KitIcon, StateBox } from "../kit/parts.ts";
import { SegmentedTabs } from "../ui/index.ts";
import { describeFailure, isUnauthorized, readExport } from "./api.ts";
import { draftFromExport, formatBytes } from "./model.ts";
import type { DraftState, Resources } from "./skill-state.ts";
import { MarkdownViewer, CodeBlock } from "../../../local/dashboard/foundation/viewers";

type Preview =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "ready"; readonly document: string; readonly resources: Resources };

/** Markdown's structural subset, built only with escaped Preact text nodes. HTML is always literal. */
export function FormattedDocument({ text }: { readonly text: string }) {
  return h(MarkdownViewer, { text });
}

export function useVersionPreview({ detail, digest, draftState, signal, onUnauthorized, retryHead }: {
  readonly detail: PrivateSkillDetail | null; readonly digest: PrivateSkillDigest | null; readonly draftState: DraftState;
  readonly signal: AbortSignal; readonly onUnauthorized: () => void;
  readonly retryHead: () => void;
}) {
  const [preview, setPreview] = useState<Preview>({ kind: "loading" });
  const [retry, setRetry] = useState(0);
  const [loadedDigest, setLoadedDigest] = useState<PrivateSkillDigest | null>(null);
  const current = detail !== null && digest === detail.skill.head.digest && draftState.status === "ready"
    ? { document: draftState.baseline.document, resources: draftState.resources } : null;
  const skillId = detail?.skill.skillId;
  useEffect(() => {
    if (skillId === undefined || digest === null || digest === detail?.skill.head.digest) return;
    let active = true;
    setPreview({ kind: "loading" });
    readExport(skillId, digest, signal).then(async exported => {
      const draft = await draftFromExport(exported, { digest, revision: detail?.skill.head.revision ?? 1 });
      if (active) { setLoadedDigest(digest); setPreview({ kind: "ready", document: draft.document, resources: exported.package.manifest.resources }); }
    }).catch((error: unknown) => {
      if (!active || (error instanceof DOMException && error.name === "AbortError")) return;
      if (isUnauthorized(error)) { onUnauthorized(); return; }
      setLoadedDigest(digest);
      setPreview({ kind: "failed", message: describeFailure(error, "버전 문서 불러오기") });
    });
    return () => { active = false; };
  }, [skillId, digest, current?.document, retry, signal]);
  const currentPreview: Preview = current !== null ? { kind: "ready", ...current }
    : draftState.status === "failed" ? { kind: "failed", message: draftState.message } : { kind: "loading" };
  return { preview: digest === detail?.skill.head.digest ? currentPreview
    : loadedDigest === digest ? preview : { kind: "loading" } satisfies Preview,
    retry: digest === detail?.skill.head.digest ? retryHead : () => setRetry(value => value + 1) };
}

export function VersionDocument({ preview, retry, digest }: {
  readonly preview: Preview; readonly retry: () => void; readonly digest: string;
}) {
  if (preview.kind === "loading") return h(StateBox, { busy: true }, "버전 문서 불러오는 중");
  if (preview.kind === "failed") return h(StateBox, { action: h("button", { className: "k-ctl", type: "button", onClick: retry }, "다시 시도") }, preview.message);
  return h("section", { className: "skill-document k-box", "aria-label": "선택한 버전 문서", "data-digest": digest.slice(0, 8) },
    h("p", { className: "skill-document__name" }, h("span", { className: "k-doc" }, h(KitIcon, { name: "doc", size: 20 })), "SKILL.md"),
    h(SegmentedTabs, { id: "document-format", label: "문서 표시",
      tabs: [
        { id: "formatted", label: "Formatted", content: h(FormattedDocument, { text: preview.document }) },
        { id: "raw", label: "Raw", content: h(CodeBlock, { value: preview.document, language: "markdown", label: "SKILL.md" }) },
      ] }));
}

export function VersionFiles({ preview, retry }: { readonly preview: Preview; readonly retry: () => void }) {
  if (preview.kind !== "ready") return h(VersionDocument, { preview, retry, digest: "" });
  return h("ul", { className: "k-files" }, preview.resources.map(resource =>
    h("li", { key: resource.path, className: "k-file" }, h("span", null, h("code", null, resource.path),
      h("small", null, `${formatBytes(resource.bytes)} · ${resource.mediaType}`)))));
}

/** The session list narrowed to successful reads of the current version. */
export function ReadersLink({ detail }: { readonly detail: PrivateSkillDetail }) {
  // 세션 목록 해시 필터와 같은 직렬화(local/dashboard/state.ts의 serializeFilter): skill,loadStatus 순.
  const headUri = `skillar://private/${detail.skill.skillId}/${detail.skill.head.digest}/SKILL.md`;
  return h("p", { className: "skill-readers-link" }, h("a", { className: "k-link", href: `/sessions/#/sessions?skill=${encodeURIComponent(headUri)}&loadStatus=succeeded` }, "현재 버전을 읽은 세션 보기"));
}
