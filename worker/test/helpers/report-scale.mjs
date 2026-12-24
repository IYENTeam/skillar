import assert from "node:assert/strict";
import { fixture as reportFixture, query, result } from "./activity-reports.mjs";

/** Commits many small batches inside the worker, with the real encryption and ledger code but without one HTTP trip each. */
export const seedSuffix = `
import { writeContentKey } from "./src/activity/content-keys.ts";
import { encryptContent } from "./src/activity/crypto.ts";
import { contentDigest, contentObjectKey } from "./src/activity/content-db.ts";
import { contentScopeHash } from "./src/activity/content-consent.ts";
import { commitActivityBatch } from "./src/activity/ledger.ts";
import { parseContentBatch } from "../shared/activity-content.ts";
fixtureActions.seedBatches=async(env,principal,{scope,documents,sequence,cut,createdAt})=>{
  const managed=await writeContentKey(env.ACTIVITY,principal,env.CONTENT_KEYRING);
  for(const [offset,rows] of documents.entries()) {
    const bytes=new TextEncoder().encode(JSON.stringify({schemaVersion:2,rows}));
    const from=cut+offset,through=from+1,plaintextHash=await contentDigest(bytes);
    const part={index:0,plaintextHash,bytes:bytes.length,revision:through};
    const batch=parseContentBatch({...scope,schemaVersion:2,batchId:"scale-"+(sequence+offset),sequence:sequence+offset,
      journal:{from,through},metadataMutations:[],chunks:[part],contentHash:plaintextHash,totalBytes:bytes.length});
    const objectKey=await contentObjectKey(principal,batch,part);
    await env.ACTIVITY_RAW.put(objectKey,JSON.stringify(await encryptContent(managed.key,{accountId:principal.accountId,
      generation:principal.generation,objectKey,revision:through,schemaVersion:2},bytes)));
    await env.ACTIVITY.prepare(\`INSERT INTO content_uploads (account_id,generation,device_id,source_domain,batch_id,chunk_index,
      revision,plaintext_hash,bytes,scope_hash,object_key,key_version,state,created_at) VALUES(?,?,?,?,?,0,?,?,?,?,?,?,'stored',?)\`)
      .bind(principal.accountId,principal.generation,principal.deviceId,scope.sourceDomain,batch.batchId,through,plaintextHash,
        bytes.length,await contentScopeHash(batch),objectKey,String(managed.version),createdAt[offset]).run();
    const {schemaVersion,chunks,contentHash,totalBytes,metadataMutations,journal,...common}=batch;
    await commitActivityBatch(env.ACTIVITY,{principal,receivedAtMs:Date.now(),
      batch:{...common,schemaVersion:1,journal:{from:from+1,through},mutations:[]},
      durableContent:{payloadHash:await contentDigest(new TextEncoder().encode(JSON.stringify(batch))),contentHash,totalBytes,
        manifestJson:JSON.stringify({schemaVersion:2,contentHash,totalBytes,
          chunks:[{...part,objectKey,keyVersion:managed.version,encryptionVersion:1}]}),contentRows:rows}});
  }
  return {seeded:documents.length};
};
`;
/** Counts what Cloudflare counts per invocation and stops at the same limits. */
const counting = `
class CountedReportFlow extends TestReportFlow {
  async run(event,step) {
    const count={calls:0,queries:0,gets:0,puts:0},limit=Number(this.env.TEST_CALL_LIMIT);
    const spend=(queries=0)=>{
      count.calls++;count.queries+=queries;
      if(count.calls>limit||count.queries>limit) throw new Error("Too many API requests by single Worker invocation.");
    };
    const statement=(raw)=>new Proxy(raw,{get(target,key){
      if(key==="raw_")return target;
      const value=Reflect.get(target,key,target);
      if(key==="bind")return (...args)=>statement(value.apply(target,args));
      if(["first","all","run"].includes(key))return async(...args)=>{spend(1);return value.apply(target,args);};
      return typeof value==="function"?value.bind(target):value;
    }});
    const database=raw=>new Proxy(raw,{get(target,key){
      if(key==="prepare")return sql=>statement(target.prepare(sql));
      if(key==="batch")return async list=>{spend(list.length);return target.batch(list.map(item=>item.raw_??item));};
      const value=Reflect.get(target,key,target);
      return typeof value==="function"?value.bind(target):value;
    }});
    const bucket=new Proxy(this.env.ACTIVITY_RAW,{get(target,key){
      const value=Reflect.get(target,key,target);
      if(["get","put","delete","list","head"].includes(key))return async(...args)=>{
        spend();if(key==="get")count.gets++;if(key==="put")count.puts++;return value.apply(target,args);};
      return typeof value==="function"?value.bind(target):value;
    }});
    const env=this.env;
    this.env=new Proxy({},{get:(_,key)=>key==="ACTIVITY"?database(env.ACTIVITY):key==="ACCOUNTS"?database(env.ACCOUNTS):
      key==="ACTIVITY_RAW"?bucket:env[key]});
    const started=performance.now();
    try { return await super.run(event,step); }
    finally {
      await fetch(env.TEST_REPORT_URL+"/count",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({jobId:event.payload.jobId,...count,ms:Math.round(performance.now()-started)})});
    }
  }
}
export { CountedReportFlow };
`;

