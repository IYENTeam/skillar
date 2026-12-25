/** Replaces the global timers: time passes only through advance(). */
export function fakeClock(t) {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  t.after(() => Object.assign(globalThis, real));
  const timers = new Map();
  let now = 0, id = 0;
  globalThis.setTimeout = (task, delay = 0) => { timers.set(++id, { at: now + delay, task }); return id; };
  globalThis.clearTimeout = (timer) => { timers.delete(timer); };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    now: () => now,
    async advance(until) {
      for (await settle(); ; await settle()) {
        const [next] = [...timers].filter(([, timer]) => timer.at <= until).sort(([, a], [, b]) => a.at - b.at);
        if (next === undefined) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].task();
      }
      now = until;
    },
  };
}
