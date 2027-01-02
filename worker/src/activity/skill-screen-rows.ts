// SPDX-License-Identifier: AGPL-3.0-only
// 스킬 화면 계산이 읽는 최소 행. 요청문, 검색 글, 도구 호출처럼 계산에 쓰지 않는 내용은 남기지 않는다.
import type { ContentRow } from "../../../shared/activity-content.ts";
import { ANALYSIS_VERSION } from "../../../shared/activity-query.ts";
import { automationOf, AUTOMATION_RULES } from "../../../shared/facts/automation.ts";
import { parseJson } from "../../../shared/facts/base.ts";
import { heldBytes, MAX_HELD_BYTES, SCREEN_DATA } from "./report-facts.ts";
import { ReportError } from "./report-types.ts";

/** Raise when the rows below change. Kept rows of another version are never read. */
export const SCREEN_ROWS_VERSION = `${ANALYSIS_VERSION}.1`;

type Values = Record<string, string | number | null>;
/** Tool and model calls never change a number of this screen. */
const EVENT_KINDS = new Set<unknown>(["prompt", "search", "load", "read_file", "native_skill", "skill_request", "error"]);
/** Only that these happened matters, not what they held. */
const BARE_KINDS = new Set<unknown>(["prompt", "read_file", "native_skill"]);
const EVENT_FIELDS = ["id", "ts", "kind", "source", "session_id", "runtime", "trace_id", "load_id", "skill_uri"] as const;
const EVENT_REST: Values = { attribution_method: "none", attribution_reason: null, text: null, text_length: null, tool_use_id: null,
  turn_key: null, call_id: null, span_id: null, source_key: null, recording_orders_json: "{}" };
const DATA_KEYS = SCREEN_DATA.filter(key => key !== "query");

function eventData(kind: unknown, json: unknown): string {
  if (!EVENT_KINDS.has(kind) || BARE_KINDS.has(kind)) return "{}";
  const data = parseJson<unknown>(json, {});
  // A value that is no object has no fields, except null: reading it fails as it does from the source.
  if (data === null) return "null";
  if (typeof data !== "object") return "{}";
  const kept = Object.fromEntries(DATA_KEYS.filter(key => Object.hasOwn(data, key)).map(key => [key, (data as Values)[key] as unknown]));
  if (Array.isArray(kept["candidates"])) {
    kept["candidates"] = kept["candidates"].map((item: unknown) => item !== null && typeof item === "object" ?
      { uri: (item as Values)["uri"], rank: (item as Values)["rank"] } : item);
  }
  const abstained = kept["abstained"];
  if (abstained !== null && typeof abstained === "object") kept["abstained"] = { reason: (abstained as Values)["reason"] };
  return JSON.stringify(kept);
}
/** The part of an automated first prompt that its rule looks at; null for a person's prompt. */
function automatedPrompt(prompt: unknown): string | null {
  const text = typeof prompt === "string" ? prompt : undefined, id = automationOf(text);
  return id === undefined ? null : AUTOMATION_RULES.find(rule => rule.id === id)!.test.exec(text!)![0];
}

/**
 * The row as this screen reads it, or null when the screen never reads it. `history` tells whether sessions have rows of
 * their own; without them every event counts, because one that no direct upload makes keeps its session out of the list.
 */
export function screenRow(row: ContentRow, history: boolean): ContentRow | null {
  const values = row.values;
  if (values === null) return null;
  const keep = (kept: Values): ContentRow =>
    ({ table: row.table, key: row.key, revision: 0, operation: "upsert", sourceOrder: row.sourceOrder, values: kept });
  const field = (name: string) => values[name] ?? null;
  switch (row.table) {
    case "sessions": return keep({ id: field("id"), runtime: field("runtime"), runtime_session_id: null, conversation_id: null,
      client_name: null, cwd: null, started_at: field("started_at"), ended_at: null,
      first_prompt: automatedPrompt(values["first_prompt"]), end_orders_json: "{}" });
    case "events": return history && !EVENT_KINDS.has(values["kind"]) ? null : keep({
      ...Object.fromEntries(EVENT_FIELDS.map(name => [name, field(name)])), ...EVENT_REST,
      data_json: eventData(values["kind"], values["data_json"]) });
    case "loads": return keep({ load_id: field("load_id"), uri: field("uri"), manifest_digest: field("manifest_digest") });
    case "skills": return field("removed_at") !== null ? null :
      keep({ uri: field("uri"), name: field("name"), removed_at: null });
    default: return null;
  }
}

const TABLES = ["sessions", "events", "loads", "skills"] as const;
const FIELDS: Record<typeof TABLES[number], readonly string[]> = {
  sessions: ["id", "runtime", "started_at", "first_prompt"], events: [...EVENT_FIELDS, "data_json"],
  loads: ["load_id", "uri", "manifest_digest"], skills: ["uri", "name"],
};
const REST: Record<typeof TABLES[number], Values> = {
  sessions: { runtime_session_id: null, conversation_id: null, client_name: null, cwd: null, ended_at: null, end_orders_json: "{}" },
  events: EVENT_REST, loads: {}, skills: { removed_at: null },
};
/** Table, key (0 when it is the first field), last batch that wrote the row, source order and the fields above. */
export type PackedRow = [number, string | 0, number, number | null, ...(string | number | null)[]];

/** Rows by key, each with the batch that wrote it last. Batch 0 is the first snapshot. */
export class ScreenRows {
  private readonly held = new Map<string, { readonly row: ContentRow; readonly sequence: number }>();
  private bytes = 0;
  constructor(private readonly history: boolean) {}

  apply(input: ContentRow, sequence: number): void {
    if (!(TABLES as readonly string[]).includes(input.table)) return;
    this.set(`${input.table}\0${input.key}`, input.operation === "delete" ? null : screenRow(input, this.history), sequence);
  }
  private set(key: string, row: ContentRow | null, sequence: number): void {
    const previous = this.held.get(key);
    if (previous !== undefined) this.bytes -= heldBytes(previous.row);
    if (row === null) {
      this.held.delete(key);
      return;
    }
    this.held.set(key, { row, sequence });
    this.bytes += heldBytes(row);
    if (this.bytes > MAX_HELD_BYTES) throw new ReportError("report_pressure");
  }
  /**
   * Leave out what expired with this batch and the ones before it. Every change carries its whole row, so a row whose last
   * change is kept is the same as if only the kept batches had been read, and a row whose last change is lost is not in them.
   */
  dropThrough(sequence: number): void {
    for (const [key, item] of this.held) if (item.sequence <= sequence) this.set(key, null, 0);
  }
  rows(): ContentRow[] { return [...this.held.values()].map(item => item.row); }

  *pack(): Generator<PackedRow> {
    for (const { row, sequence } of this.held.values()) {
      const table = row.table as typeof TABLES[number], fields = FIELDS[table].map(name => row.values![name] ?? null);
      yield [TABLES.indexOf(table), row.key === JSON.stringify([fields[0]]) ? 0 : row.key, sequence, row.sourceOrder, ...fields];
    }
  }
  unpack(packed: readonly PackedRow[]): void {
    for (const [index, key, sequence, sourceOrder, ...fields] of packed) {
      const table = TABLES[index]!, rowKey = key === 0 ? JSON.stringify([fields[0]]) : key;
      this.set(`${table}\0${rowKey}`, { table, key: rowKey, revision: 0, operation: "upsert", sourceOrder,
        values: { ...Object.fromEntries(FIELDS[table].map((name, at) => [name, fields[at]!])), ...REST[table] } }, sequence);
    }
  }
}
