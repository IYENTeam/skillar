import {createElement as h} from "react";
import { createPortal } from "react-dom";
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
      scope: "—", created: device.createdAt,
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

export function ConnectionsWorkspace({ model, operationMessage, onUnauthorized }: {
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
  const rows = connectionRows(model, devices, Date.now() / 1000).filter(row => row.status !== "해제됨");
  const filtered = rows.filter(row => (!view.kind.length || view.kind.includes(row.kind)) &&
    (!view.status.length || view.status.includes(row.status)) &&
    `${row.name} ${row.id}`.toLocaleLowerCase("ko").includes(view.q.toLocaleLowerCase("ko")));
  const busy = loading || model.phase === "checking" || model.phase === "loading";
  const countKnown = !busy && !failure && model.phase === "ready";
  const current = rows.find(row => row.id === selected);
  const assignmentEntry = new URL(location.href).searchParams.get("assign") === "1";
  const assignable = rows.filter(row => row.mcp?.kind === "oauth" && row.status === "활성" && row.mcp.scopes.includes("skills:read"));
  const assignmentAction = (row: Row) => assignable.includes(row) && h("button", {
    className: "connection-assign-action", type: "button", "data-assignment-connection": row.id,
    onClick: (event: MouseEvent) => {
      if (event.currentTarget instanceof HTMLElement) setOpener(event.currentTarget);
      select(row.id);
    },
  }, "스킬 배정 관리");
  const rowActions = (row: Row) => h("div", { className: "connection-row-actions" }, assignmentAction(row), revokeAction(row));
  const revokeAction = (row: Row) => row.mcp && h("button", {
    className: "connection-revoke", type: "button", "data-id": row.id, "data-action": "revoke",
    "aria-label": `${row.name} 연결 해제`, disabled: model.revoking !== null,
  }, "해제");
  const revokeTarget = rows.find(row => row.mcp && row.id === model.confirming);
  const columns: readonly TableColumn<Row>[] = [
    { id: "name", label: "이름", value: row => row.name, render: row =>
      h("button", { type: "button", className: "connection-row", "data-id": row.id, "data-name": "",
        onClick: (event: MouseEvent) => {
          if (event.currentTarget instanceof HTMLElement) setOpener(event.currentTarget);
          select(row.id);
        } }, iconEl("key-round"), row.name) },
    { id: "kind", label: "종류", value: row => row.kind, render: row =>
      h("span", { className: "kind-badge" },
        iconEl(row.kind === "개인 토큰" ? "key-round" : row.kind === "OAuth" ? "shield-check" : "monitor"),
        h("span", { className: "kind-badge__text" }, row.kind)) },
    { id: "status", label: "상태", value: row => row.status, render: row =>
      row.status === "활성" || row.status === "해제됨"
        ? h("span", { className: `status-badge status-badge--${row.status === "활성" ? "active" : "revoked"}` },
            iconEl(row.status === "활성" ? "circle-check" : "circle-x"), h("span", { className: "status-badge__text" }, row.status))
        : h(Pill, null, row.status) },
    { id: "scope", label: "권한", value: row => row.scope, render: row =>
      // 로컬 전용은 문장 대신 아이콘 하나(툴팁에 설명). 다른 동의는 기존 문장 유지.
      row.localOnly
        ? h("span", { className: "scope-local", title: "로컬 전용. 아무것도 업로드하지 않습니다." },
            iconEl("cloud-off"), h("span", { className: "sr-only" }, "로컬 전용. 아무것도 업로드하지 않습니다."))
        : row.scope },
    // 좁은 상대 시각 열("방금/12일 전"). 아직 기록이 없으면 미측정을 명시한다.
    { id: "activity", label: "활동 기록", value: row => row.mcp
      ? (row.mcp.recordActivity ? "허용" : "꺼짐")
      : row.device ? describeConsent(row.device.consent) : "—",
      render: row => {
        if (row.mcp) return row.mcp.recordActivity ? "허용" : "꺼짐";
        if (!row.device) return "—";
        const summary = describeConsent(row.device.consent);
        const retention = /\d+일 보존\.?/.exec(summary);
        if (!retention) return summary;
        return h("span", null, summary.slice(0, retention.index),
          h("span", { className: "connection-retention" }, retention[0]),
          summary.slice(retention.index + retention[0].length));
      } },
    { id: "expires", label: "만료일", value: row => row.mcp?.expiresAt ?? 0,
      render: row => row.mcp ? date(row.mcp.expiresAt) : "—" },
    { id: "lastUsed", label: "최근 사용", value: row => row.lastUsedAt ?? 0, render: row =>
      row.kind === "기기"
        ? h("span", { className: "last-used", title: row.lastUsedAt ? date(row.lastUsedAt) : "아직 사용 기록이 없습니다" },
            row.lastUsedAt ? relative(row.lastUsedAt) : "미측정")
        : "-" },
    { id: "created", label: "생성일", value: row => row.created, render: row => date(row.created) },
    { id: "actions", label: "관리", hideLabel: true, sortable: false, value: () => "", render: rowActions },
  ];
  const filterTarget = document.getElementById("connections-filter-tools");
  const deviceTarget = document.getElementById("connections-device-tools");
  const extraColumns = ["kind", "status", "lastUsed", "created"];
  const filters = h("details", { className: "connections-filters", open: view.q !== "" || view.kind.length > 0 || view.status.join() !== "활성" || undefined },
      h("summary", null, iconEl("chevron-right", 16, "icon disclosure"), iconEl("funnel"), "검색 및 필터"),
      h("label", { className: "connections-search" }, h("span", { className: "sr-only" }, "연결 검색"),
        h("span", { className: "connections-search__box" }, iconEl("search"),
          h("input", { type: "search", placeholder: "연결 검색", value: view.q,
            onInput: event => change({ ...view, q: event.currentTarget.value }) }))),
        h(FacetPanel, { title: "연결 필터", scope: countKnown ? `받은 전체 목록 ${rows.length}개 기준` : "일부 목록을 확인하지 못했습니다.",
          groups: [
            { id: "kind", label: "종류", values: kinds.map(label => ({ id: label, label, count: rows.filter(row => row.kind === label).length })) },
            { id: "status", label: "상태", values: states.map(label => ({ id: label, label, count: rows.filter(row => row.status === label).length })) },
          ], selected: { kind: view.kind, status: view.status },
          onChange: (group, values) => change({ ...view, [group]: [...values] }) }));
  const common = {
    signal: signal.current.signal, onChanged: () => setRevision(value => value + 1),
    onUnauthorized,
  };
  return h("div", null,
    assignmentEntry && model.phase === "ready" && h("section", { className: "connection-assignments", "aria-label": "스킬을 배정할 연결" },
      h("h2", null, "스킬을 배정할 연결"),
      assignable.length === 0 ? h("p", null, "활성 OAuth 연결이 없습니다. ",
        h("a", { href: "/#connect" }, "연결 안내 보기")) :
        assignable.map(row => h("button", { key: row.id, type: "button", className: "button secondary",
          "data-assignment-connection": row.id, onClick: () => select(row.id) }, row.name))),
    filterTarget && createPortal(filters, filterTarget),

    failure && h("p", { role: "status", className: "note" }, failure,
      h("button", { type: "button", className: "button secondary", onClick: common.onChanged }, "기기 다시 불러오기")),
    busy && h(Skeleton, { label: "연결 목록을 불러오는 중", rows: 2 }),
    revokeTarget && h("section", { className: "connection-revoke-confirm", "data-id": revokeTarget.id, "aria-label": "연결 해제 확인" },
      h("p", null, `‘${revokeTarget.name}’ 연결을 해제할까요? 접근이 즉시 중단되며 이미 기록된 활동은 남습니다.`),
      h("div", { className: "cluster" },
        h("button", { className: "button secondary", type: "button", "data-action": "keep", autoFocus: true }, "연결 유지"),
        h("button", { className: "button danger", type: "button", "data-action": "confirm", disabled: model.revoking !== null }, "연결 해제 확인"))),
    !busy && h("div", { className: "connections-grid" },
      h("div", { className: "connections-desktop-list" }, h(DataTable<Row>, {
        caption: "읽기 전용 연결", hideCaption: true,
        rows: filtered, columns, controls: false, hidden: extraColumns, rowId: row => row.id, sort: view.sort, onSort: sort => change({ ...view, sort }) })),
      h("div", { className: "connections-mobile-list" },
        filtered.map(row => h("article", { className: "connection-card", key: row.id },
          h("h3", null, columns[0]?.render?.(row)),
          h("dl", null, columns.filter(column => ["scope", "activity", "expires"].includes(column.id)).map(column => h("div", { key: column.id },
            h("dt", null, column.label), h("dd", null, column.render ? column.render(row) : column.value(row))))), rowActions(row))))),
    countKnown && rows.length === 0 && h("p", { className: "ui-empty" },
      "아직 연결이 없습니다. ", h("a", { className: "button secondary", href: "#endpoint-title" }, "MCP 설정으로 연결하기")),
    deviceTarget && createPortal(h("details", { className: "connections-pairing" },
      h("summary", null, iconEl("chevron-right", 16, "icon disclosure"), iconEl("plus"), "새 기기 연결"),
      h(ConnectDevice, { ...common, origin: location.origin })), deviceTarget),
    selected !== null && (opener !== null || !loading) && h(PeekPanel, {
      children: null,
      id: "connection-peek", selectedId: selected, title: current?.name ?? "연결을 찾을 수 없습니다",
      returnFocus: opener,
      onClose: () => select(null),
    }, current ? h("div", { "data-id": current.id },
      operationMessage && h("p", { role: "status", className: "note", "data-operation-status": "" }, operationMessage),
      selectedOAuth && current.status === "활성" && h(ConnectionAssignments, {
        key: current.id, connection: selectedOAuth, onUnauthorized, onExpired: refreshConnectionStatus,
      }),
      h(KeyValueGrid, { entries: [
        { label: "식별자", value: h("code", null, current.id) },
        { label: "종류", value: current.kind }, { label: "상태", value: h(Pill, null, current.status) },
        { label: "범위", value: current.scope }, { label: "생성일", value: date(current.created) },
        { label: "사용량", value: "미측정" },
        ...(current.device ? [{ label: "최근 사용", value: current.lastUsedAt ? date(current.lastUsedAt) : "미측정" }] : []),
        ...(current.mcp ? [
          { label: "만료일", value: date(current.mcp.expiresAt) },
          { label: "권한", value: current.mcp.scopes.map(scope => h("code", { key: scope }, `${scope} `)) },
          { label: "활동 기록", value: current.mcp.recordActivity ? "켜짐 · 검색과 읽기를 기록합니다." : "꺼짐" },
        ] : []),
      ] }),
      current.device && h(DeviceCard, { ...common, key: current.device.deviceId, device: current.device, ingestEnabled }),
      selectedOAuth && current.status === "만료" && h("div", { role: "status", className: "note" },
        h("p", null, "이 OAuth 연결이 만료되어 스킬을 배정하거나 해제할 수 없습니다."),
        h("a", { href: "/connections/?assign=1" }, "활성 연결 목록 보기"), " · ",
        h("a", { href: "/#connect" }, "재연결 안내 보기")))
      : h("p", null, "이 연결이 받은 목록에 없습니다. 필터를 닫거나 목록을 다시 확인하세요.")));
}
