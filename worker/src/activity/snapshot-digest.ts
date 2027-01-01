import { contentTables } from "../../../shared/activity-content.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import { canonicalSnapshotRow, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_ROWS } from "../../../shared/activity-sync.ts";
import { ReportError } from "./report-types.ts";

/**
 * The counts and hash of `summarizeSnapshot`, with the hash fed one row at a time: that function builds the whole
 * canonical document twice over, which a report cannot afford beside the rows it holds.
 */
export async function digestSnapshot(rows: readonly ContentRow[]) {
  if (rows.length > MAX_SNAPSHOT_ROWS) throw new ReportError("report_integrity");
  const ordered = [...rows].sort((a, b) => contentTables.indexOf(a.table) - contentTables.indexOf(b.table)
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const counts = Object.fromEntries(contentTables.map(table => [table, 0])) as Record<ContentRow["table"], number>;
  const digest = new crypto.DigestStream("SHA-256"), writer = digest.getWriter(), encoder = new TextEncoder();
  let bytes = 0, previous: ContentRow | undefined;
  const write = async (text: string) => {
    const encoded = encoder.encode(text);
    bytes += encoded.length;
    await writer.write(encoded);
  };
  await write("[");
  for (const row of ordered) {
    if (previous?.table === row.table && previous.key === row.key) throw new ReportError("report_integrity");
    await write(`${previous === undefined ? "" : ","}${canonicalSnapshotRow(row)}`);
    counts[row.table]++;
    previous = row;
  }
  await write("]");
  await writer.close();
  if (bytes > MAX_SNAPSHOT_BYTES) throw new ReportError("report_integrity");
  const snapshotHash = [...new Uint8Array(await digest.digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return { counts, snapshotHash };
}
