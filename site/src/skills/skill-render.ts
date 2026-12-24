import { DEFAULT_SKILL_PERIOD } from "./view-state.ts";
import {createElement as h} from "react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PrivateSkillDetail, PrivateSkillDigest } from "../../../shared/dist/private-skills.js";
import { deleteVersion, setHead, setPinned } from "./api.ts";
import { DraftEditor } from "./editor.ts";
import { when } from "./library.ts";
import { triggerId } from "./skill-delete.ts";
import { NoteLine, isDirty } from "./skill-notes.ts";
import type { Version } from "./skill-state.ts";
import type { useSkillController } from "./skill.ts";
import { VersionDiff } from "./diff-panel.ts";
import { SkillReadsHelp, SkillReadsTab } from "./skill-reads-tab.ts";
import { DataTable, KeyValueGrid, Pill, SegmentedTabs } from "../ui/index.ts";
import type { TableColumn } from "../ui/index.ts";
import { UnmeasuredReads, VersionDocument, VersionFiles } from "./document.ts";
import { iconEl } from "../icon";
import { DigestField, versionLabel } from "./version-label.ts";

function VersionPicker({ detail, digest, onSelect }: {
  readonly detail: PrivateSkillDetail; readonly digest: string; readonly onSelect: (digest: string) => void;
}) {
  return h("label", { className: "skills-version-label" }, h("span", { className: "sr-only" }, "스킬 버전"),
    h("code", { className: "skills-version-value", "aria-hidden": true }, `@${digest.slice(0, 8)}`),
    h("select", { value: digest,
      onChange: (event: React.SyntheticEvent<HTMLSelectElement>) => onSelect(event.currentTarget.value) },
      detail.versions.map(version => h("option", { value: version.digest, key: version.digest },
        versionLabel(detail, version.digest, true)))));
}

