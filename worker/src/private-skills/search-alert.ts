// SPDX-License-Identifier: AGPL-3.0-only
import type { CatalogEnv } from "./contracts.ts";

/** Account IDs cannot contain NUL, so no account can own this instance. */
export const searchAlertActor = "\0search-alert";

const windowMs = 600_000, threshold = 5, sendTimeoutMs = 3_000, stateKey = "search-alert";
type Pending = { id: string; text: string; attemptedAtMs: number };
type State = {
  /** Failures of the last 10 minutes, kept only until the alert. */
  failures: { atMs: number; stage: string }[];
  /** Set from the alert until 10 minutes pass without a failure. */
  alerted?: { lastFailureAtMs: number; pending?: Pending };
};
type AlertActor = { searchFailed(stage: string): Promise<void> };

const configured = (env: CatalogEnv) => !!(env.SEARCH_ALERT_MAILBOX_URL?.trim() && env.SEARCH_ALERT_MAILBOX_TOKEN?.trim());

/** Never rejects: an alert problem must not reach the search. */
export async function reportSearchFailure(env: CatalogEnv, stage: string): Promise<void> {
  if (!configured(env)) return;
  try {
    const actors = env.PRIVATE_SKILL_CATALOG;
    const actor = actors.get(actors.idFromName(searchAlertActor)) as unknown as AlertActor;
    await actor.searchFailed(stage);
  } catch { console.warn({ event: "search_alert_failed", step: "count" }); }
}

function alertText(failures: State["failures"]): string {
  const stages = new Map<string, number>();
  for (const { stage } of failures) stages.set(stage, (stages.get(stage) ?? 0) + 1);
  const time = (atMs: number) => new Date(atMs).toISOString().replace(/\.\d+Z$/, "Z");
  return `[skillar] 최근 10분 동안 검색 실패 ${failures.length}건\n` +
    `실패 단계: ${[...stages].map(([stage, count]) => `${stage} ${count}`).join(", ")}\n` +
    `시각(UTC): ${time(failures[0]!.atMs)} ~ ${time(failures.at(-1)!.atMs)}`;
}

export async function countSearchFailure(storage: DurableObjectStorage, env: CatalogEnv, stage: string): Promise<void> {
  // Reading, deciding and writing happen without an await, so concurrent failures cannot interleave.
  const now = Date.now();
  let state = storage.kv.get<State>(stateKey) ?? { failures: [] };
  if (state.alerted && now - state.alerted.lastFailureAtMs >= windowMs) state = { failures: [] };
  let send: Pending | undefined;
  if (state.alerted) {
    state.alerted.lastFailureAtMs = now;
    // An unsent alert is tried again with the same ID, at most once per 10 minutes.
    const pending = state.alerted.pending;
    if (pending && now - pending.attemptedAtMs >= windowMs) {
      pending.attemptedAtMs = now;
      send = pending;
    }
  } else {
    const failures = [...state.failures.filter(({ atMs }) => now - atMs < windowMs), { atMs: now, stage }];
    state = { failures };
    if (failures.length >= threshold) {
      send = { id: `skillar-search-${failures[0]!.atMs}`, text: alertText(failures), attemptedAtMs: now };
      state = { failures: [], alerted: { lastFailureAtMs: now, pending: send } };
    }
  }
  storage.kv.put(stateKey, state);
  if (!send || !await deliver(env, send)) return;
  const latest = storage.kv.get<State>(stateKey);
  if (latest?.alerted?.pending?.id !== send.id) return;
  delete latest.alerted.pending;
  storage.kv.put(stateKey, latest);
}

async function deliver(env: CatalogEnv, { id, text }: Pending): Promise<boolean> {
  let status: number | undefined;
  try {
    const url = new URL("/api/send", env.SEARCH_ALERT_MAILBOX_URL);
    if (url.protocol !== "https:") throw new Error();
    const response = await fetch(url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(sendTimeoutMs),
      headers: { "content-type": "application/json", authorization: `Bearer ${env.SEARCH_ALERT_MAILBOX_TOKEN!.trim()}` },
      body: JSON.stringify({ to: "lead", text, client_msg_id: id }),
    });
    status = response.status;
    await response.body?.cancel();
    if (status === 200) return true;
  } catch { /* Reported below without the error, which may name the URL. */ }
  console.warn({ event: "search_alert_failed", step: "send", ...(status === undefined ? {} : { httpStatus: status }) });
  return false;
}
