import type { RemovalTarget, RemovalView } from "./removal-result";
import {createElement as h} from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Model } from "./mcp-connections";
import { connectionStatus } from "./mcp-connections";
import { readProfiles, describeFailure, isUnauthorized } from "./dashboard/api";
import { ConnectDevice, DeviceCard } from "./dashboard/devices";
import type { DeviceState } from "./dashboard/devices";
import { describeConsent } from "./dashboard/consent";
import { DataTable, FacetPanel, KeyValueGrid, PeekPanel, Pill, Skeleton, usePeekSelection } from "./ui";
import type { TableColumn, TableSort } from "./ui";
import { KST_TIME_ZONE } from "./time.ts";
import { iconEl } from "./icon";
import { ConnectionAssignments } from "./connection-assignments";

type Row = {
  readonly id: string; readonly name: string; readonly kind: string;
  readonly status: string; readonly scope: string; readonly created: number;
  readonly lastUsedAt?: number | null; readonly localOnly?: boolean;
  readonly device?: DeviceState;
  readonly mcp?: Model["connections"][number];
};
const kinds = ["기기", "OAuth", "개인 토큰"];
// 해제된 기기·토큰은 화면에 보이지 않는다(서버 응답·감사 기록은 그대로). 상태 필터에도 없다.
const states = ["활성", "만료"];
const date = (seconds: number) => `${new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeZone: KST_TIME_ZONE }).format(seconds * 1000)} KST`;
const relativeFormat = new Intl.RelativeTimeFormat("ko", { numeric: "auto" });
// "방금/N분 전/N일 전" 수준의 좁은 상대 시각.
const relative = (seconds: number) => {
  const delta = Math.floor(Date.now() / 1000) - seconds;
  if (delta < 60) return "방금";
  if (delta < 3600) return relativeFormat.format(-Math.floor(delta / 60), "minute");
  if (delta < 86400) return relativeFormat.format(-Math.floor(delta / 3600), "hour");
  return relativeFormat.format(-Math.floor(delta / 86400), "day");
};
const statusText = { active: "활성", expired: "만료", revoked: "해제됨" } as const;

export function connectionRows(model: Model, devices: readonly DeviceState[], now: number): readonly Row[] {
  return [
    ...devices.map(device => ({
      // 토큰 해시 대신 기기 이름(승인 시 저장된 label). 없으면 "이름 없음 · id 앞6"로 미제공을 명시.
      id: `device:${device.deviceId}`,
      name: device.label?.trim() ? device.label.trim() : `이름 없음 · ${device.deviceId.slice(0, 6)}`,
      kind: "기기",
      status: device.revokedAt === null ? "활성" : "해제됨",
      scope: describeConsent(device.consent), created: device.createdAt,
      lastUsedAt: device.lastUsedAt, localOnly: device.consent.mode === "local-only", device,
    })),
    ...model.connections.map(mcp => ({
      id: mcp.connectionId, name: mcp.name, kind: mcp.kind === "oauth" ? "OAuth" : "개인 토큰",
      status: statusText[connectionStatus(mcp, now)], scope: "비공개 스킬 읽기", created: mcp.createdAt, mcp,
    })),
  ];
}

function readView() {
  const query = new URL(location.href).searchParams;
  const direction = query.get("direction") === "ascending" ? "ascending" : "descending";
  return {
    q: query.get("q") ?? "",
    kind: query.getAll("kind").filter(value => kinds.includes(value)),
    status: query.has("status") ? query.getAll("status").filter(value => states.includes(value)) : ["활성"],
    sort: { column: query.get("sort") ?? "created", direction } satisfies TableSort,
  };
}

