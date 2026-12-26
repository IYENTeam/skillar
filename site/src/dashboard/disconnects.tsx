import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceDisconnect } from "../../../shared/dist/activity-dashboard.js";
import { describeFailure, isUnauthorized, readProfiles, revokeDevice } from "./api";

type SavedDevice = {
  readonly deviceId: string; readonly revokedAt: number | null;
  readonly disconnect?: Exclude<DeviceDisconnect, "not_accepted"> | undefined;
};
/** The server's answer, or the two moments before it: the request is on its way, or its answer was lost. */
type Phase = DeviceDisconnect | "submitting" | "unconfirmed";
/** `lookupFailed` says that the last status read failed. It is not a phase and never changes one. */
export type DisconnectView = { readonly phase: Phase | null; readonly lookupFailed: boolean };
export type Disconnects = {
  readonly view: (device: SavedDevice) => DisconnectView;
  /** Resolves to a message when the server refused the request itself. */
  readonly submit: (deviceId: string) => Promise<string | null>;
  /** Devices whose disconnect completed while this screen was open, oldest first. */
  readonly finished: readonly string[];
};

const POLL_MS = 5_000;
const order: readonly (Phase | null)[] = [null, "not_accepted", "submitting", "unconfirmed", "processing", "completed"];
const saved = (device: SavedDevice): Phase | null => device.disconnect ?? (device.revokedAt === null ? null : "completed");
const watched = (phase: Phase | null) => phase === "processing" || phase === "unconfirmed";

const copy: Record<Phase, { readonly label: string; readonly detail: string }> = {
  submitting: { label: "연결 해제 요청 중", detail: "연결 해제 요청을 보내고 있습니다." },
  unconfirmed: { label: "해제 접수 확인 중", detail: "요청이 접수됐는지 확인하고 있습니다. 다시 제출하지 말고 기다려 주세요." },
  not_accepted: { label: "해제 접수 안 됨", detail: "연결 해제 요청이 접수되지 않아 기기가 아직 연결되어 있습니다. 다시 제출해 주세요." },
  processing: { label: "연결 해제 처리 중", detail: "요청이 접수됐습니다. 다시 제출하거나 새로고침하지 않아도 완료되면 이 화면에 표시됩니다." },
  completed: { label: "연결 해제 완료", detail: "이 기기의 연결 해제가 완료됐습니다." },
};
const lookupCopy = { label: "상태 확인 재시도 중", detail: "지금은 처리 상태를 조회하지 못했습니다. 자동으로 다시 확인합니다." };

/** Every screen words a disconnect through this, so lists, details and cards cannot disagree. */
export function describeDisconnect({ phase, lookupFailed }: DisconnectView) {
  if (phase === null) return null;
  return { phase, ...copy[phase], lookup: lookupFailed && watched(phase) ? lookupCopy : null,
    /** The device is still connected, so its settings and the disconnect button stay available. */
    connected: phase === "not_accepted" };
}

export function DisconnectStatus({ view }: { readonly view: DisconnectView }) {
  const status = describeDisconnect(view);
  return status && <div className="note" role="status">
    <p><strong>{status.label}</strong></p>
    <p>{status.detail}</p>
    {status.lookup && <p>{status.lookup.label}: {status.lookup.detail}</p>}
  </div>;
}

/** The single place that decides the disconnect state of each device of a screen. */
export function useDisconnects({ devices, signal, onUnauthorized, onCompleted }: {
  readonly devices: readonly SavedDevice[];
  readonly signal?: AbortSignal;
  readonly onUnauthorized: () => void;
  readonly onCompleted?: () => void;
}): Disconnects {
  const [phases, setPhases] = useState<ReadonlyMap<string, Phase | null>>(new Map());
  const [lookupFailed, setLookupFailed] = useState(false);
  const [finished, setFinished] = useState<readonly string[]>([]);
  const callbacks = useRef({ onUnauthorized, onCompleted });
  callbacks.current = { onUnauthorized, onCompleted };
  const phaseOf = (device: SavedDevice) => {
    const here = phases.get(device.deviceId) ?? null, there = saved(device);
    return order.indexOf(there) > order.indexOf(here) ? there : here;
  };
  const settle = useCallback((next: ReadonlyMap<string, Phase | null>) => {
    if (next.size === 0) return;
    setPhases(current => new Map([...current, ...next]));
    const done = [...next].filter(([, phase]) => phase === "completed").map(([id]) => id);
    if (done.length === 0) return;
    setFinished(current => [...current.filter(id => !done.includes(id)), ...done]);
    callbacks.current.onCompleted?.();
  }, []);
  const submit = useCallback(async (deviceId: string) => {
    settle(new Map([[deviceId, "submitting"]]));
    try {
      settle(new Map([[deviceId, await revokeDevice(deviceId, signal)]]));
    } catch (error) {
      settle(new Map([[deviceId, null]]));
      if (isUnauthorized(error)) callbacks.current.onUnauthorized();
      else return describeFailure(error, "기기 연결 해제");
    }
    return null;
  }, [settle, signal]);
  // A device the server already reports as processing is followed too, so a reload changes nothing.
  const watching = JSON.stringify(devices.map(device => [device.deviceId, phaseOf(device)] as const)
    .filter(([, phase]) => watched(phase)));
  useEffect(() => {
    const open = JSON.parse(watching) as [string, Phase][];
    setLookupFailed(false);
    if (open.length === 0) return;
    const poll = new AbortController();
    const request = signal === undefined ? poll.signal : AbortSignal.any([signal, poll.signal]);
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      if (request.aborted) return;
      try {
        const rows = (await readProfiles(request)).devices;
        if (request.aborted) return;
        setLookupFailed(false);
        const next = new Map<string, Phase>();
        for (const [id, phase] of open) {
          const row = rows.find(device => device.deviceId === id);
          // An accepted request stays accepted; only an unconfirmed one can turn out never to have arrived.
          const now = (row && saved(row)) ?? (phase === "unconfirmed" ? "not_accepted" : phase);
          if (now !== phase) next.set(id, now);
        }
        settle(next);
      } catch (error) {
        if (request.aborted) return;
        if (isUnauthorized(error)) { callbacks.current.onUnauthorized(); return; }
        setLookupFailed(true);
      }
      timer = setTimeout(check, POLL_MS);
    };
    timer = setTimeout(check, POLL_MS);
    return () => { poll.abort(); clearTimeout(timer); };
  }, [watching, signal, settle]);
  return { view: device => ({ phase: phaseOf(device), lookupFailed }), submit, finished };
}
