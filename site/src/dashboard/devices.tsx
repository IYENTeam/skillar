import { useLayoutEffect, useRef, useState } from "react";
import type { DashboardDevice, DashboardProfiles } from "../../../shared/dist/activity-dashboard.js";
import type { Consent } from "../../../shared/dist/activity-consent.js";
import { createGrant, describeFailure, isUnauthorized, writeConsent } from "./api";
import type { DeviceGrant } from "./api";
import { CONSENT_POLL_COPY, describeConsent, reactivationDraft } from "./consent";
import type { ConsentDraft } from "./consent";
import { ConsentForm } from "./consent-form";
import { describeDisconnect, DisconnectStatus, useDisconnects } from "./disconnects";
import type { Disconnects } from "./disconnects";
import { connectSteps, downloadTextFile, grantFileName, grantFileText } from "./grant";
import { formatSeconds, shortId } from "./status";
import { UploadStopped } from "./upload-stopped";
import { readConsent, readDevices } from "./api";

export async function loadDevices(signal: AbortSignal): Promise<readonly DeviceState[]> {
  const devices = await readDevices(signal);
  const states = await Promise.all(devices.map(async (device): Promise<DeviceState> => {
    if (device.revokedAt !== null) return { ...device, version: 0, consent: { mode: "local-only" } };
    const state = await readConsent(device.deviceId, signal);
    return { ...device, version: state.version, consent: state.consent };
  }));
  return states.sort((a, b) => b.createdAt - a.createdAt);
}

export type DeviceState = {
  readonly deviceId: string; readonly createdAt: number; readonly revokedAt: number | null;
  readonly label: string | null; readonly lastUsedAt: number | null;
  readonly version: number; readonly consent: Consent;
  readonly disconnect?: DashboardDevice["disconnect"];
  readonly mcpConnectionId?: string | undefined;
  readonly upload?: DashboardDevice["upload"];
};
/** The profiles answer already holds every device with its latest consent. */
export function deviceStates(profiles: DashboardProfiles): readonly DeviceState[] {
  return profiles.devices.map(device => ({ ...device, label: device.label ?? null, lastUsedAt: device.lastUsedAt ?? null,
    version: device.revokedAt === null ? device.consentVersion : 0,
    consent: device.revokedAt === null ? device.consent : LOCAL_ONLY })).sort((a, b) => b.createdAt - a.createdAt);
}

type Common = {
  readonly signal: AbortSignal;
  readonly onChanged: () => void;
  readonly onUnauthorized: () => void;
};
const LOCAL_ONLY: Consent = { mode: "local-only" };