function RecentRemoval({ result }: { result: RemovalView }) {
  const { record, connection, present, checking, outcome } = result;
  const assignment = record.target.kind === "assignment" ? record.target : null;
  const current = present === null ? "확인하지 못했습니다." : assignment
    ? (present ? "이 버전이 배정되어 있습니다." : "이 버전이 배정되어 있지 않습니다.")
    : (present ? (connection.expiresAt <= Date.now() / 1000 ? "만료됨" : "활성") : "해제됨");
  return h("section", { className: "note connection-removal-result", "aria-label": "직전 해제 요청" },
    h("p", null, assignment ? "스킬 배정 해제 · " : "OAuth 연결 해제 · ", connection.name,
      assignment && h("span", null, " · 스킬 ", h("code", null, assignment.skillId), " · 버전 ", h("code", null, assignment.digest))),
    h("div", { role: "status" },
      h("p", null, "현재 상태: ", checking ? "확인 중…" : current),
      h("p", null, "직전 결과: ", outcome === "complete" ? "해제 완료" : outcome === "retry"
        ? (assignment && (connection.revokedAt !== null || connection.expiresAt <= Date.now() / 1000)
          ? "해제가 반영되지 않았습니다. 활성 OAuth 연결에서만 다시 시도할 수 있습니다."
          : "요청이 끝났지만 해제가 반영되지 않았습니다. 해당 연결의 관리 화면에서 다시 시도할 수 있습니다.")
        : "해제 결과를 아직 확인하지 못했습니다.")),
    outcome !== "complete" && h("button", { type: "button", className: "button secondary", disabled: checking,
      onClick: () => void result.refresh() }, "상태 다시 확인"),
    outcome === "complete" && h("button", { type: "button", className: "button secondary",
      onClick: () => result.dismiss(record.id) }, "결과 닫기"));
}

