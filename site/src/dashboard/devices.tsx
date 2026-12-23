import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Consent } from "../../../shared/dist/activity-consent.js";
import { createGrant, describeFailure, isUnauthorized, revokeDevice, writeConsent } from "./api";
import type { DeviceGrant } from "./api";
import { CONSENT_POLL_COPY, describeConsent, reactivationDraft } from "./consent";
import type { ConsentDraft } from "./consent";
import { ConsentForm } from "./consent-form";
import { connectSteps, downloadTextFile, grantFileName, grantFileText } from "./grant";
import { formatSeconds, shortId } from "./status";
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
};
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

const DISCONNECT_POLL_MS = 5_000;
export const DISCONNECT_PENDING_LABEL = "연결 해제 처리 중";

export function useDisconnectStatus({ signal, onUnauthorized, onRevoked }: {
  readonly signal?: AbortSignal;
  readonly onUnauthorized: () => void;
  readonly onRevoked: (deviceId: string) => void;
}) {
  const [pending, setPending] = useState<readonly string[]>([]);
  const accept = useCallback((id: string) => setPending(ids => ids.includes(id) ? ids : [...ids, id]), []);
  useEffect(() => {
    if (pending.length === 0 || signal?.aborted) return;
    const poll = new AbortController();
    const stop = () => poll.abort();
    signal?.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      if (poll.signal.aborted) return;
      try {
        const devices = await readDevices(poll.signal);
        if (poll.signal.aborted) return;
        const completed = pending.filter(id => devices.some(row => row.deviceId === id && row.revokedAt !== null));
        if (completed.length > 0) {
          setPending(ids => ids.filter(id => !completed.includes(id)));
          completed.forEach(onRevoked);
          return;
        }
      } catch (error) {
        if (poll.signal.aborted) return;
        if (isUnauthorized(error)) {
          onUnauthorized();
          return;
        }
      }
      timer = setTimeout(check, DISCONNECT_POLL_MS);
    };
    timer = setTimeout(check, DISCONNECT_POLL_MS);
    return () => {
      stop();
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    };
  }, [pending, signal, onRevoked, onUnauthorized]);
  return { pending, accept };
}

