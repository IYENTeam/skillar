import { DEFAULT_SKILL_PERIOD } from "./view-state.ts";
import {createElement as h} from "react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PrivateSkillDetail, PrivateSkillDigest } from "../../../shared/dist/private-skills.js";
import { deleteVersion, setHead, setPinned } from "./api.ts";
import { DraftEditor, PICK_HELP } from "./editor.ts";
import { Help, KitIcon, Popup, StateBox } from "../kit/parts.ts";
import { when } from "./library.ts";
import { triggerId } from "./skill-delete.ts";
import { NoteLine, isDirty } from "./skill-notes.ts";
import type { Version } from "./skill-state.ts";
import type { useSkillController } from "./skill.ts";
import { VersionDiff } from "./diff-panel.ts";
import { SkillReadsHelp, SkillReadsTab } from "./skill-reads-tab.ts";
import { KeyValueGrid, SegmentedTabs } from "../ui/index.ts";
import { ReadersLink, VersionDocument, VersionFiles } from "./document.ts";
import { DigestField, versionLabel, versionName } from "./version-label.ts";

function VersionPicker({ detail, digest, onSelect }: {
  readonly detail: PrivateSkillDetail; readonly digest: string; readonly onSelect: (digest: string) => void;
}) {
  return h("label", { className: "k-select skill-version-picker" }, h("span", { className: "sr-only" }, "스킬 버전"),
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
  // "새 버전 게시" replaces the document with the form; choosing a tab returns to the document.
  const [editing, setEditing] = useState(false);
  const editorTitle = useRef<HTMLHeadingElement>(null);
  const toolsTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (editing && tab === "document") editorTitle.current?.focus(); }, [editing]);
  const toolsRequested = useRef(false);
  useEffect(() => {
    if (!advancedTab || !toolsRequested.current) return;
    toolsRequested.current = false;
    toolsTitle.current?.focus();
  }, [advancedTab]);
  const [openValue, setOpenValue] = useState<string | null>(null);
  const showTools = (next: "compare" | "files") => {
    setEditing(false);
    changeTab(next);
    document.getElementById(next === "compare" ? "diff-title" : "files-title")?.scrollIntoView?.({ block: "nearest" });
  };
  const backButton = h("button", { className: "skill-back", type: "button", disabled: busy, "aria-label": backSlot ? "스킬 보관함으로 돌아가기" : undefined,
    onClick: () => {
      if (workspace.view || !dirty || confirm("저장하지 않은 수정 내용이 사라집니다. 보관함으로 돌아갈까요?")) onBack();
    } }, backSlot ? "스킬" : "← 스킬 보관함");
  const description = detail?.skill.description ?? summary?.description;
  const titleMeta = h("div", { className: "skill-title-meta" },
    h("p", { className: "skill-description", title: description }, description),
    detail && digest && h(VersionPicker, { detail, digest, onSelect: selectVersion }));
  const panelHead = h("div", { className: "skill-title-row" },
    !peek && (backSlot ? createPortal(backButton, backSlot) : backButton),
    h("h2", { id: "skill-title", className: workspace.view ? "sr-only" : undefined, ref: heading, tabIndex: -1 }, name || "스킬"),
    metaSlot ? createPortal(titleMeta, metaSlot) : titleMeta,
    pinned && pinSlot && createPortal(h("span", { role: "img", "aria-label": "고정한 버전", title: "고정한 버전" }, h(KitIcon, { name: "pin", size: 20 })), pinSlot));
  if (detailState.status === "gone") return h("section", { className: "skill", "aria-labelledby": "skill-title" },
    panelHead, h(StateBox, null, detailState.message),
    draftState.status === "ready" && h("textarea", { className: "skill-kept-draft", rows: 12, readOnly: true,
      "aria-label": "SKILL.md 수정 내용", value: draftState.draft.document }));

  const versionRow = (version: Version) => {
    const current = head !== null && version.digest === head.digest;
    const title = detail === null ? "" : versionName(detail, version.digest);
    const reason = current ? "현재 버전입니다. 삭제하려면 먼저 다른 버전을 현재 버전으로 선택하세요."
      : version.pinned ? "고정한 버전입니다. 삭제하려면 먼저 고정을 해제하세요." : null;
    const confirming = reason === null && pending?.kind === "version" && pending.digest === version.digest;
    return h("li", { key: version.digest, id: `version-${version.digest}`, className: "version k-box", "data-current": current ? "true" : undefined },
      h("div", { className: "version__text" }, h("h4", null, title),
        h("p", null, when(version.createdAt), " · ", h("code", null, version.digest.slice(0, 8)), version.pinned && " · 고정됨")),
      current ? h("span", { className: "version__current" }, h("i", { "aria-hidden": true }), "지금 쓰는 버전")
        : head !== null && h("button", { className: "k-ctl", type: "button", disabled: busy, "aria-label": `${title} 쓰기`,
          onClick: () => run("현재 버전 변경", () => setHead(skillId, head, version.digest, signal)) }, "이 버전 쓰기"),
      h(Popup, { label: `${title} 더보기`, className: "k-menu", trigger: "⋯", closeOnChoose: true },
        h("button", { type: "button", onClick: () => { setEditing(false); changeTab("document", version.digest); } }, "문서 보기"),
        head !== null && h("button", { type: "button", disabled: busy, "aria-pressed": version.pinned,
          onClick: () => run(version.pinned ? "버전 고정 해제" : "버전 고정", () => setPinned(skillId, head, version.digest, !version.pinned, signal)) }, version.pinned ? "고정 해제" : "고정"),
        h("button", { type: "button", disabled: busy, onClick: () => exportVersion(version.digest) }, "JSON 내보내기"),
        h("button", { type: "button", "aria-expanded": openValue === version.digest,
          onClick: () => setOpenValue(open => open === version.digest ? null : version.digest) }, "전체 버전 값 보기"),
        reason === null && head !== null
          ? h("button", { id: triggerId({ kind: "version", digest: version.digest }), className: "k-danger", type: "button", disabled: busy,
            onClick: () => openConfirmation({ kind: "version", digest: version.digest }) }, "버전 삭제…")
          : h("button", { className: "k-danger", type: "button", disabled: true }, "버전 삭제…"),
        reason !== null && h("p", null, reason)),
      openValue === version.digest && h("div", { className: "version__more" }, h(DigestField, { digest: version.digest, open: true })),
      confirming && head !== null && h("div", { className: "version__more" }, confirmation({ kind: "version", digest: version.digest },
        "내 계정에서 이 버전의 파일을 삭제합니다. 되돌릴 수 없습니다.", "버전 유지",
        () => run("버전 삭제", () => deleteVersion(skillId, head, version.digest, signal)))));
  };
  const editor = draftState.status === "ready" && detail !== null && h("section", { className: "k-box k-pad k-narrow", hidden: !editing, "aria-labelledby": "edit-title" },
    h("div", { className: "k-colhead" }, h("h2", { id: "edit-title", ref: editorTitle, tabIndex: -1 }, "새 버전"),
      h(Help, { label: "새 버전 도움말", children: `${draftState.draft.base === null ? "" : `${draftState.draft.base.revision}번째 버전에서 시작한 수정본입니다. 선택한 과거 버전의 미리보기와 별개입니다. 게시 전에는 이 화면에만 보관합니다. `}${PICK_HELP}` })),
    h("form", { className: "publish", onSubmit: publish, "aria-labelledby": "edit-title" },
      h(DraftEditor, { draft: draftState.draft, idPrefix: "edit-skill", busy, notes, showErrors: problems.length > 0, writeLabel: "지금 내용 고치기", started: isDirty(draftState),
        onChange: (next, newNotes) => {
          setDraftState(current => {
            switch (current.status) {
              case "ready": return { ...current, draft: typeof next === "function" ? next(current.draft) : next };
              case "loading": case "failed": return current;
              default: { const exhaustive: never = current; return exhaustive; }
            }
          });
          if (newNotes.length > 0) setNotes(newNotes);
        } },
        isDirty(draftState) && h("p", { className: "k-note", role: "status" }, "저장하지 않은 수정 내용이 있습니다."),
        problems.length > 0 && h("div", { role: "alert" }, h("ul", { className: "k-problems" }, problems.map(problem => h("li", { key: problem }, problem)))),
        h("div", { className: "k-acts" },
          h("button", { className: "k-primary", type: "submit", disabled: busy }, "새 버전 게시"),
          conflict && h("button", { className: "k-ctl", type: "button", disabled: busy, onClick: review }, "현재 버전 확인"),
          isDirty(draftState) && head !== null && h("button", { className: "k-link", type: "button", disabled: busy,
            onClick: () => loadDraft(head) }, "수정 내용 버리고 현재 버전 불러오기"))),
      h("div", { className: "publish__result" }, h(NoteLine, { note: publishNote }))));
  const versions = detail !== null && h("section", { className: "k-narrow skill-versions", "aria-labelledby": "versions-title" },
    h("h3", { id: "versions-title", className: "sr-only", tabIndex: -1 }, "버전"),
    h("div", { className: "skill-versions__hint" }, h("span", null, "에이전트는 지금 쓰는 버전을 받아요"),
      h(Help, { label: "버전 도움말", children: "현재 버전은 에이전트가 받는 버전입니다. 고정한 버전은 삭제할 수 없습니다." })),
    h("div", { className: "versions__note" }, h(NoteLine, { note: versionsNote })),
    h("ul", { className: "k-stack" }, orderedVersions.map(versionRow)));
  const rail = detail !== null && h("aside", { className: "skill-rail", "aria-label": "버전 인덱스" },
    h("h2", null, "버전 인덱스"),
    orderedVersions.map(version => h("button", { className: "skill-rail__version k-box", type: "button", key: version.digest,
      "aria-pressed": digest === version.digest, onClick: () => selectVersion(version.digest) },
      h("b", null, `${versionName(detail, version.digest)} · ${version.digest === head?.digest ? "현재" : "보관"}`), h("code", null, version.digest.slice(0, 8)))),
    head && h("p", { className: "k-note" }, "지금 버전"),
    head && h("code", null, `${versionName(detail, head.digest)} · ${head.digest.slice(0, 8)}`),
    head && h("p", { className: "k-note" }, "이 값이 같으면 내용도 같아요. 게시한 버전은 바뀌지 않아요."),
    head && h(DigestField, { digest: head.digest }));
  const documentContent = h("div", { className: "skill__document" }, h(VersionDocument, { ...versionPreview, digest: digest ?? "" }),
      draftState.status === "failed" && head !== null && digest !== head.digest && h(StateBox, {
        action: h("button", { className: "k-ctl", type: "button", onClick: () => loadDraft(head) }, "다시 시도") }, draftState.message),
      detail !== null && h(ReadersLink, { detail }));
  const deletion = detail !== null && h("section", { className: "k-box k-pad skill__danger", "aria-labelledby": "delete-title" },
    h("h2", { id: "delete-title" }, "스킬 삭제"),
    h("p", { className: "k-note" }, "내 계정에서 이 스킬의 모든 버전을 삭제합니다. 보관할 내용은 먼저 내보내세요."),
    pending?.kind === "skill"
      ? confirmation({ kind: "skill", name }, `버전 ${detail.versions.length}개를 모두 삭제합니다. 되돌릴 수 없습니다.`, "스킬 유지", removeSkill)
      : h("div", { className: "k-acts" }, h("button", { id: triggerId({ kind: "skill" }), className: "k-ctl k-danger", type: "button", disabled: busy,
        onClick: () => openConfirmation({ kind: "skill" }) }, "스킬 삭제…")),
    h(NoteLine, { note: deleteNote }));
  const tools = detail !== null && h("div", { id: "skill-tools", className: "k-pair skill-tools", hidden: !advancedTab },
    h("div", { className: "k-stack" },
      h("section", { className: "k-box k-pad", "aria-labelledby": "tools-title" },
        h("h2", { id: "tools-title", ref: toolsTitle, tabIndex: -1 }, "스킬 상세 도구"),
        h("dl", { className: "k-kv" },
          h("dt", null, "현재 리비전"), h("dd", null, versionName(detail, detail.skill.head.digest)),
          h("dt", null, "보관 버전 수"), h("dd", null, detail.versions.length),
          h("dt", null, "선택한 버전 값"), h("dd", null, h("code", null, digest?.slice(0, 8))),
          h("dt", null, "최근 변경"), h("dd", null, when(detail.skill.updatedAt)),
          h("dt", null, "읽기 기록"), h("dd", null, "읽힘 탭")),
        h("div", { className: "k-acts" },
          h("button", { type: "button", className: "k-ctl", "aria-pressed": tab === "compare", onClick: () => showTools("compare") }, "비교"),
          h("button", { type: "button", className: "k-ctl", "aria-pressed": tab === "files", onClick: () => showTools("files") }, "파일")),
        h(SkillReadsHelp, { days: workspace.view?.period ?? DEFAULT_SKILL_PERIOD })),
      h("section", { className: "k-box k-pad", "aria-labelledby": "files-title" }, h("h2", { id: "files-title" }, "파일"),
        h(VersionFiles, versionPreview)),
      deletion),
    advancedTab && h(VersionDiff, { detail, signal, onUnauthorized, active: true }));
  const documentTab = h("div", null,
    h("div", { className: "skill-document-layout", hidden: advancedTab || editing }, documentContent, rail), editor, tools);
  const actions = detail !== null && h("div", { className: "skill-actions" },
    h("button", { className: "k-primary", type: "button", disabled: busy || draftState.status !== "ready", "aria-expanded": editing && tab === "document", onClick: () => {
      setEditing(tab !== "document" || !editing);
      if (tab !== "document") changeTab("document");
    } }, "새 버전 게시"),
    h("button", { className: "k-ctl k-icon", type: "button", "aria-label": "스킬 상세 더보기", title: "스킬 상세 더보기", "aria-expanded": advancedTab, "aria-controls": "skill-tools",
      onClick: () => {
        setEditing(false);
        toolsRequested.current = !advancedTab;
        changeTab(advancedTab ? "document" : "compare");
      } }, "⋯"));
  return h("section", { className: peek ? "skill skill--peek" : "skill skill--full", "aria-labelledby": "skill-title" },
    panelHead, actionsSlot ? actions && createPortal(actions, actionsSlot) : actions,
    detail === null && detailState.status === "loading" && h(StateBox, { busy: true }, "스킬 불러오는 중…"),
    detail !== null && detailState.status === "loading" && h("p", { className: "k-note", role: "status" }, "스킬 불러오는 중…"),
    detailState.status === "failed" && h(StateBox, { action: h("button", { className: "k-ctl", type: "button", onClick: () => setRetry(current => current + 1) }, "다시 시도") }, detailState.message),
    peek && detail !== null && h(KeyValueGrid, { entries: [
      { label: "스킬 ID", value: h("code", null, skillId) },
      { label: "지금 버전", value: head && h(DigestField, { digest: head.digest }) },
      { label: "선택 버전과 지금 버전", value: digest === head?.digest ? "같은 버전" : "다른 버전" },
    ] }),
    detail !== null && h(SegmentedTabs, { key: peek ? "peek" : "full", id: "skill-detail", label: "스킬 상세", variant: "underline",
      value: tab === "versions" || tab === "reads" ? tab : "document", onChange: next => { setEditing(false); changeTab(next); },
      tabs: [
        { id: "document", label: "문서", content: documentTab }, { id: "versions", label: "버전", content: versions },
        { id: "reads", label: "읽힘", content: h(SkillReadsTab, { detail, signal, onUnauthorized, active: tab === "reads", days: workspace.view?.period ?? DEFAULT_SKILL_PERIOD,
          onVersion: workspace.view?.full ? (version: string) => changeTab("document", version) : undefined,
          ...(peek || !workspace.view ? {} : { onDays: (period: 7 | 30 | 90) => workspace.onViewChange?.({ ...workspace.view!, period }) }) }) },
      ] }));
}