export function SkillView(controller: ReturnType<typeof useSkillController>) {
  const { detailState, draftState, detail, name, head, heading, busy, dirty, pending, notes, problems, conflict, publishNote,
    versionsNote, deleteNote, setRetry, setDraftState, setNotes, loadDraft, run, review, publish, exportVersion, removeSkill,
    openConfirmation, confirmation, onBack, skillId, signal, onUnauthorized, summary, workspace, digest, versionPreview } = controller;
  const [localTab, setLocalTab] = useState("document");
  const tab = workspace.view?.tab ?? localTab;
  const changeTab = (next: string, version = workspace.view?.digest ?? "") => {
    if (workspace.view) workspace.onViewChange?.({ ...workspace.view, tab: next, digest: version });
    else setLocalTab(next);
  };
  const advancedTab = tab === "compare" || tab === "files";
  const peek = workspace.view !== undefined && !workspace.view.full;
  const orderedVersions = [...(detail?.versions ?? [])].sort((a, b) =>
    Number(b.digest === head?.digest) - Number(a.digest === head?.digest) || b.createdAt - a.createdAt);
  const selectVersion = (next: string) => {
    if (workspace.view) workspace.onViewChange?.({ ...workspace.view, digest: next });
  };
  const backSlot = workspace.view?.full ? document.getElementById("skill-detail-back-slot") : null;
  const actionsSlot = workspace.view?.full ? document.getElementById("skill-heading-actions") : null;
  const metaSlot = workspace.view?.full ? document.getElementById("skill-heading-meta") : null;
  const pinSlot = workspace.view?.full ? document.getElementById("skill-heading-pin") : null;
  const pinned = detail?.versions.find(version => version.digest === digest)?.pinned === true;
  const editorRef = useRef<HTMLDetailsElement>(null);
  const [openEditor, setOpenEditor] = useState(false);
  useEffect(() => {
    if (!openEditor || tab !== "document" || !editorRef.current) return;
    editorRef.current.open = true;
    editorRef.current.querySelector("summary")?.focus();
    setOpenEditor(false);
  }, [openEditor, tab]);
  const backButton = h("button", { className: "skill-detail-back", type: "button", disabled: busy,
    onClick: () => {
      if (workspace.view || !dirty || confirm("저장하지 않은 수정 내용이 사라집니다. 보관함으로 돌아갈까요?")) onBack();
    } }, "← 스킬 보관함");
  const titleMeta = h("div", { className: "skill-title-meta" },
    h("p", { className: "note skill-description", title: detail?.skill.description ?? summary?.description }, detail?.skill.description ?? summary?.description),
    detail && digest && h(VersionPicker, { detail, digest, onSelect: selectVersion }));
  const panelHead = h("div", { className: "panel__head skill-title-row" },
    !peek && (backSlot ? createPortal(backButton, backSlot) : backButton),
    h("div", { className: "skill-title-text" },
      h("h2", { id: "skill-title", ref: heading, tabIndex: -1 }, name || "스킬"),
      metaSlot ? createPortal(titleMeta, metaSlot) : titleMeta),
    pinned && pinSlot && createPortal(h("span", { className: "skill-heading-pin", role: "img", "aria-label": "고정한 버전", title: "고정한 버전" }, iconEl("pin", 24)), pinSlot));
  if (detailState.status === "gone") return h("section", { className: "skill", "aria-labelledby": "skill-title" },
    panelHead, h("p", { className: "note", role: "status" }, detailState.message),
    draftState.status === "ready" && h("textarea", { className: "document-field", rows: 12, readOnly: true,
      "aria-label": "SKILL.md 수정 내용", value: draftState.draft.document }));

  const versionRow = (version: Version) => {
    const current = head !== null && version.digest === head.digest;
    const reason = current ? "현재 버전입니다. 삭제하려면 먼저 다른 버전을 현재 버전으로 선택하세요."
      : version.pinned ? "고정한 버전입니다. 삭제하려면 먼저 고정을 해제하세요." : null;
    const confirming = pending?.kind === "version" && pending.digest === version.digest;
    return h("div", { key: version.digest, className: "version", "data-current": current ? "true" : undefined },
      h(peek ? "details" : "div", { className: "cluster version__actions" },
        peek && h("summary", null, "작업"),
        workspace.view && h("button", { className: "button secondary", type: "button", onClick: () => selectVersion(version.digest) }, "문서 선택"),
        !current && head !== null && h("button", { className: "button secondary", type: "button", disabled: busy,
          onClick: () => run("현재 버전 변경", () => setHead(skillId, head, version.digest, signal)) }, "현재 버전으로 선택"),
        head !== null && h("button", { className: "button secondary", type: "button", disabled: busy, "aria-pressed": version.pinned,
          onClick: () => run(version.pinned ? "버전 고정 해제" : "버전 고정", () => setPinned(skillId, head, version.digest, !version.pinned, signal)) }, version.pinned ? "고정 해제" : "고정"),
        h("button", { className: "button secondary", type: "button", disabled: busy, onClick: () => exportVersion(version.digest) }, h("code", null, "JSON"), " 내보내기"),
        reason === null && head !== null && (confirming
          ? confirmation({ kind: "version", digest: version.digest }, "내 계정에서 이 버전의 파일을 삭제합니다. 되돌릴 수 없습니다.", "버전 유지",
            () => run("버전 삭제", () => deleteVersion(skillId, head, version.digest, signal)))
          : h("button", { id: triggerId({ kind: "version", digest: version.digest }), className: "button secondary danger-quiet",
            type: "button", disabled: busy, onClick: () => openConfirmation({ kind: "version", digest: version.digest }) }, "버전 삭제…")),
        reason !== null && h("span", { className: "note version__protected" }, reason)));
  };
  const versionColumns: readonly TableColumn<Version>[] = detail === null ? [] : [
    { id: "version", label: "버전", value: version => version.createdAt,
      render: version => versionLabel(detail, version.digest, true) },
    { id: "status", label: "상태", value: version => Number(version.digest === head?.digest),
      render: version => h(Pill, null, version.digest === head?.digest ? "현재 버전" : "보관", version.pinned && " · 고정됨") },
    { id: "created", label: "생성 (KST)", value: version => version.createdAt, render: version => when(version.createdAt) },
    { id: "digest", label: "digest", value: version => version.digest,
      render: version => h("div", null, h("code", null, version.digest.slice(0, 8)), h(DigestField, { digest: version.digest })) },
    { id: "actions", label: "작업", sortable: false, value: () => "", render: versionRow },
  ];
  const editor = draftState.status === "ready" && detail !== null && h("details", { className: "skill-editor-disclosure", ref: editorRef },
    h("summary", null, "현재 버전 편집·게시"),
    h("form", { className: "publish", onSubmit: publish, "aria-labelledby": "edit-title" },
      h("h3", { id: "edit-title", className: "panel__subtitle" }, "새 버전 편집·게시"),
      draftState.draft.base !== null && h("p", { className: "note" }, `리비전 ${draftState.draft.base.revision}에서 시작한 수정본입니다. 선택한 과거 버전의 미리보기와 별개입니다. 게시 전에는 이 화면에만 보관합니다.`),
      h(DraftEditor, { draft: draftState.draft, idPrefix: "edit-skill", busy, notes, showErrors: problems.length > 0,
        onChange: (next, newNotes) => {
          setDraftState(current => {
            switch (current.status) {
              case "ready": return { ...current, draft: typeof next === "function" ? next(current.draft) : next };
              case "loading": case "failed": return current;
              default: { const exhaustive: never = current; return exhaustive; }
            }
          });
          if (newNotes.length > 0) setNotes(newNotes);
        } }),
      isDirty(draftState) && h("p", { className: "note", role: "status" }, "저장하지 않은 수정 내용이 있습니다."),
      problems.length > 0 && h("div", { role: "alert" }, h("ul", { className: "problems" }, problems.map(problem => h("li", { key: problem }, problem)))),
      h("div", { className: "cluster publish__actions" },
        h("button", { className: "button primary", type: "submit", disabled: busy }, "새 버전 게시"),
        conflict && h("button", { className: "button secondary", type: "button", disabled: busy, onClick: review }, "현재 버전 확인"),
        isDirty(draftState) && head !== null && h("button", { className: "button secondary", type: "button", disabled: busy,
          onClick: () => loadDraft(head) }, "수정 내용 버리고 현재 버전 불러오기"),
        h(NoteLine, { note: publishNote }))));
  const versions = detail !== null && h("section", { "aria-labelledby": "versions-title" },
    h("h3", { id: "versions-title", className: "panel__subtitle", tabIndex: -1 }, "버전"),
    h("p", { className: "note" }, "현재 버전은 에이전트가 받는 버전입니다. 고정한 버전은 삭제할 수 없습니다."),
    h("div", { className: "cluster versions__note" }, h(NoteLine, { note: versionsNote })),
    h("div", { className: "version-list" }, h(DataTable<Version>, {
      caption: "보관 버전 · 생성 시각 KST", rows: orderedVersions, columns: versionColumns,
      rowId: version => `version-${version.digest}`, controls: false,
    })));
  const rail = detail !== null && h("aside", { className: "skill-version-rail", "aria-label": "버전 인덱스" },
    h("h3", { className: "panel__subtitle" }, "버전 인덱스"),
    orderedVersions.map(version => h("button", { className: "skill-version-choice", type: "button", key: version.digest,
      "aria-pressed": digest === version.digest, onClick: () => selectVersion(version.digest) },
      h(Pill, null, version.digest === head?.digest ? `r${head.revision} · 현재` : "보관"), h("code", null, version.digest.slice(0, 8)))),
    h("p", { className: "note" }, "현재 head · 불변 digest"), h("code", { className: "version__digest" }, head?.digest.slice(0, 8)),
    head && h(DigestField, { digest: head.digest }));
  const documentContent = h("div", { className: "skill__document" }, h(VersionDocument, { ...versionPreview, digest: digest ?? "" }),
      draftState.status === "failed" && head !== null && h("div", null,
        h("p", { className: "note", role: "status" }, draftState.message),
        h("button", { className: "button secondary", type: "button", onClick: () => loadDraft(head) }, "다시 시도")),
      detail !== null && h(UnmeasuredReads, { detail }), editor);
  const documentTab = h("div", { className: "skill-document-layout" }, documentContent, rail);
  const tools = detail !== null && h("details", { className: "skill-detail-tools", open: advancedTab || undefined },
      h("summary", { "aria-label": actionsSlot && !advancedTab ? "스킬 상세 더보기" : undefined },
        actionsSlot && !advancedTab ? "⋯" : "스킬 상세 도구"),
      h("div", { className: "skill-detail-tools__content" },
      h(SkillReadsHelp, { days: workspace.view?.period ?? DEFAULT_SKILL_PERIOD }),
      h("div", { className: "skill-summary" }, h(KeyValueGrid, { entries: [
        { label: "현재 리비전", value: `r${detail.skill.head.revision}` },
        { label: "보관 버전 수", value: detail.versions.length },
        { label: "선택 digest", value: h("code", null, digest?.slice(0, 8)) },
        { label: "최근 변경", value: when(detail.skill.updatedAt) }, { label: "읽기 기록", value: "읽힘 탭" },
      ] })),
      h("div", { className: "cluster" },
        h("button", { type: "button", className: "button secondary", "aria-pressed": tab === "compare", onClick: () => changeTab("compare") }, "비교"),
        h("button", { type: "button", className: "button secondary", "aria-pressed": tab === "files", onClick: () => changeTab("files") }, "파일")),
      tab === "compare" && h(VersionDiff, { detail, signal, onUnauthorized, active: true }),
      tab === "files" && h(VersionFiles, versionPreview),
      h("details", { className: "skill__danger" }, h("summary", { id: "delete-title" }, "스킬 삭제"),
        h("p", { className: "note" }, "내 계정에서 이 스킬의 모든 버전을 삭제합니다. 보관할 내용은 먼저 내보내세요."),
        h("div", { className: "cluster" }, pending?.kind === "skill"
          ? confirmation({ kind: "skill", name }, `버전 ${detail.versions.length}개를 모두 삭제합니다. 되돌릴 수 없습니다.`, "스킬 유지", removeSkill)
          : h("button", { id: triggerId({ kind: "skill" }), className: "button secondary danger-quiet", type: "button", disabled: busy,
            onClick: () => openConfirmation({ kind: "skill" }) }, "스킬 삭제…"),
        h(NoteLine, { note: deleteNote })))));
  const headingActions = actionsSlot && detail !== null && createPortal(h("div", { className: "skill-detail-actions" },
    h("button", { className: "skill-add", type: "button", disabled: busy || draftState.status !== "ready", onClick: () => {
      setOpenEditor(true);
      if (tab !== "document") changeTab("document");
    } }, "새 버전 게시"),
    !advancedTab && tools), actionsSlot);
  return h("section", { className: peek ? "skill skill--peek" : "skill skill--full", "aria-labelledby": "skill-title" },
    panelHead, headingActions,
    peek && h("div", { className: "skill-title-meta" },
      h("p", { className: "note skill-description" }, detail?.skill.description ?? summary?.description),
      detail && digest && h(VersionPicker, { detail, digest, onSelect: selectVersion })),
    h("p", { className: "note skill__status", role: "status", "aria-live": "polite" },
      detailState.status === "loading" ? "스킬 불러오는 중…" : detailState.status === "failed" ? detailState.message : ""),
    detailState.status === "failed" && h("button", { className: "button secondary", type: "button", onClick: () => setRetry(current => current + 1) }, "다시 시도"),
    peek && detail !== null && h(KeyValueGrid, { entries: [
      { label: "스킬 ID", value: h("code", null, skillId) },
      { label: "head digest", value: head && h(DigestField, { digest: head.digest }) },
      { label: "선택 버전과 head", value: digest === head?.digest ? "같은 버전" : "다른 버전" },
    ] }),
    detail !== null && h(SegmentedTabs, { key: peek ? "peek" : "full", id: "skill-detail", label: "스킬 상세", variant: "underline",
      value: tab === "versions" || tab === "reads" ? tab : "document", onChange: changeTab,
      tabs: [
        { id: "document", label: "문서", content: documentTab }, { id: "versions", label: "버전", content: versions },
        { id: "reads", label: "읽힘", content: h(SkillReadsTab, { detail, signal, onUnauthorized, active: tab === "reads", days: workspace.view?.period ?? DEFAULT_SKILL_PERIOD,
          onVersion: workspace.view?.full ? (version: string) => changeTab("document", version) : undefined,
          ...(peek || !workspace.view ? {} : { onDays: (period: 7 | 30 | 90) => workspace.onViewChange?.({ ...workspace.view!, period }) }) }) },
      ] }),
    (!actionsSlot || advancedTab) && tools);
}
