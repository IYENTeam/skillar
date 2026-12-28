import {createElement as h} from "react";
import { useRef, useState } from "react";
import type { PrivateSkillId } from "../../../shared/dist/private-skills.js";
import { classifyFailure, describeFailure, isUnauthorized, technicalDetail } from "./api.ts";
import { Help } from "../kit/parts.ts";
import { DraftEditor, PICK_HELP, useDraftGuard } from "./editor.ts";
import { emptyDraft } from "./model.ts";
import type { Draft } from "./model.ts";
import { publishDraft } from "./skill-publish.ts";

export type PublishProps = {
  readonly signal: AbortSignal;
  readonly onPublished: () => void;
  readonly onOpen: (skillId: PrivateSkillId) => void;
  readonly onUnauthorized: () => void;
  /** Leaves the form for the library, where the published skills open. */
  readonly onClose?: () => void;
};

type Outcome =
  | { readonly kind: "none" }
  | { readonly kind: "published"; readonly skillId: PrivateSkillId; readonly name: string; readonly revision: number }
  | { readonly kind: "exists"; readonly skillId: PrivateSkillId };

export function PublishPanel({ signal, onPublished, onOpen, onUnauthorized, onClose }: PublishProps) {
  const [draft, setDraft] = useState<Draft>(() => emptyDraft());
  const [notes, setNotes] = useState<readonly string[]>([]);
  const [problems, setProblems] = useState<readonly string[]>([]);
  const [message, setMessage] = useState("");
  const [detail, setDetail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>({ kind: "none" });
  const [round, setRound] = useState(0);
  const submitting = useRef(false);
  useDraftGuard(draft.document !== "" || draft.files.length > 0);

  const change = (next: Draft | ((current: Draft) => Draft), newNotes: readonly string[]) => {
    setDraft(next);
    if (newNotes.length > 0) setNotes(newNotes);
  };

  const submit = async (event: Event) => {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setOutcome({ kind: "none" });
    setDetail(null);
    try {
      setMessage("게시 중\u2026");
      const built = await publishDraft(draft, signal);
      if (!built.ok) {
        setProblems(built.problems);
        setMessage("");
        return;
      }
      setProblems([]);
      const published = built.detail;
      setOutcome({ kind: "published", skillId: published.skill.skillId, name: published.skill.name, revision: published.skill.head.revision });
      setMessage(`${published.skill.name}을 ${published.skill.head.revision}번째 버전으로 게시했습니다.`);
      setDraft(emptyDraft());
      setRound(value => value + 1);
      setNotes([]);
      onPublished();
    } catch (error) {
      if (isUnauthorized(error)) {
        onUnauthorized();
        return;
      }
      if (classifyFailure(error) === "conflict") setOutcome({ kind: "exists", skillId: draft.skillId });
      setMessage(describeFailure(error, "게시"));
      setDetail(technicalDetail(error));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const openExisting = (outcome.kind === "exists" || onClose !== undefined) && h("button", { className: "k-link", type: "button",
    onClick: () => { if (outcome.kind === "exists") onOpen(outcome.skillId); else onClose?.(); } }, "기존 스킬 열기");
  return h("section", { className: "k-box k-pad k-narrow", "aria-labelledby": "publish-title" },
    h("div", { className: "k-colhead" }, h("h2", { id: "publish-title", tabIndex: -1 }, "새 스킬"),
      h(Help, { label: "새 스킬 도움말", children: `스킬은 SKILL.md와 선택적으로 추가하는 파일로 구성됩니다. 게시하면 내 계정의 새 스킬 ID에 1번째 버전으로 저장합니다. 이후 버전은 해당 스킬 화면에서 게시합니다. ${PICK_HELP}` })),
    h("form", { className: "publish", onSubmit: submit },
      h(DraftEditor, { key: round, draft, idPrefix: "new-skill", busy, notes, onChange: change, showErrors: problems.length > 0 },
        problems.length > 0 && h("div", { role: "alert" },
          h("ul", { className: "k-problems" }, problems.map(problem => h("li", { key: problem }, problem)))),
        h("div", { className: "k-acts" },
          h("button", { className: "k-primary", type: "submit", disabled: busy }, "스킬 게시"), openExisting)),
      h("div", { className: "publish__result" },
        h("p", { className: "k-note", role: "status", "aria-live": "polite" }, message),
        outcome.kind === "published" && h("button", { className: "k-ctl", type: "button", onClick: () => onOpen(outcome.skillId) }, `${outcome.name} 열기`),
        detail !== null && h("details", { className: "k-technical" }, h("summary", null, "기술 정보"), h("code", null, detail))),
      h("div", { className: "publish__existing" }, openExisting)));
}
