import {createElement as h} from "react";
import type { ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { PRIVATE_SKILL_MAX_RESOURCE_BYTES, PRIVATE_SKILL_MAX_RESOURCES } from "../../../shared/dist/private-skills.js";
import { KitIcon } from "../kit/parts.ts";
import { draftIssues, ENTRYPOINT, formatBytes, mediaTypeFor, mergePickedFiles, readFrontMatter, relativePaths, removeFile } from "./model.ts";
import type { Draft, DraftFile } from "./model.ts";
import { Textarea } from "../../../local/dashboard/foundation/controls/textarea.ts";

export type EditorProps = {
  readonly draft: Draft;
  readonly idPrefix: string;
  readonly busy: boolean;
  readonly notes: readonly string[];
  readonly showErrors?: boolean;
  /** Wording of the third way to start: a new skill is written, an existing one is edited. */
  readonly writeLabel?: string;
  /** Start with the fields open, for a draft that already has unsaved edits. */
  readonly started?: boolean;
  /** Submit row; appears together with the fields. */
  readonly children?: ReactNode;
  readonly onChange: (next: Draft | ((current: Draft) => Draft), notes: readonly string[]) => void;
};

const PICK_LIMIT = 400;

/** Drafts stay in memory; a page exit must not silently discard them. */
export function useDraftGuard(dirty: boolean): void {
  useLayoutEffect(() => {
    if (!dirty || typeof window === "undefined") return;
    const leave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", leave);
    return () => window.removeEventListener("beforeunload", leave);
  }, [dirty]);
}

export type PickedSelection = { readonly files: readonly DraftFile[]; readonly notes: readonly string[] };

function isHidden(path: string): boolean {
  return path.split("/").some(segment => segment.startsWith("."));
}

/** Only the picked files are read, after the pick, and oversize or hidden entries are skipped by name before any byte is read. */
export async function readSelection(list: FileList): Promise<PickedSelection> {
  if (list.length > PICK_LIMIT) {
    return { files: [], notes: [`선택한 파일은 ${list.length}개입니다. 스킬 하나에는 최대 ${PRIVATE_SKILL_MAX_RESOURCES}개를 담을 수 있습니다. 더 작은 폴더를 선택하세요.`] };
  }
  const picked = Array.from(list);
  const paths = relativePaths(picked.map(file => ({ name: file.name, relativePath: file.webkitRelativePath })));
  const notes: string[] = [];
  const kept: { readonly file: File; readonly path: string }[] = [];
  let hidden = 0;
  for (const [index, file] of picked.entries()) {
    const path = paths[index] ?? file.name;
    if (isHidden(path)) hidden += 1;
    else if (file.size > PRIVATE_SKILL_MAX_RESOURCE_BYTES) {
      notes.push(`${path} (${formatBytes(file.size)})는 제외했습니다. 파일 하나는 ${formatBytes(PRIVATE_SKILL_MAX_RESOURCE_BYTES)} 이하여야 합니다.`);
    } else kept.push({ file, path });
  }
  if (hidden > 0) notes.push(`이름이 점으로 시작하는 숨김 파일 ${hidden}개는 제외했습니다.`);
  const files = await Promise.all(kept.map(async ({ file, path }): Promise<DraftFile> => ({
    path, mediaType: mediaTypeFor(path, file.type), bytes: new Uint8Array(await file.arrayBuffer()),
  })));
  return { files, notes };
}

export function DraftEditor({ draft, idPrefix, busy, notes, onChange, showErrors = false, writeLabel = "직접 쓰기", started: initial = false, children }: EditorProps) {
  const [started, setStarted] = useState(initial);
  const start = () => { setStarted(true); setFocusFields(true); };
  const [focusFields, setFocusFields] = useState(false);
  useLayoutEffect(() => {
    if (!focusFields || !started) return;
    setFocusFields(false);
    document.getElementById(`${idPrefix}-document`)?.focus();
  }, [focusFields, started]);
  const folderInput = useRef<HTMLInputElement | null>(null);
  const filesInput = useRef<HTMLInputElement | null>(null);
  const generation = useRef(0);
  const queued = useRef<{ readonly generation: number; readonly selection: PickedSelection } | null>(null);
  const latest = useRef(draft);
  const locked = useRef(busy);
  latest.current = draft;
  locked.current = busy;
  const [undo, setUndo] = useState<Draft | null>(null);
  const [readError, setReadError] = useState("");
  const [readMessage, setReadMessage] = useState("");
  const applySelection = (selection: PickedSelection) => {
    const previous = latest.current;
    const merged = mergePickedFiles(previous, selection.files);
    if (selection.files.length > 0) { setUndo(previous); setStarted(true); }
    latest.current = merged.draft;
    onChange(current => mergePickedFiles(current, selection.files).draft, [...selection.notes, ...merged.notes]);
  };
  useLayoutEffect(() => {
    if (busy) return;
    const pending = queued.current;
    queued.current = null;
    if (pending !== null && generation.current === pending.generation) applySelection(pending.selection);
    setReadMessage("");
  }, [busy]);
  useEffect(() => () => {
    generation.current += 1;
    queued.current = null;
  }, []);
  const id = (name: string) => `${idPrefix}-${name}`;
  const front = readFrontMatter(draft.document);
  const issues = showErrors ? draftIssues(draft) : [];
  const documentErrors = issues.filter(issue => issue.field === "document");
  const fileErrors = issues.filter(issue => issue.field === "files");
  const acknowledgementErrors = issues.filter(issue => issue.field === "acknowledged");
  useLayoutEffect(() => {
    if (busy || !showErrors) return;
    const field = documentErrors.length > 0 ? "document" : fileErrors.length > 0 ? "file-errors" : acknowledgementErrors.length > 0 ? "acknowledged" : null;
    if (field !== null) document.getElementById(id(field))?.focus();
  }, [busy, showErrors]);

  const picked = async (event: React.SyntheticEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const list = input.files;
    if (busy || list === null || list.length === 0) return;
    const id = ++generation.current;
    queued.current = null;
    setReadError("");
    try {
      const reading = readSelection(list);
      input.value = "";
      const selection = await reading;
      if (id !== generation.current) return;
      if (locked.current) {
        queued.current = { generation: id, selection };
        setReadMessage("선택한 파일을 읽었습니다. 진행 중인 작업이 끝나면 수정 내용에 적용합니다.");
      } else applySelection(selection);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (id === generation.current) setReadError("파일을 읽지 못했습니다. 수정 내용은 유지했습니다. 파일을 다시 선택하세요.");
    }
  };

  const fileRows = draft.files.map(file => h("li", { key: file.path, className: "k-file" },
    h("span", null, h("code", null, file.path), h("small", null, `${formatBytes(file.bytes.length)} · ${file.mediaType}`)),
    h("button", { className: "k-ctl", type: "button", disabled: busy,
      "aria-label": `${file.path} 제거`, onClick: () => onChange(current => removeFile(current, file.path), []) }, "제거")));

  const documentBytes = new TextEncoder().encode(draft.document).length;
  const chooseFolder = () => folderInput.current?.click();
  const chooseFiles = () => filesInput.current?.click();
  return h("div", { className: "k-editor", "data-started": started },
    h("input", { ref: folderInput, type: "file", disabled: busy, webkitdirectory: true, multiple: true, hidden: true, tabIndex: -1,
      "aria-hidden": "true", onChange: picked }),
    h("input", { ref: filesInput, type: "file", disabled: busy, multiple: true, hidden: true, tabIndex: -1, "aria-hidden": "true", onChange: picked }),
    h("div", { className: "k-pick", hidden: started },
      h(KitIcon, { name: "upload", size: 32 }),
      h("button", { className: "k-primary", type: "button", disabled: busy, onClick: chooseFolder }, "스킬 폴더 선택\u2026"),
      h("div", { className: "k-pick__other" },
        h("button", { className: "k-link", type: "button", disabled: busy, onClick: chooseFiles }, "파일 선택\u2026"),
        h("button", { className: "k-link", type: "button", disabled: busy, onClick: start }, writeLabel))),
    readError !== "" && h("p", { className: "k-note", role: "alert" }, readError),
    readMessage !== "" && h("p", { className: "k-note", role: "status" }, readMessage),
    notes.length > 0 && h("ul", { className: "k-editor__notes", role: "status", "aria-live": "polite" },
      notes.map(note => h("li", { key: note, className: "k-note" }, note))),
    h("div", { className: "k-editor__fields", hidden: !started },
      h("fieldset", { "aria-labelledby": id("files-title"),
        "aria-invalid": fileErrors.length > 0, "aria-describedby": fileErrors.length > 0 ? id("file-errors") : undefined },
        h("p", { className: "sr-only", id: id("files-title") }, "게시할 파일"),
        h("ul", { className: "k-files", "aria-labelledby": id("files-title") },
          h("li", { className: "k-file" }, h("span", null, h("code", null, ENTRYPOINT), h("small", null, `${formatBytes(documentBytes)} · text/markdown`))),
          fileRows),
        fileErrors.length > 0 && h("p", { id: id("file-errors"), className: "k-error", role: "alert", tabIndex: -1 },
          fileErrors.map(issue => issue.message).join(" ")),
        h("div", { className: "k-acts" },
          h("button", { className: "k-link", type: "button", disabled: busy, onClick: () => setStarted(false) }, "다시 고르기"),
          undo !== null && h("button", { className: "k-link", type: "button", disabled: busy, onClick: () => {
            onChange(current => ({ ...current, document: undo.document, files: undo.files }), []);
            setUndo(null);
          } }, "되돌리기"))),
      h("dl", { className: "k-kv" },
        h("dt", null, "이름"), h("dd", null, front.name === null ? "SKILL.md 메타데이터에서 찾지 못했습니다" : h("code", null, front.name)),
        h("dt", null, "설명"), h("dd", null, front.description === null ? "SKILL.md 메타데이터에서 찾지 못했습니다" : h("code", null, front.description))),
      h(Textarea, { label: `${ENTRYPOINT} (렌더링하지 않는 일반 텍스트)`, code: true,
        id: id("document"), rows: 18, spellCheck: false, autoComplete: "off", disabled: busy,
        "aria-invalid": documentErrors.length > 0, "aria-describedby": documentErrors.length > 0 ? id("document-errors") : undefined,
        value: draft.document,
        onInput: (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
          const document = event.currentTarget.value;
          onChange(current => ({ ...current, document }), []);
        } }),
      documentErrors.length > 0 && h("p", { id: id("document-errors"), className: "k-error", role: "alert" },
        documentErrors.map(issue => issue.message).join(" ")),
      h("label", { className: "k-check" },
        h("input", { id: id("acknowledged"), type: "checkbox", checked: draft.acknowledged, disabled: busy,
          "aria-invalid": acknowledgementErrors.length > 0,
          "aria-describedby": acknowledgementErrors.length > 0 ? id("acknowledgement-errors") : undefined,
          onChange: (event: React.SyntheticEvent<HTMLInputElement>) => {
            const acknowledged = event.currentTarget.checked;
            onChange(current => ({ ...current, acknowledged }), []);
          } }),
        h("span", null,
          h("b", null, "이 파일을 내 비공개 skillar 보관함에 업로드하는 데 동의합니다."),
          h("small", null,
            "기기 활동 수집 동의와 별개입니다. 위에 나열된 파일과 SKILL.md 텍스트만 전송하며, 삭제할 때까지 내 계정에 보관합니다."))),
      acknowledgementErrors.length > 0 && h("p", { id: id("acknowledgement-errors"), className: "k-error", role: "alert" },
        acknowledgementErrors.map(issue => issue.message).join(" ")),
      children));
}

export const PICK_HELP = `${ENTRYPOINT}가 있는 폴더나 파일을 선택하세요. 폴더 안의 구조는 유지하고 최상위 폴더 이름은 제외합니다. 선택한 파일만, 선택할 때 읽습니다.`;