export function ConnectionsWorkspace({ model, operationMessage, onUnauthorized, removal, beginRemoval, settleRemoval, assignmentRefresh = 0 }: {
  readonly removal?: RemovalView | null;
  readonly assignmentRefresh?: number;
  readonly beginRemoval?: (target: RemovalTarget) => string;
  readonly settleRemoval?: (id: string, error?: unknown) => void;
  readonly model: Model; readonly operationMessage: string; readonly onUnauthorized: () => void;
}) {
  const [view, setView] = useState(readView);
  const [selected, select] = usePeekSelection("connection");
  const [devices, setDevices] = useState<readonly DeviceState[]>([]);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState("");
  const [ingestEnabled, setIngestEnabled] = useState(false);
  const [revision, setRevision] = useState(0);
  const [, refreshClock] = useState(0);
  const refreshConnectionStatus = () => refreshClock(value => value + 1);
  const signal = useRef(new AbortController());
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (selected !== null) setOpener(document.querySelector<HTMLElement>(`[data-assignment-connection="${CSS.escape(selected)}"], .connection-row[data-id="${CSS.escape(selected)}"]`));
  }, [selected, model.connections, devices]);
  useEffect(() => {
    const restore = () => setView(readView());
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    signal.current = controller;
    setLoading(true);
    void readProfiles(controller.signal).then(result => {
      setDevices(result.devices.map(device => ({ ...device, version: device.consentVersion,
        label: device.label ?? null, lastUsedAt: device.lastUsedAt ?? null })));
      setIngestEnabled(result.ingestEnabled);
      setFailure("");
    }).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (isUnauthorized(error)) { onUnauthorized(); return; }
      setFailure(describeFailure(error, "기기 조회"));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision]);
  const change = (next: typeof view) => {
    const url = new URL(location.href);
    for (const key of ["q", "kind", "status", "sort", "direction"]) url.searchParams.delete(key);
    if (next.q) url.searchParams.set("q", next.q);
    next.kind.forEach(value => url.searchParams.append("kind", value));
    if (next.status.length) next.status.forEach(value => url.searchParams.append("status", value));
    else url.searchParams.set("status", "all");
    url.searchParams.set("sort", next.sort.column);
    url.searchParams.set("direction", next.sort.direction);
    history.replaceState(null, "", url);
    setView(next);
  };
  const selectedOAuth = model.connections.find(connection => connection.connectionId === selected &&
    connection.kind === "oauth" && connection.revokedAt === null && connection.scopes.includes("skills:read"));
  const expiresAt = selectedOAuth?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const remaining = expiresAt * 1000 - Date.now();
      if (remaining <= 0) refreshClock(value => value + 1);
      else timer = setTimeout(check, Math.min(remaining, 0x7fffffff));
    };
    check();
    return () => clearTimeout(timer);
  }, [expiresAt]);
  const allRows = connectionRows(model, devices, Date.now() / 1000);
  const rows = allRows.filter(row => row.status !== "해제됨");
  const filtered = rows.filter(row => (!view.kind.length || view.kind.includes(row.kind)) &&
    (!view.status.length || view.status.includes(row.status)) &&
    `${row.name} ${row.id}`.toLocaleLowerCase("ko").includes(view.q.toLocaleLowerCase("ko")));
  const busy = loading || model.phase === "checking" || model.phase === "loading";
  const countKnown = !busy && !failure && model.phase === "ready";
  const current = allRows.find(row => row.id === selected && (row.status !== "해제됨" ||
    removal?.record.target.connectionId === row.id));
  const assignmentEntry = new URL(location.href).searchParams.get("assign") === "1";
  const inPanel = removal && selected === removal.record.target.connectionId && current;
  const blockedRemoval = removal?.outcome === "unknown" ? removal.record.target : null;
  const assignable = rows.filter(row => row.mcp?.kind === "oauth" && row.status === "활성" && row.mcp.scopes.includes("skills:read"));
  const columns: readonly TableColumn<Row>[] = [
    { id: "name", label: "이름 / 토큰", value: row => row.name, render: row =>
      h("button", { type: "button", className: "connection-row", "data-id": row.id, "data-name": "",
        onClick: (event: MouseEvent) => {
          if (event.currentTarget instanceof HTMLElement) setOpener(event.currentTarget);
          select(row.id);
        } }, row.name) },
    { id: "kind", label: "종류", value: row => row.kind, render: row =>
      h("span", { className: "kind-badge" },
        iconEl(row.kind === "개인 토큰" ? "key-round" : row.kind === "OAuth" ? "shield-check" : "monitor"),
        h("span", { className: "kind-badge__text" }, row.kind)) },
    { id: "status", label: "상태", value: row => row.status, render: row =>
      row.status === "활성" || row.status === "해제됨"
        ? h("span", { className: `status-badge status-badge--${row.status === "활성" ? "active" : "revoked"}` },
            iconEl(row.status === "활성" ? "circle-check" : "circle-x"), h("span", { className: "status-badge__text" }, row.status))
        : h(Pill, null, row.status) },
    { id: "scope", label: "범위", value: row => row.scope, render: row =>
      // 로컬 전용은 문장 대신 아이콘 하나(툴팁에 설명). 다른 동의는 기존 문장 유지.
      row.localOnly
        ? h("span", { className: "scope-local", title: "로컬 전용. 아무것도 업로드하지 않습니다." },
            iconEl("cloud-off"), h("span", { className: "sr-only" }, "로컬 전용. 아무것도 업로드하지 않습니다."))
        : row.scope },
    // 좁은 상대 시각 열("방금/12일 전"). 아직 기록이 없으면 미측정을 명시한다.
    { id: "lastUsed", label: "최근 사용", value: row => row.lastUsedAt ?? 0, render: row =>
      row.kind === "기기"
        ? h("span", { className: "last-used", title: row.lastUsedAt ? date(row.lastUsedAt) : "아직 사용 기록이 없습니다" },
            row.lastUsedAt ? relative(row.lastUsedAt) : "미측정")
        : "-" },
    { id: "created", label: "생성일", value: row => row.created, render: row => date(row.created) },
  ];
  const common = {
    signal: signal.current.signal, onChanged: () => setRevision(value => value + 1),
    onUnauthorized,
  };
  return h("div", null,
    removal && !inPanel && h(RecentRemoval, { result: removal }),
    assignmentEntry && model.phase === "ready" && h("section", { className: "connection-assignments", "aria-label": "스킬을 배정할 연결" },
      h("h2", null, "스킬을 배정할 연결"),
      assignable.length === 0 ? h("p", null, "활성 OAuth 연결이 없습니다. ",
        h("a", { href: "/#connect" }, "연결 안내 보기")) :
        assignable.map(row => h("button", { key: row.id, type: "button", className: "button secondary",
          "data-assignment-connection": row.id, onClick: () => select(row.id) }, row.name))),
    h("div", { className: "connections-toolbar" },
      h("h2", { id: "connections-title" }, "토큰 / 기기"),
      h("label", { className: "connections-search" }, h("span", { className: "sr-only" }, "연결 검색"),
        h("span", { className: "connections-search__box" }, iconEl("search"),
          h("input", { type: "search", placeholder: "연결 검색", value: view.q,
            onInput: event => change({ ...view, q: event.currentTarget.value }) })))),

    failure && h("p", { role: "status", className: "note" }, failure,
      h("button", { type: "button", className: "button secondary", onClick: common.onChanged }, "기기 다시 불러오기")),
    busy && h(Skeleton, { label: "연결 목록을 불러오는 중", rows: 2 }),
    !busy && h("div", { className: "connections-grid" },
      h("details", { className: "connections-filters" },
        h("summary", null, iconEl("chevron-right", 16, "icon disclosure"), iconEl("funnel"), "필터"),
        h(FacetPanel, { title: "연결 필터", scope: countKnown ? `받은 전체 목록 ${rows.length}개 기준` : "일부 목록을 확인하지 못했습니다.",
          groups: [
            { id: "kind", label: "종류", values: kinds.map(label => ({ id: label, label, count: rows.filter(row => row.kind === label).length })) },
            { id: "status", label: "상태", values: states.map(label => ({ id: label, label, count: rows.filter(row => row.status === label).length })) },
          ], selected: { kind: view.kind, status: view.status },
          onChange: (group, values) => change({ ...view, [group]: [...values] }) })),
      h(DataTable<Row>, { caption: countKnown ? `연결 ${filtered.length}개` : "연결 수 확인 불가",
        rows: filtered, columns, rowId: row => row.id, sort: view.sort, onSort: sort => change({ ...view, sort }) })),
    countKnown && rows.length === 0 && h("p", { className: "ui-empty" },
      "아직 연결이 없습니다. ", h("a", { className: "button secondary", href: "#endpoint-title" }, "MCP 설정으로 연결하기")),
    h("details", { className: "connections-pairing" },
      h("summary", null, iconEl("chevron-right", 16, "icon disclosure"), iconEl("plus"), "새 기기 연결"),
      h(ConnectDevice, { ...common, origin: location.origin })),
    selected !== null && (opener !== null || !loading) && h(PeekPanel, {
      children: null,
      id: "connection-peek", selectedId: selected, title: current?.name ?? "연결을 찾을 수 없습니다",
      returnFocus: opener,
      onClose: () => select(null),
    }, current ? h("div", { "data-id": current.id },
      inPanel && removal && h(RecentRemoval, { result: removal }),
      operationMessage && h("p", { role: "status", className: "note", "data-operation-status": "" }, operationMessage),
      h(KeyValueGrid, { entries: [
        { label: "식별자", value: h("code", null, current.id) },
        { label: "종류", value: current.kind }, { label: "상태", value: h(Pill, null, current.status) },
        { label: "범위", value: current.scope }, { label: "생성일", value: date(current.created) },
        { label: "사용량", value: "미측정" },
        ...(current.mcp ? [
          { label: "만료일", value: date(current.mcp.expiresAt) },
          { label: "권한", value: current.mcp.scopes.map(scope => h("code", { key: scope }, `${scope} `)) },
          { label: "활동 기록", value: current.mcp.recordActivity ? "켜짐 · 검색과 읽기를 기록합니다." : "꺼짐" },
        ] : []),
      ] }),
      current.device && h(DeviceCard, { ...common, key: current.device.deviceId, device: current.device, ingestEnabled }),
      selectedOAuth && (current.status === "만료"
        ? h("div", { role: "status", className: "note" },
          h("p", null, "이 OAuth 연결이 만료되어 스킬을 배정하거나 해제할 수 없습니다."),
          h("a", { href: "/connections/?assign=1" }, "활성 연결 목록 보기"), " · ",
          h("a", { href: "/#connect" }, "재연결 안내 보기"))
        : h(ConnectionAssignments, { key: current.id, refreshRevision: assignmentRefresh, connection: selectedOAuth, onUnauthorized, onExpired: refreshConnectionStatus,
          ...(beginRemoval && { beginRemoval }), ...(settleRemoval && { settleRemoval }),
          blockedRemoval: inPanel && blockedRemoval?.kind === "assignment" ? blockedRemoval : null })),
      current.mcp && current.status !== "해제됨" && h("div", { className: "cluster connection__actions" },
        model.confirming === current.id ? [
          h("button", { className: "button secondary", type: "button", "data-action": "keep" }, "연결 유지"),
          h("button", { className: "button danger", type: "button", "data-action": "confirm", disabled: model.revoking !== null || (blockedRemoval?.kind === "connection" && blockedRemoval.connectionId === current.id) }, "연결 해제 확인"),
          h("p", { className: "note" }, "이 연결을 사용하는 에이전트의 접근이 즉시 중단됩니다. 되돌릴 수 없으며 이미 기록된 활동은 대시보드에 남습니다."),
        ] : h("button", { className: "button danger", type: "button", "data-action": "revoke", disabled: model.revoking !== null || (blockedRemoval?.kind === "connection" && blockedRemoval.connectionId === current.id) }, "연결 해제…")))
      : h("p", null, "이 연결이 받은 목록에 없습니다. 필터를 닫거나 목록을 다시 확인하세요.")));
}