export function DeviceCard({ device, ingestEnabled, signal, onChanged, onUnauthorized, onRevoked, disconnectPending, onDisconnectAccepted }: Common & {
  readonly device: DeviceState; readonly ingestEnabled: boolean;
  readonly disconnectPending: boolean;
  readonly onDisconnectAccepted: (deviceId: string) => void;
  readonly onRevoked: (deviceId: string) => void;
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
  const revoked = device.revokedAt !== null;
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
    setBusy(true);
    setMessage("기기 연결 해제 요청 중…");
    try {
      const outcome = await revokeDevice(device.deviceId, signal);
      setMessage("");
      if (outcome === "pending") onDisconnectAccepted(device.deviceId);
      else onRevoked(device.deviceId);
    } catch (error) {
      if (isUnauthorized(error)) onUnauthorized();
      else setMessage(describeFailure(error, "기기 연결 해제"));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };
  if (disconnectPending) return (
    <article className="device" aria-labelledby={titleId}>
      <h3 id={titleId}>기기 <span className="device-id">{shortId(device.deviceId)}</span></h3>
      <p className="note" role="status">{DISCONNECT_PENDING_LABEL}입니다. 요청이 접수됐으며, 완료되면 이 화면에 자동으로 표시됩니다.</p>
    </article>
  );
  return (
    <article className="device" aria-labelledby={titleId}>
      <h3 id={titleId}>기기 <span className="device-id">{shortId(device.deviceId)}</span></h3>
      <dl className="account-status device__facts">
        <div><dt>연결 시각</dt><dd>{formatSeconds(device.createdAt)}</dd></div>
        <div><dt>상태</dt><dd>{revoked ? `${formatSeconds(device.revokedAt)} 연결 해제됨` : "활성"}</dd></div>
        <div><dt>동의</dt><dd>{describeConsent(device.consent)}{revoked ? "" : ` 버전 ${device.version}.`}</dd></div>
      </dl>
      {!revoked && !ingestEnabled && (
        <p className="note">지금은 서버에서 업로드가 꺼져 있습니다. 동의는 저장되지만 다시 켜지기 전까지는 아무것도 업로드되지 않습니다.</p>
      )}
      {!revoked && (
        <div className="device__upload">
          <button className="button secondary" type="button" disabled={busy}
            onClick={canUpload ? disableUpload : enableUpload}>
            {canUpload ? "업로드 끄기" : "업로드 켜기"}
          </button>
          <p className="note">{canUpload
            ? "업로드를 끄면 이 기기의 새 활동은 더 이상 올라가지 않아요. 이미 올라간 기록은 지워지지 않아요"
            : "업로드는 세부 설정에서 동의를 저장한 뒤 시작돼요."}</p>
        </div>
      )}
      {!revoked && (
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
      )}
      {!revoked && (
        <div className="cluster device__actions">
          {confirming ? (
            <>
              <button className="button primary" type="button" disabled={busy} onClick={revoke}>연결 해제 확인</button>
              <button ref={keepButton} className="button secondary" type="button" disabled={busy} onClick={() => setConfirming(false)}>기기 유지</button>
              <span className="note">연결을 해제하면 업로드가 멈추고 기기의 토큰이 만료됩니다. 이미 받은 과거 기록도 아직 집계되지 않았다면 처리하지 않습니다. 되돌릴 수 없습니다.</span>
            </>
          ) : (
            <button ref={revokeButton} className="button secondary" type="button" disabled={busy} onClick={() => setConfirming(true)}>기기 연결 해제{"\u2026"}</button>
          )}
          <span className="note" role="status" aria-live="polite" aria-label="기기 작업 상태">{message}</span>
        </div>
      )}
    </article>
  );
}

export function DevicesSection({ devices, ingestEnabled, origin, settled, message, ...common }: Common & {
  readonly devices: readonly DeviceState[]; readonly ingestEnabled: boolean; readonly origin: string;
  readonly settled: boolean; readonly message: string;
}) {
  const [lastRevoked, setLastRevoked] = useState<string | null>(null);
  const [revokedIds, setRevokedIds] = useState<readonly string[]>([]);
  const { onChanged } = common;
  const onRevoked = useCallback((deviceId: string) => {
    setLastRevoked(deviceId);
    setRevokedIds(ids => [...ids, deviceId]);
    onChanged();
  }, [onChanged]);
  const { pending, accept } = useDisconnectStatus({ signal: common.signal, onUnauthorized: common.onUnauthorized, onRevoked });
  return (
    <section className="panel" aria-labelledby="devices-title">
      <h2 id="devices-title">기기와 동의</h2>
      <p className="account-lead">기기 연결은 CLI가 띄운 요청을 이 페이지에서 승인하는 방식이 기본입니다(<code>skillar sync connect</code> 또는 <code>skillar skills push</code> 실행 시 안내). 업로드는 기기 행의 토글 또는 세부 설정에서 해당 기기의 동의를 저장한 뒤에만 시작됩니다. 업로드 끄기와 기기 연결 해제는 별개의 작업입니다.</p>
      <details className="connect-advanced">
        <summary>고급: 일회성 파일로 연결(구 방식)</summary>
        <ConnectDevice origin={origin} {...common} />
      </details>
      <p className="note" role="status" hidden={lastRevoked === null}>
        {lastRevoked !== null && <>기기 <span className="device-id">{shortId(lastRevoked)}</span> 연결 해제가 완료됐습니다.</>}
      </p>
      {message !== "" && <p className="note" role="status">{message}</p>}
      {(() => {
        // 해제된 기기는 화면에 보이지 않는다(서버 응답·감사 기록은 그대로). 연결 화면(PR#125) 및
        // 권한 요약 필터(PR#127)와 같은 기준 — 오너 ts 1795047419.028379.
        const active = devices.filter(device => device.revokedAt === null && !revokedIds.includes(device.deviceId));
        return active.length === 0 ? (
          settled && <p className="note">이 계정에 연결된 기기가 아직 없습니다.</p>
        ) : (
          <div className="device-list">
            {active.map(device => <DeviceCard key={device.deviceId} device={device} ingestEnabled={ingestEnabled}
              disconnectPending={pending.includes(device.deviceId)} onDisconnectAccepted={accept} onRevoked={onRevoked} {...common} />)}
          </div>
        );
      })()}
    </section>
  );
}
import { CodeBlock } from "../../../local/dashboard/foundation/viewers";