export const fixture = (t, { limit = 10_000 } = {}) =>
  reportFixture(t, { suffix: seedSuffix + counting, flow: "CountedReportFlow", env: { TEST_CALL_LIMIT: { type: "text", value: String(limit) } } });

const DAY = 86_400_000;
export const BATCHES_PER_SESSION = 50;
const row = (table, key, revision, values) => ({ table, key: JSON.stringify(key), revision, operation: "upsert", sourceOrder: revision, values });
/** One small upload: a session row, three tool calls and one span. A session spans fifty uploads. */
export function smallBatch(index, revision, now, total, text = "x".repeat(600)) {
  const at = now - 29 * DAY + Math.floor(index * 28.9 * DAY / total);
  const number = Math.floor(index / BATCHES_PER_SESSION), id = `session-${number}`;
  const event = n => row("events", [`event-${index}-${n}`], revision, {
    id: `event-${index}-${n}`, ts: at + n, kind: "tool_call", source: "otel", session_id: id, attribution_method: "session_id",
    attribution_reason: null, runtime: "codex", trace_id: null, load_id: null, skill_uri: null, text, text_length: text.length,
    text_digest: null, data_json: JSON.stringify({ toolName: "shell", durationMs: 5, success: true }), tool_use_id: null,
    turn_key: null, call_id: `call-${index}-${n}`, span_id: null, source_key: null, recording_orders_json: "{}" });
  return [
    row("sessions", [id], revision, { id, runtime: "codex", runtime_session_id: id, conversation_id: id, client_name: null, cwd: null,
      started_at: now - 29 * DAY + Math.floor(number * BATCHES_PER_SESSION * 28.9 * DAY / total), ended_at: null,
      first_prompt: `prompt ${number}`, end_orders_json: "{}" }),
    event(0), event(1), event(2),
    row("otel_spans", ["trace", `span-${index}`], revision, { trace_id: "trace", span_id: `span-${index}`, parent_span_id: null,
      name: "tool", runtime: "codex", conversation_id: id, turn_key: null, call_id: `call-${index}-0`, start_ms: at, end_ms: at + 5,
      received_at: at, recording_orders_json: "{}" }),
  ];
}
export async function seed(f, begin, total, make = smallBatch) {
  const now = Date.now(), { deviceId, sourceDomain, generation, consentVersion, projectId, rootId, range, backfill } = begin;
  for (let start = 0; start < total; start += 250) {
    const size = Math.min(250, total - start), indexes = Array.from({ length: size }, (_, n) => start + n);
    const reply = await f.send("seedBatches", {
      scope: { deviceId, sourceDomain, generation, consentVersion, projectId, rootId, range, backfill },
      sequence: start + 1, cut: begin.cut + start,
      documents: indexes.map(index => make(index, begin.cut + index + 1, now, total)),
      createdAt: indexes.map(index => now - 29 * DAY + Math.floor(index * 28.9 * DAY / total)),
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  }
  return { ...begin, cut: begin.cut + total };
}
/** Runs one report and returns its outcome with the platform calls it used. */
export async function measured(f, begin, selection, changes) {
  const request = query(begin, selection, changes), finished = f.finished(request.requestId, 900_000), count = f.counted(request.requestId);
  const accepted = await f.api("/v1/activity/query", request);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const outcome = await finished, { jobId: _job, ...calls } = await count;
  return { request, outcome, calls, value: outcome.state === "complete" ? (await result(f, request)).value : undefined };
}
