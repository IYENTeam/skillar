import type { RemovalTarget, RemovalView } from "./removal-result";
import {createElement as h} from "react";
import { createPortal } from "react-dom";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Model } from "./mcp-connections";
import { connectionStatus } from "./mcp-connections";
import { ACTIVITY_DISABLED_MESSAGE, readProfiles, describeFailure, isActivityDisabled, isUnauthorized, writeConsent } from "./dashboard/api";
import { ConnectDevice, DeviceCard } from "./dashboard/devices";
import { describeDisconnect, useDisconnects } from "./dashboard/disconnects";
import type { DisconnectView } from "./dashboard/disconnects";
import type { DeviceState } from "./dashboard/devices";
import { consentSchema } from "../../shared/dist/activity-consent.js";
import { contentKinds } from "../../shared/dist/activity-schema.js";
import { describeConsent } from "./dashboard/consent";
import { FacetPanel, KeyValueGrid, PeekPanel, Pill, Skeleton, sortRows, usePeekSelection } from "./ui";
import type { TableColumn, TableSort } from "./ui";
import { KST_TIME_ZONE } from "./time.ts";
import { iconEl } from "./icon";
import { ConnectionAssignments } from "./connection-assignments";

type Row = {
  readonly id: string; readonly name: string; readonly kind: string;
  readonly status: string; readonly scope: string; readonly created: number;
  readonly lastUsedAt?: number | null; readonly uploadAllowed?: boolean;
  readonly device?: DeviceState; readonly disconnect?: ReturnType<typeof describeDisconnect>;
  readonly mcp?: Model["connections"][number];
  readonly attached?: DeviceState | undefined;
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

// A device whose disconnect has not completed is still found under 활성.
const facetStatus = (row: Row) => row.device && row.status !== "해제됨" ? "활성" : row.status;
const method = (row: Row) => row.mcp?.kind === "oauth" ? "브라우저 승인" : row.mcp ? "토큰" : "기기";
// An MCP connection records only while its own choice and the consent of the device made for it both allow it.
const allowsRecords = (consent: DeviceState["consent"]) =>
  consent.mode === "managed-content" && contentKinds.every(kind => consent.contentKinds.includes(kind));
const recording = (row: Row) => row.mcp !== undefined && row.mcp.recordActivity &&
  (row.attached === undefined || allowsRecords(row.attached.consent));
const activity = (row: Row, ingestEnabled: boolean) => (row.mcp ? recording(row) : ingestEnabled && row.uploadAllowed) ? "허용" : "꺼짐";
const expiryFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "2-digit", day: "2-digit", timeZone: KST_TIME_ZONE,
});

const deviceName = (device: DeviceState) => device.label?.trim() || `이름 없음 · ${device.deviceId.slice(0, 6)}`;

