import { dashboardPaths } from "../../../shared/dist/activity-dashboard.js";

/** Reads the overview makes once per source. Those issued together leave as one request. */
const grouped: ReadonlySet<string> = new Set([dashboardPaths.overview, dashboardPaths.sessions, dashboardPaths.skillUsage, dashboardPaths.activityCounts]);
export const batchPath = "/api/dashboard/batch";
/** A Pages request may invoke at most 32 Workers, and each body invokes the activity service once. */
export const batchLimit = 30;

type Waiting = {
  readonly init: RequestInit;
  readonly resolve: (response: Response) => void;
  readonly reject: (error: unknown) => void;
};
const queues = new Map<string, Waiting[]>();

async function send(path: string, waiting: readonly Waiting[]): Promise<void> {
  const open = waiting.filter(item => !item.init.signal?.aborted);
  if (open.length === 0) return;
  try {
    // A single read keeps its own address, so one source behaves as it always did.
    if (open.length === 1) return open[0]!.resolve(await fetch(path, open[0]!.init));
    const { signal: _, body: __, ...init } = open[0]!.init;
    const response = await fetch(batchPath, { ...init, body: JSON.stringify({ path, bodies: open.map(item => JSON.parse(String(item.init.body))) }) });
    if (!response.ok) return open.forEach(item => item.resolve(new Response(null, { status: response.status })));
    const { answers } = await response.json() as { answers: { status: number; body: unknown }[] };
    open.forEach((item, index) => {
      const answer = answers[index];
      item.resolve(new Response(JSON.stringify(answer?.body ?? null), { status: answer?.status ?? 502 }));
    });
  } catch (error) {
    open.forEach(item => item.reject(error));
  }
}

function flush(path: string): void {
  const waiting = queues.get(path) ?? [];
  queues.delete(path);
  for (let start = 0; start < waiting.length; start += batchLimit) void send(path, waiting.slice(start, start + batchLimit));
}

export const batchedFetch: typeof fetch = (input, init) => {
  if (typeof input !== "string" || !grouped.has(input) || init?.method !== "POST") return fetch(input, init);
  return new Promise((resolve, reject) => {
    const { signal } = init;
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    const queue = queues.get(input);
    if (queue === undefined) {
      queues.set(input, [{ init, resolve, reject }]);
      // Every source issues its read in the same turn, so the turn's end has them all.
      queueMicrotask(() => flush(input));
    } else queue.push({ init, resolve, reject });
  });
};
