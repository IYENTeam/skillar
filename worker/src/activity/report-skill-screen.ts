import { createTrace } from "../../../shared/facts/trace.ts";
import { factContext } from "../../../shared/facts/base.ts";
import type { Event } from "../../../shared/facts/base.ts";
import type { FactStore, Filter } from "../../../shared/facts/types.ts";
import { observeSession, summarizeSkillScreen } from "../../../shared/skill-screen.ts";
import type { ObservedSession } from "../../../shared/skill-screen.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import type { AnalysisRuntime } from "../../../shared/activity-runtime.ts";

/**
 * What the skill screen used to add up from one trace report per session, in one pass. The events are split by session
 * once and each session goes through the same trace code; asking the whole store for each trace would walk all events
 * for every session.
 */
export function skillScreen(store: Pick<FactStore, "sessions">, rows: readonly ContentRow[], runtime: AnalysisRuntime, filter: Filter) {
  const sessions = store.sessions(filter);
  const all = factContext(rows, { runtime });
  const events = new Map<string, Event[]>(sessions.map(session => [session.id, []]));
  for (const event of all.table("events")) events.get(event.session_id)?.push(event);
  const loads = new Map(all.table("loads").map(load => [load.load_id, load]));
  const observed: ObservedSession[] = [];
  let partial = false;
  for (const session of sessions) {
    const own = events.get(session.id)!;
    // A trace looks up only the loads its own events name.
    const named = own.flatMap(event => {
      const load = event.kind === "load" ? loads.get(event.load_id ?? loadIdOf(event.data_json)) : undefined;
      return load === undefined ? [] : [load];
    });
    const { trace } = createTrace({ ...all, table: (name => name === "events" ? [...own] : name === "loads" ? named : []) as typeof all.table });
    // One unreadable session must not take the others with it; the screen says that something is missing.
    try { observed.push(observeSession(session.id, trace(session.id))); } catch { partial = true; }
  }
  const names = new Map(all.table("skills").filter(skill => skill.removed_at === null).map(skill => [skill.uri, skill.name]));
  return summarizeSkillScreen({ sessions: sessions.length, observed, partial }, filter, names);
}

function loadIdOf(json: string): string {
  try {
    const value = (JSON.parse(json) as { loadId?: unknown } | null)?.loadId;
    return typeof value === "string" ? value : "";
  } catch (error) {
    if (error instanceof SyntaxError) return "";
    throw error;
  }
}