export function connectionRows(model: Model, devices: readonly DeviceState[], now: number, view: (device: DeviceState) => DisconnectView): readonly Row[] {
  return [
    ...devices.filter(device => device.mcpConnectionId === undefined).map(device => ({ device, disconnect: describeDisconnect(view(device)) })).map(({ device, disconnect }) => ({
      // 토큰 해시 대신 기기 이름(승인 시 저장된 label). 없으면 "이름 없음 · id 앞6"로 미제공을 명시.
      id: `device:${device.deviceId}`,
      name: deviceName(device),
      kind: "기기",
      status: disconnect === null || disconnect.connected ? "활성" : disconnect.phase === "completed" ? "해제됨" : disconnect.label,
      scope: "—", created: device.createdAt,
      lastUsedAt: device.lastUsedAt, uploadAllowed: device.consent.mode === "managed-content", device, disconnect,
    })),
    ...model.connections.map(mcp => ({
      id: mcp.connectionId, name: mcp.name, kind: mcp.kind === "oauth" ? "OAuth" : "개인 토큰",
      status: statusText[connectionStatus(mcp, now)], scope: "비공개 스킬 읽기", created: mcp.createdAt, mcp,
      attached: devices.find(device => device.mcpConnectionId === mcp.connectionId),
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

/** The same consent the server saves when a connection is approved with recording. */
const recordingConsent = (device: DeviceState) => consentSchema.parse({
  mode: "managed-content", version: device.version + 1, grantedAtMs: Date.now(),
  scope: { deviceId: device.deviceId, projectIds: [`device:${device.deviceId}`], rootIds: [] },
  serverProcessingAcknowledged: true, contentKinds,
});

function RecordingSwitch({ on, device, signal, onChanged, onUnauthorized }: {
  readonly on: boolean; readonly device: DeviceState; readonly signal: AbortSignal;
  readonly onChanged: () => void; readonly onUnauthorized: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const action = on ? "활동 기록 끄기" : "활동 기록 켜기";
  const change = async () => {
    setBusy(true);
    setMessage(on ? "활동 기록을 끄는 중…" : "활동 기록을 켜는 중…");
    try {
      await writeConsent(device.deviceId, device.version, on ? { mode: "local-only" } : recordingConsent(device), signal);
      setMessage("");
      onChanged();
    } catch (error) {
      if (isUnauthorized(error)) onUnauthorized();
      else setMessage(describeFailure(error, action));
    } finally {
      setBusy(false);
    }
  };
  return h("div", { className: "connection-recording" },
    h("button", { type: "button", className: "button secondary", disabled: busy, onClick: () => void change() }, action),
    h("p", { className: "note" }, on ? "끄면 이 연결의 새 활동은 기록되지 않아요. 이미 올라간 기록은 지워지지 않아요."
      : "켜면 이 연결의 새 검색과 스킬 읽기를 다시 기록해요."),
    message && h("p", { className: "note", role: "status" }, message));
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
    result.canDismiss && outcome !== "retry" && h("button", { type: "button", className: "button secondary",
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
  // Only the arriving address opens the filters: clearing them must not close the panel under the reader.
  const [filtersOpen] = useState(() => view.q !== "" || view.kind.length > 0 || view.status.join() !== "활성");
  const [selected, select] = usePeekSelection("connection");
  const [devices, setDevices] = useState<readonly DeviceState[]>([]);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState("");
  const [activityDisabled, setActivityDisabled] = useState(false);
  const [ingestEnabled, setIngestEnabled] = useState(false);
  const [revision, setRevision] = useState(0);
  const disconnects = useDisconnects({ devices, onUnauthorized });
  const [, refreshClock] = useState(0);
  const refreshConnectionStatus = () => refreshClock(value => value + 1);
  const signal = useRef(new AbortController());
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (selected !== null) {
      const buttons = document.querySelectorAll<HTMLElement>(`[data-assignment-connection="${CSS.escape(selected)}"], .connection-row[data-id="${CSS.escape(selected)}"]`);
      const visible = Array.from(buttons).filter(button => button.getClientRects().length > 0);
      setOpener(previous => previous && visible.includes(previous) ? previous : visible[0] ?? null);
    }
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
    void readProfiles(controller.signal, undefined, true).then(result => {
      setDevices(result.devices.map(device => ({ ...device, version: device.consentVersion,
        label: device.label ?? null, lastUsedAt: device.lastUsedAt ?? null })));
      setIngestEnabled(result.ingestEnabled);
      setFailure("");
      setActivityDisabled(false);
    }).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (isUnauthorized(error)) { onUnauthorized(); return; }
      const disabled = isActivityDisabled(error);
      setActivityDisabled(disabled);
      if (disabled) { setDevices([]); setIngestEnabled(false); }
      setFailure(disabled ? "" : describeFailure(error, "기기 조회"));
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
  const allRows = connectionRows(model, devices, Date.now() / 1000, disconnects.view);
  const lastDisconnected = devices.find(device => device.deviceId === disconnects.finished.at(-1));
  const rows = allRows.filter(row => row.status !== "해제됨");
  const filtered = rows.filter(row => (!view.kind.length || view.kind.includes(row.kind)) &&
    (!view.status.length || view.status.includes(facetStatus(row))) &&
    `${row.name} ${row.id}`.toLocaleLowerCase("ko").includes(view.q.toLocaleLowerCase("ko")));
  const busy = loading || model.phase === "checking" || model.phase === "loading";
  const countKnown = !busy && !failure && model.phase === "ready";
  const current = allRows.find(row => row.id === selected && (row.status !== "해제됨" || row.device ||
    removal?.record.target.connectionId === row.id));
  const assignmentEntry = new URL(location.href).searchParams.get("assign") === "1";
  const inPanel = removal && selected === removal.record.target.connectionId && current;
  const blockedRemoval = removal?.outcome === "unknown" ? removal.record.target : null;
  const assignable = rows.filter(row => row.mcp?.kind === "oauth" && row.status === "활성" && row.mcp.scopes.includes("skills:read"));
  const assignmentAction = (row: Row) => assignable.includes(row) && h("button", {
    className: "connection-assign-action", type: "button", "data-assignment-connection": row.id,
    onClick: (event: MouseEvent) => {
      if (event.currentTarget instanceof HTMLElement) setOpener(event.currentTarget);
      select(row.id);
    },
  }, "스킬 배정 관리");
  const revokeBlocked = (id: string) => model.revoking !== null ||
    (blockedRemoval?.kind === "connection" && blockedRemoval.connectionId === id);
  const rowActions = (row: Row) => h("div", { className: "connection-row-actions" }, assignmentAction(row), revokeAction(row));
  const revokeAction = (row: Row) => row.mcp && h("button", {
    className: "connection-revoke", type: "button", "data-id": row.id, "data-action": "revoke",
    "aria-label": `${row.name} 연결 해제`, disabled: revokeBlocked(row.id),
  }, "해제");
  const revokeTarget = rows.find(row => row.mcp && row.id === model.confirming);
  const columns: readonly TableColumn<Row>[] = [
    { id: "name", label: "이름", value: row => row.name, render: row =>
      h("button", { type: "button", className: "connection-row", "data-id": row.id, "data-name": "",
        onClick: (event: MouseEvent) => {
          if (event.currentTarget instanceof HTMLElement) setOpener(event.currentTarget);
          select(row.id);
        } }, h("span", { className: "connection-row-name", title: row.name }, row.name),
        row.disconnect && h(Pill, null, row.disconnect.label),
        row.disconnect?.lookup && h(Pill, null, row.disconnect.lookup.label)) },
    { id: "kind", label: "연결 방식", value: method },
    { id: "status", label: "상태", value: row => row.status, render: row =>
      row.status === "활성" || row.status === "해제됨"
        ? h("span", { className: `status-badge status-badge--${row.status === "활성" ? "active" : "revoked"}` },
            iconEl(row.status === "활성" ? "circle-check" : "circle-x"), h("span", { className: "status-badge__text" }, row.status))
        : h(Pill, null, row.status) },
    { id: "scope", label: "권한", value: row => row.mcp?.scopes.includes("skills:read") ? "스킬 읽기" : "—" },
    { id: "activity", label: "활동 기록", value: row => activity(row, ingestEnabled), render: row => h("span", {
      title: row.device ? describeConsent(row.device.consent)
        : recording(row) ? "검색과 스킬 읽기 활동을 기록합니다." : "검색과 스킬 읽기 활동을 기록하지 않습니다.",
    }, activity(row, ingestEnabled)) },
    { id: "expires", label: "만료일", value: row => row.mcp?.expiresAt ?? 0,
      render: row => row.mcp?.expiresAt == null ? "—" : expiryFormat.format(row.mcp.expiresAt * 1000) },
    { id: "lastUsed", label: "최근 사용", value: row => row.lastUsedAt ?? 0, render: row =>
      row.kind === "기기"
        ? h("span", { className: "last-used", title: row.lastUsedAt ? date(row.lastUsedAt) : "아직 사용 기록이 없습니다" },
            row.lastUsedAt ? relative(row.lastUsedAt) : "미측정")
        : "-" },
    { id: "created", label: "생성일", value: row => row.created, render: row => date(row.created) },
    { id: "assignment", label: "스킬 배정 관리", hideLabel: true, sortable: false, value: () => "", render: assignmentAction },
    { id: "actions", label: "해제", hideLabel: true, sortable: false, value: () => "", render: revokeAction },
  ];
  // The cards of narrow screens keep the order of the table.
  const sortColumn = columns.find(column => column.id === view.sort.column);
  const cards = sortColumn ? sortRows(filtered, sortColumn, view.sort.direction) : filtered;
  const common = {
    signal: signal.current.signal, onChanged: () => setRevision(value => value + 1),
    onUnauthorized,
  };
  const filterTarget = document.getElementById("connections-filter-tools");
  const deviceTarget = document.getElementById("connections-device-tools");
  const filters = h("details", { className: "connections-filters", open: filtersOpen || undefined },
      h("summary", null, iconEl("chevron-right", 16, "icon disclosure"), iconEl("funnel"), "검색 및 필터"),
      h("label", { className: "connections-search" }, h("span", { className: "sr-only" }, "연결 검색"),
        h("span", { className: "connections-search__box" }, iconEl("search"),
          h("input", { type: "search", placeholder: "연결 검색", value: view.q,
            onInput: event => change({ ...view, q: event.currentTarget.value }) }))),
        h("div", { className: "connections-sort" },
        h("label", null, "정렬", h("select", { value: view.sort.column,
          onChange: event => change({ ...view, sort: { column: (event.currentTarget as HTMLSelectElement).value, direction: view.sort.direction } }) },
          columns.filter(column => column.sortable !== false).map(column => h("option", { key: column.id, value: column.id }, column.label)))),
        h("button", { type: "button", className: "button secondary", onClick: () => change({ ...view,
          sort: { column: view.sort.column, direction: view.sort.direction === "ascending" ? "descending" : "ascending" } }) },
          view.sort.direction === "ascending" ? "오름차순" : "내림차순")),
      h(FacetPanel, { title: "연결 필터", scope: countKnown ? `받은 전체 목록 ${rows.length}개 기준` : "일부 목록을 확인하지 못했습니다.",
          groups: [
            { id: "kind", label: "종류", values: kinds.map(label => ({ id: label, label, count: rows.filter(row => row.kind === label).length })) },
            { id: "status", label: "상태", values: states.map(label => ({ id: label, label, count: rows.filter(row => facetStatus(row) === label).length })) },
          ], selected: { kind: view.kind, status: view.status },
          onChange: (group, values) => change({ ...view, [group]: [...values] }) }));
  return h("div", null,
    removal && !inPanel && h(RecentRemoval, { result: removal }),
    h("h2", { id: "connections-title", className: "connections-list-title" }, "연결 목록",
      countKnown && h("span", { className: "connections-count", title: `${filtered.length}개` }, filtered.length, h("span", { className: "sr-only" }, "개"))),
    assignmentEntry && model.phase === "ready" && h("section", { className: "connection-assignments", "aria-label": "스킬을 배정할 연결" },
      h("h2", null, "스킬을 배정할 연결"),
      assignable.length === 0 ? h("p", null, "활성 OAuth 연결이 없습니다. ",
        h("a", { href: "/#connect" }, "연결 안내 보기")) :
        assignable.map(row => h("button", { key: row.id, type: "button", className: "button secondary",
          "data-assignment-connection": row.id, onClick: () => select(row.id) }, row.name))),
    filterTarget && createPortal(filters, filterTarget),

    lastDisconnected && h("p", { role: "status", className: "note" }, `기기 ‘${deviceName(lastDisconnected)}’ 연결 해제가 완료됐습니다.`),
    activityDisabled && h("p", { role: "status", className: "note" }, ACTIVITY_DISABLED_MESSAGE, " 연결 목록에는 브라우저 승인과 토큰 연결만 표시됩니다."),
    failure && h("p", { role: "status", className: "note" }, failure,
      h("button", { type: "button", className: "button secondary", onClick: common.onChanged }, "기기 다시 불러오기")),
    busy && h(Skeleton, { label: "연결 목록을 불러오는 중", rows: 2 }),
    revokeTarget && h("section", { className: "connection-revoke-confirm", "data-id": revokeTarget.id, "aria-label": "연결 해제 확인" },
      h("p", null, `‘${revokeTarget.name}’ 연결을 해제할까요? 접근이 즉시 중단됩니다. 올라간 기록은 지워지지 않지만 개요 집계에서는 빠집니다.`),
      h("div", { className: "cluster" },
        h("button", { className: "button secondary", type: "button", "data-action": "keep", autoFocus: true }, "연결 유지"),
        h("button", { className: "button danger", type: "button", "data-action": "confirm", disabled: revokeBlocked(revokeTarget.id) }, "연결 해제 확인"))),
    !busy && h("ul", { className: "conns", "aria-labelledby": "connections-title" },
      cards.map(row => h("li", { className: "conn connection-card", key: row.id },
        h("span", { className: "conn__icon", "aria-hidden": true }, iconEl(!row.mcp || row.mcp.kind === "oauth" ? "monitor" : "key-round")),
        columns[0]?.render?.(row),
        columns.filter(column => column.id === "status").map(column => h("span", { key: column.id, className: "conn__status" }, column.render?.(row))),
        h("dl", null, columns.filter(column => ["kind", "scope", "activity", "expires"].includes(column.id)).map(column => h("div", { key: column.id },
          h("dt", null, column.label), h("dd", null, column.render ? column.render(row) : column.value(row))))),
        rowActions(row)))),
    countKnown && rows.length === 0 && h("p", { className: "ui-empty" },
      activityDisabled ? "브라우저 승인이나 토큰 연결이 없습니다. " : "아직 연결이 없습니다. ", h("a", { className: "button secondary", href: "#endpoint-title" }, "MCP 설정으로 연결하기")),
    !activityDisabled && deviceTarget && createPortal(h("details", { className: "connections-pairing" },
      h("summary", null, iconEl("chevron-right", 16, "icon disclosure"), iconEl("plus"), "새 기기 연결"),
      h(ConnectDevice, { ...common, origin: location.origin })), deviceTarget),
    selected !== null && (opener !== null || !loading) && h(PeekPanel, {
      children: null,
      id: "connection-peek", selectedId: selected, title: current?.name ?? "연결을 찾을 수 없습니다",
      returnFocus: opener,
      onClose: () => select(null),
    }, current ? h("div", { "data-id": current.id },
      inPanel && removal && h(RecentRemoval, { result: removal }),
      operationMessage && h("p", { role: "status", className: "note", "data-operation-status": "" }, operationMessage),
      selectedOAuth && current.status === "활성" && h(ConnectionAssignments, {
        key: current.id, refreshRevision: assignmentRefresh, connection: selectedOAuth, onUnauthorized, onExpired: refreshConnectionStatus,
        ...(beginRemoval && { beginRemoval }), ...(settleRemoval && { settleRemoval }),
        blockedRemoval: inPanel && blockedRemoval?.kind === "assignment" ? blockedRemoval : null,
      }),
      !(current.device && current.status === "해제됨") && h(KeyValueGrid, { entries: [
        { label: "식별자", value: h("code", null, current.id) },
        { label: "종류", value: current.kind }, { label: "상태", value: h(Pill, null, current.status) },
        { label: "범위", value: current.scope }, { label: "생성일", value: date(current.created) },
        { label: "사용량", value: "미측정" },
        ...(current.device ? [{ label: "최근 사용", value: current.lastUsedAt ? date(current.lastUsedAt) : "미측정" }] : []),
        ...(current.mcp ? [
          { label: "만료일", value: date(current.mcp.expiresAt) },
          { label: "권한", value: current.mcp.scopes.map(scope => h("code", { key: scope }, `${scope} `)) },
          { label: "활동 기록", value: recording(current) ? "켜짐 · 검색과 읽기를 기록합니다." : "꺼짐" },
        ] : []),
      ] }),
      // A connection approved without recording cannot be switched on here: its approval never allowed it.
      current.attached && current.status === "활성" && current.mcp?.recordActivity && h(RecordingSwitch, {
        key: `recording-${current.id}`, on: recording(current), device: current.attached, ...common }),
      current.device && h(DeviceCard, { ...common, key: current.device.deviceId, device: current.device, ingestEnabled, disconnects }),
      selectedOAuth && current.status === "만료" && h("div", { role: "status", className: "note" },
        h("p", null, "이 OAuth 연결이 만료되어 스킬을 배정하거나 해제할 수 없습니다."),
        h("a", { href: "/connections/?assign=1" }, "활성 연결 목록 보기"), " · ",
        h("a", { href: "/#connect" }, "재연결 안내 보기")))
      : h("p", null, "이 연결이 받은 목록에 없습니다. 필터를 닫거나 목록을 다시 확인하세요.")));
}
