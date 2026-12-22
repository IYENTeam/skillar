import type { RemovalTarget } from "./removal-result";
import { createElement as h, useEffect, useId, useRef, useState } from "react";
import { agentShelfPath, agentShelfSchema, shelfMutationSchema } from "../../shared/dist/agent-shelf.js";
import type { McpConnectionSummary } from "../../shared/dist/mcp-auth.js";
import type { PrivateSkillDetail, PrivateSkillId, PrivateSkillSummary } from "../../shared/dist/private-skills.js";
import { isUnauthorized, readCatalog, readSkill } from "./skills/api";
import { ConnectionsRequestError } from "./mcp-connections";

type Snapshot = {
  shelf: ReturnType<typeof agentShelfSchema.parse>;
  skills: readonly PrivateSkillSummary[];
};

async function shelfRequest(path: string, signal: AbortSignal, method = "GET", body?: object) {
  const response = await fetch(path, {
    method, signal, credentials: "same-origin", mode: "same-origin", cache: "no-store", redirect: "error",
    headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const code = body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error : "shelf_request_failed";
    throw new ConnectionsRequestError(response.status, code);
  }
  return response.json() as Promise<unknown>;
}

export function ConnectionAssignments({ connection, onUnauthorized, onExpired, beginRemoval, settleRemoval, blockedRemoval, refreshRevision = 0 }: {
  connection: McpConnectionSummary; onUnauthorized: () => void; onExpired: () => void;
  refreshRevision?: number;
  blockedRemoval?: Extract<RemovalTarget, { kind: "assignment" }> | null;
  beginRemoval?: (target: RemovalTarget) => string;
  settleRemoval?: (id: string, error?: unknown) => void;
}) {
  const title = useId();
  const controller = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const seenRevision = useRef(refreshRevision);
  const loadSequence = useRef(0);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [skillId, setSkillId] = useState<PrivateSkillId | "">("");
  const [detail, setDetail] = useState<PrivateSkillDetail | null>(null);
  const [digest, setDigest] = useState("");
  const connectionId = connection.connectionId;

  function handleError(cause: unknown, message: string, signal: AbortSignal) {
    if (signal.aborted) return;
    if (isUnauthorized(cause) || (cause instanceof ConnectionsRequestError && cause.status === 401)) onUnauthorized();
    else setError(message);
  }

  async function load(afterChange = false) {
    const signal = controller.current!.signal;
    const sequence = ++loadSequence.current;
    const isCurrent = () => !signal.aborted && sequence === loadSequence.current;
    setBusy(true);
    setError("");
    try {
      const [shelf, catalog] = await Promise.all([
        shelfRequest(agentShelfPath, signal).then(value => agentShelfSchema.parse(value)), readCatalog(signal),
      ]);
      if (isCurrent()) setSnapshot({ shelf, skills: catalog.skills });
    } catch (cause) {
      if (isCurrent()) handleError(cause, afterChange
        ? "저장은 완료됐지만 최신 배정 목록을 불러오지 못했습니다. 목록만 다시 불러오세요."
        : "배정 목록을 불러오지 못했습니다. 다시 시도하세요.", signal);
    } finally { if (isCurrent()) setBusy(false); }
  }

  useEffect(() => {
    const request = new AbortController();
    controller.current = request;
    void load();
    return () => request.abort();
  }, []);

  useEffect(() => {
    if (seenRevision.current === refreshRevision) return;
    seenRevision.current = refreshRevision;
    // A write holds the panel busy and reloads its own snapshot on success.
    if (!locked.current) void load();
  }, [refreshRevision]);

  useEffect(() => {
    if (!skillId) return;
    const request = new AbortController();
    void readSkill(skillId, request.signal).then(value => {
      if (!request.signal.aborted && value.skill.skillId === skillId) setDetail(value);
    }).catch(cause => handleError(cause, "버전을 불러오지 못했습니다. 다시 불러온 뒤 스킬을 선택하세요.", request.signal));
    return () => request.abort();
  }, [skillId]);

  const assignments = snapshot?.shelf.assignments.filter(item => item.connectionId === connectionId) ?? [];
  const selected = snapshot?.skills.find(skill => skill.skillId === skillId);
  const version = detail?.versions.find(item => item.digest === digest);
  const needsShelfSave = selected !== undefined && !snapshot?.shelf.skills.some(item => item.skillId === selected.skillId);

  function pick(id: PrivateSkillId | "") {
    setError(""); setSkillId(id); setDigest(""); setDetail(null);
  }

  async function change(id: PrivateSkillId, targetDigest?: string) {
    if (connection.expiresAt <= Date.now() / 1000) { onExpired(); return; }
    if (!snapshot || busy || error || locked.current) return;
    const previous = assignments.find(item => item.skillId === id);
    if (targetDigest === undefined && (!previous ||
      (blockedRemoval?.skillId === id && blockedRemoval.digest === previous.digest))) return;
    locked.current = true;
    const removalId = targetDigest === undefined && previous
      ? beginRemoval?.({ ...previous, kind: "assignment" }) : undefined;
    const signal = controller.current!.signal;
    setBusy(true); setError(""); setNotice("");
    try {
      if (targetDigest !== undefined && !snapshot.shelf.skills.some(item => item.skillId === id)) {
        // Saving one skill to the agent shelf grants no connection access.
        shelfMutationSchema.parse(await shelfRequest(agentShelfPath, signal, "PUT", { skillId: id }));
      }
      shelfMutationSchema.parse(await shelfRequest(`${agentShelfPath}/assignments`, signal,
        targetDigest === undefined ? "DELETE" : "PUT",
        { connectionId, skillId: id, ...(targetDigest === undefined ? {} : { digest: targetDigest }) }));
      if (removalId) settleRemoval?.(removalId);
      if (signal.aborted) return;
      pick("");
      setSnapshot(null);
      setNotice(targetDigest === undefined ? "스킬 배정을 해제했습니다." : "선택한 스킬 버전을 배정했습니다.");
      await load(true);
    } catch (cause) {
      if (removalId) settleRemoval?.(removalId, cause);
      handleError(cause, "배정 변경을 확인하지 못했습니다. 다시 불러와 현재 상태를 확인하세요.", signal);
    } finally {
      locked.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  return h("section", { className: "connection-assignments", "aria-labelledby": title },
    h("h3", { id: title }, "스킬 배정 관리"),
    h("p", { className: "note" }, "이 OAuth 연결에는 직접 배정한 비공개 스킬 버전만 제공됩니다. 새 버전으로 자동 변경되지 않습니다."),
    h("div", { role: "status" }, notice, busy && h("p", null, "배정 정보를 확인하는 중…")),
    error && h("div", { role: "alert" }, h("p", null, error),
      h("button", { type: "button", className: "button secondary", onClick: () => { pick(""); void load(Boolean(notice)); } }, "다시 불러오기")),
    snapshot && h("div", null,
      assignments.length === 0 ? h("p", null, "배정된 스킬 없음") : h("ul", null, assignments.map(item => {
        const name = snapshot.skills.find(skill => skill.skillId === item.skillId)?.name ?? item.skillId;
        return h("li", { key: item.skillId }, h("strong", null, name), h("code", null, item.digest),
          h("button", { type: "button", className: "button secondary", disabled: busy || !!error || (blockedRemoval?.skillId === item.skillId && blockedRemoval.digest === item.digest),
            "aria-label": `${name} 배정 해제`, onClick: () => void change(item.skillId) }, "배정 해제"));
      })),
      snapshot.skills.length === 0 ? h("p", null, "배정할 받은 스킬이 없습니다. ", h("a", { href: "/skills/" }, "스킬 보관함 보기")) :
        h("form", { onSubmit: event => {
          event.preventDefault();
          if (selected && version) void change(selected.skillId, version.digest);
        } },
        h("label", null, "배정할 받은 스킬", h("select", { value: skillId, disabled: busy || !!error,
          onChange: (event: React.ChangeEvent<HTMLSelectElement>) => pick(snapshot.skills.find(skill => skill.skillId === event.currentTarget.value)?.skillId ?? "") },
        h("option", { value: "" }, "스킬 선택"), [...snapshot.skills].sort((a, b) => a.name.localeCompare(b.name, "ko"))
          .map(skill => h("option", { key: skill.skillId, value: skill.skillId }, skill.name)))),
        skillId && !detail && !error && h("p", { role: "status" }, "버전을 불러오는 중…"),
        detail && h("label", null, "스킬 버전", h("select", { value: digest, disabled: busy || !!error,
          onChange: (event: React.ChangeEvent<HTMLSelectElement>) => setDigest(event.currentTarget.value) }, h("option", { value: "" }, "버전 선택"),
        detail.versions.map(item => h("option", { key: item.digest, value: item.digest },
          `${item.digest === detail.skill.head.digest ? "현재 버전 · " : ""}${item.digest.slice(0, 12)}`)))),
        detail?.versions.length === 0 && h("p", null, "배정할 버전이 없습니다. 다른 스킬을 선택하세요."),
        selected && version && h("div", { className: "note" },
          h("p", null, h("strong", null, `${connection.name} · ${selected.name}`), "에 아래 버전을 배정합니다."),
          h("code", null, version.digest),
          assignments.some(item => item.skillId === selected.skillId && item.digest !== version.digest) &&
            h("p", null, "이 연결에 배정된 기존 버전은 선택한 버전으로 교체됩니다."),
          needsShelfSave && h("p", null, "선택한 스킬 하나를 에이전트 보관함에 추가한 뒤 이 연결에 배정합니다.")),
        h("button", { type: "submit", className: "button primary", disabled: !selected || !version || busy || !!error }, "선택한 버전 배정"))));
}