export function ConnectDevice({ origin, signal, onChanged, onUnauthorized }: Common & { readonly origin: string }) {
  const [grant, setGrant] = useState<DeviceGrant | null>(null);
  const [allowPrivateSkills, setAllowPrivateSkills] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const connect = async () => {
    setBusy(true);
    setMessage("기기 연결 승인을 만드는 중\u2026");
    try {
      const created = await createGrant(signal, allowPrivateSkills);
      setGrant(created);
      setAllowPrivateSkills(false);
      setMessage("");
      onChanged();
    } catch (error) {
      if (isUnauthorized(error)) {
        onUnauthorized();
        return;
      }
      setMessage(describeFailure(error, "기기 연결 승인 생성"));
    } finally {
      setBusy(false);
    }
  };
  if (grant === null) {
    return (
      <div className="connect">
        <p>기기를 연결하면 skillar CLI용 일회성 연결 승인이 만들어집니다. 해당 기기의 동의를 저장하기 전까지 활동은 로컬 전용으로 남습니다. 비공개 스킬 권한은 별도입니다.</p>
        <label className="choice">
          <input type="checkbox" checked={allowPrivateSkills} disabled={busy}
            onChange={event => setAllowPrivateSkills(event.currentTarget.checked)} />
          <span>
            <strong>이 기기가 내 비공개 스킬을 읽고 게시하는 것도 허용합니다.</strong>
            <span className="choice__detail">선택 사항입니다. 허용해도 비공개 스킬을 업로드하려면 CLI에서 명시적으로 실행해야 합니다.</span>
          </span>
        </label>
        <div className="cluster">
          <button className="button primary" type="button" onClick={connect} disabled={busy}>기기 연결</button>
          <span className="note" role="status" aria-live="polite" aria-label="기기 연결 상태">{message}</span>
        </div>
      </div>
    );
  }
  const fileName = grantFileName(grant.deviceId);
  return (
    <div className="connect">
      <h3>기기 <span className="device-id">{shortId(grant.deviceId)}</span> 연결 준비가 끝났습니다.</h3>
      <p>지금 연결 승인 파일을 내려받으세요. 이 파일은 한 번만 제공되고 한 번만 쓸 수 있으며 {formatSeconds(grant.expiresAt)}에 만료됩니다. 이 브라우저에는 사본이 남지 않습니다.</p>
      <div className="cluster">
        <button className="button primary" type="button" onClick={() => downloadTextFile(fileName, grantFileText(grant.grant))}>{fileName} 내려받기</button>
        <button className="button secondary" type="button" onClick={() => {
          if (confirm("닫으면 이 일회성 연결 승인 파일을 다시 내려받을 수 없습니다. 필요한 파일을 보관했나요?")) setGrant(null);
        }}>완료</button>
      </div>
      <ol className="steps-list">
        {connectSteps(fileName, origin).map(step => (
          <li key={step.text}>
            <p>{step.text}</p>
            {step.command !== undefined && <CodeBlock value={step.command} language="bash" label="기기 연결 명령" />}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function DeviceCard({ device, ingestEnabled, signal, onChanged, onUnauthorized, disconnects }: Common & {
  readonly device: DeviceState; readonly ingestEnabled: boolean;
  readonly disconnects: Disconnects;
}) {
  const [message, setMessage] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const keepButton = useRef<HTMLButtonElement | null>(null);
  const revokeButton = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (!confirming) return;
    keepButton.current?.focus();
    return () => revokeButton.current?.focus();
  }, [confirming]);
  const titleId = `device-${device.deviceId}`;
  const run = async (action: string, task: () => Promise<void>) => {
    setBusy(true);
    setMessage(`${action} 중\u2026`);
    try {
      await task();
      setMessage("");
      onChanged();
    } catch (error) {
      if (isUnauthorized(error)) {
        onUnauthorized();
        return;
      }
      setMessage(describeFailure(error, action));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };
  const [reactivation, setReactivation] = useState<{ version: number; draft: ConsentDraft } | null>(null);
  const settings = useRef<HTMLDetailsElement | null>(null);
  const settingsSummary = useRef<HTMLElement | null>(null);
  const canUpload = device.consent.mode === "managed-content";
  const enableUpload = async () => {
    setBusy(true);
    setMessage("이전 선택을 확인하는 중…");
    try {
      const current = await readConsent(device.deviceId, signal);
      if (current.version !== device.version) {
        setMessage("동의가 바뀌었습니다. 새 동의 상태를 확인한 뒤 다시 시도하세요.");
        onChanged();
        return;
      }
      setReactivation({
        version: current.version,
        draft: reactivationDraft(current.previousContentKinds, current.previousRetention),
      });
      if (settings.current !== null) settings.current.open = true;
      settingsSummary.current?.focus();
      setMessage("");
    } catch (error) {
      if (isUnauthorized(error)) onUnauthorized();
      else setMessage(describeFailure(error, "이전 선택 확인"));
    } finally {
      setBusy(false);
    }
  };
  const disableUpload = () => run("업로드 끄기", async () => {
    await writeConsent(device.deviceId, device.version, LOCAL_ONLY, signal);
  });
  const initialDraft = reactivation?.version === device.version ? reactivation.draft : undefined;
  const revoke = async () => {
    setConfirming(false);
    setMessage(await disconnects.submit(device.deviceId) ?? "");
  };
  const view = disconnects.view(device);
  const connected = describeDisconnect(view)?.connected ?? true;
  const title = <h3 id={titleId}>{device.label ? `${device.label} ` : ""}기기 <span className="device-id">{shortId(device.deviceId)}</span></h3>;
  if (!connected) return <article className="device" aria-labelledby={titleId}>{title}<DisconnectStatus view={view} /></article>;
  return (
    <article className="device" aria-labelledby={titleId}>
      {title}
      {device.upload?.stopped && <UploadStopped lastUploadAtMs={device.upload.lastUploadAtMs} />}
      <dl className="account-status device__facts">
        <div><dt>연결 시각</dt><dd>{formatSeconds(device.createdAt)}</dd></div>
        <div><dt>상태</dt><dd>활성</dd></div>
        <div><dt>동의</dt><dd>{`${describeConsent(device.consent)} 버전 ${device.version}.`}</dd></div>
      </dl>
      {!ingestEnabled && (
        <p className="note">지금은 서버에서 업로드가 꺼져 있습니다. 동의는 저장되지만 다시 켜지기 전까지는 아무것도 업로드되지 않습니다.</p>
      )}
      <div className="device__upload">
        <button className="button secondary" type="button" disabled={busy}
          onClick={canUpload ? disableUpload : enableUpload}>
          {canUpload ? "업로드 끄기" : "업로드 켜기"}
        </button>
        <p className="note">{canUpload
          ? "업로드를 끄면 이 기기의 새 활동은 더 이상 올라가지 않아요. 이미 올라간 기록은 지워지지 않아요"
          : "업로드는 세부 설정에서 동의를 저장한 뒤 시작돼요."}</p>
      </div>
      <details ref={settings} className="device__consent" open={new URLSearchParams(location.search).get("reapprove") === device.deviceId ? true : undefined}>
        <summary ref={settingsSummary}>세부 설정</summary>
        {new URLSearchParams(location.search).get("reapprove") === device.deviceId && <p className="note">
          업데이트 뒤 다시 승인이 필요해요. 승인하면 새 활동부터 올라가요. 과거 스냅샷을 포함하지 않고 동의를 저장한 뒤 기기에서 <code>skillar sync run --resume</code>을 실행하세요.
        </p>}
        <ConsentForm key={`${device.version}:${initialDraft !== undefined}`} initialDraft={initialDraft} deviceId={device.deviceId} version={device.version} consent={device.consent}
          signal={signal} onUnauthorized={onUnauthorized}
          onSaved={saved => {
            setReactivation(null);
            setMessage(saved.consent.mode === "managed-content" && ingestEnabled
              ? `동의를 저장했습니다. ${CONSENT_POLL_COPY}`
              : `동의를 저장했습니다 (버전 ${saved.version}). 업로드는 꺼져 있습니다.`);
            onChanged();
          }} />
      </details>
      <div className="cluster device__actions">
        {confirming ? (
          <>
            <button className="button primary" type="button" disabled={busy} onClick={revoke}>연결 해제 확인</button>
            <button ref={keepButton} className="button secondary" type="button" disabled={busy} onClick={() => setConfirming(false)}>기기 유지</button>
            <span className="note">연결을 해제하면 업로드가 멈추고 기기의 토큰이 만료됩니다. 올라간 기록은 지워지지 않지만 개요 집계에서는 빠집니다. 되돌릴 수 없습니다.</span>
          </>
        ) : (
          <button ref={revokeButton} className="button secondary" type="button" disabled={busy} onClick={() => setConfirming(true)}>기기 연결 해제{"\u2026"}</button>
        )}
        <span className="note" role="status" aria-live="polite" aria-label="기기 작업 상태">{message}</span>
        <DisconnectStatus view={view} />
      </div>
    </article>
  );
}

export function DevicesSection({ devices, ingestEnabled, origin, settled, message, ...common }: Common & {
  readonly devices: readonly DeviceState[]; readonly ingestEnabled: boolean; readonly origin: string;
  readonly settled: boolean; readonly message: string;
}) {
  const disconnects = useDisconnects({ devices, signal: common.signal, onUnauthorized: common.onUnauthorized, onCompleted: common.onChanged });
  return (
    <section className="panel" aria-labelledby="devices-title">
      <h2 id="devices-title">기기와 동의</h2>
      <p className="account-lead">기기 연결은 CLI가 띄운 요청을 이 페이지에서 승인하는 방식이 기본입니다(<code>skillar sync connect</code> 또는 <code>skillar skills push</code> 실행 시 안내). 업로드는 기기 행의 토글 또는 세부 설정에서 해당 기기의 동의를 저장한 뒤에만 시작됩니다. 업로드 끄기와 기기 연결 해제는 별개의 작업입니다.</p>
      {message !== "" && <p className="note" role="status">{message}</p>}
      {(() => {
        // 해제된 기기는 화면에 보이지 않는다(서버 응답·감사 기록은 그대로). 연결 화면(PR#125) 및
        // 권한 요약 필터(PR#127)와 같은 기준 — 오너 ts 1795047419.028379.
        // 이 화면에서 해제를 마친 기기만 완료 안내를 보여 주려고 그 자리에 남긴다.
        // MCP 연결에 딸린 기기는 연결 화면에서 연결 하나로 보인다.
        const shown = devices.filter(device => device.mcpConnectionId === undefined &&
          (disconnects.view(device).phase !== "completed" || disconnects.finished.includes(device.deviceId)));
        return shown.length === 0 ? (
          settled && <p className="note">이 계정에 연결된 기기가 아직 없습니다.</p>
        ) : (
          <div className="device-list">
            {shown.map(device => <DeviceCard key={device.deviceId} device={device} ingestEnabled={ingestEnabled} disconnects={disconnects} {...common} />)}
          </div>
        );
      })()}
      <details className="connect-advanced">
        <summary>고급: 일회성 파일로 연결(구 방식)</summary>
        <ConnectDevice origin={origin} {...common} />
      </details>
    </section>
  );
}
import { CodeBlock } from "../../../local/dashboard/foundation/viewers";
