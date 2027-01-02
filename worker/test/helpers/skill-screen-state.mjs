import assert from "node:assert/strict";
import { fixture as reportFixture, query, result } from "./activity-reports.mjs";
import { seedSuffix } from "./report-scale.mjs";

/** The scheduled fill, a clock that can be moved, and a count of the objects one report reads. */
const suffix = `
import { readContentKey } from "./src/activity/content-keys.ts";
import { decryptContent } from "./src/activity/crypto.ts";
import worker from "./src/activity/content-api.ts";
import { fillSkillScreens, sweepScreenObjects } from "./src/activity/skill-screen-fill.ts";
const real=Date.now.bind(Date);
let offset=0;
Date.now=()=>real()+offset;
fixtureActions.moveClock=(_env,_principal,{ms})=>{offset=ms;return {};};
let during=null;
/** Runs one statement after the next object of the source was read. */
fixtureActions.duringFill=(_env,_principal,{sql})=>{during=sql;return {};};
const interrupted=env=>new Proxy(env.ACTIVITY_RAW,{get(target,key){
  const value=Reflect.get(target,key,target);
  if(key==="get")return async name=>{
    const object=await target.get(name);
    if(during!==null){const sql=during;during=null;await env.ACTIVITY.prepare(sql).run();}
    return object;
  };
  return typeof value==="function"?value.bind(target):value;
}});
/** What the encryption hides, for the one test that looks inside. */
fixtureActions.openScreens=async(env,principal)=>{
  const objects=(await env.ACTIVITY.prepare("SELECT * FROM skill_screen_objects WHERE account_id=? ORDER BY part").bind(principal.accountId).all()).results;
  let text="";
  for(const {object_key:objectKey,key_version,part} of objects){
    const key=await readContentKey(env.ACTIVITY,principal,env.CONTENT_KEYRING,key_version);
    const bytes=await decryptContent(key,{accountId:principal.accountId,generation:principal.generation,objectKey,revision:part,schemaVersion:1},
      await (await env.ACTIVITY_RAW.get(objectKey)).json());
    text+=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  }
  return {text};
};
/** Every scheduled run is two minutes after the one before. Without limits of its own it is the real schedule. */
let ahead=0;
fixtureActions.fill=async(env,_principal,{runs=1,...limits})=>{
  const before=offset;
  try {
    for(let run=0;run<runs;run++){
      offset=before+(ahead+=120_000);
      const bindings={...env,ACTIVITY_RAW:interrupted(env)},work=[];
      if(Object.keys(limits).length>0)await fillSkillScreens(bindings,limits);
      else worker.scheduled({cron:"*/2 * * * *"},bindings,{waitUntil:task=>work.push(task)});
      await Promise.all(work);
    }
  } finally {offset=before;}
  return {};
};
fixtureActions.sweepScreens=async(env,_principal,{laterMs})=>({deleted:await sweepScreenObjects(env,Date.now()+ahead+laterMs)});
class ScreenFlow extends TestReportFlow {
  async run(event,step){
    const read={source:0,sourceBytes:0,screen:0,screenBytes:0,rows:0},env=this.env;
    const bucket=new Proxy(env.ACTIVITY_RAW,{get(target,key){
      const value=Reflect.get(target,key,target);
      if(key==="get")return async name=>{
        const object=await target.get(name),kind=name.includes("/reports/")?null:name.includes("/skill-screen/")?"screen":"source";
        if(kind!==null&&object!==null){read[kind]++;read[kind+"Bytes"]+=object.size;}
        return object;
      };
      return typeof value==="function"?value.bind(target):value;
    }});
    const statement=raw=>new Proxy(raw,{get(target,key){
      if(key==="raw_")return target;
      const value=Reflect.get(target,key,target);
      if(key==="bind")return(...args)=>statement(value.apply(target,args));
      if(key==="first")return async column=>{const reply=await target.all();read.rows+=reply.meta.rows_read??0;
        const row=reply.results[0]??null;return row===null||column===undefined?row:row[column];};
      if(key==="all"||key==="run")return async()=>{const reply=await value.apply(target);read.rows+=reply.meta.rows_read??0;return reply;};
      return typeof value==="function"?value.bind(target):value;
    }});
    const database=new Proxy(env.ACTIVITY,{get(target,key){
      if(key==="prepare")return sql=>statement(target.prepare(sql));
      if(key==="batch")return async list=>{const replies=await target.batch(list.map(item=>item.raw_??item));
        for(const reply of replies)read.rows+=reply.meta.rows_read??0;return replies;};
      const value=Reflect.get(target,key,target);
      return typeof value==="function"?value.bind(target):value;
    }});
    this.env=new Proxy({},{get:(_,key)=>key==="ACTIVITY_RAW"?bucket:key==="ACTIVITY"?database:env[key]});
    try { return await super.run(event,step); }
    finally { await fetch(env.TEST_REPORT_URL+"/count",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({jobId:event.payload.jobId,...read})}); }
  }
}
export { ScreenFlow };
`;
export async function fixture(t) {
  const f = await reportFixture(t, { suffix: seedSuffix + suffix, flow: "ScreenFlow" });
  const action = async (name, input) => {
    const reply = await f.send(name, input);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body;
  };
  return { ...f, action, fill: (input = {}) => action("fill", input),
    state: async () => (await f.rows("SELECT * FROM skill_screen_states"))[0],
    objects: () => f.rows("SELECT * FROM skill_screen_objects ORDER BY created_at,part") };
}

/** One report with what it read. */
export async function ask(f, begin, filter, changes) {
  const request = query(begin, { kind: "skill-screen", filter }, changes);
  const finished = f.finished(request.requestId), counted = f.counted(request.requestId);
  const accepted = await f.api("/v1/activity/query", request);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const outcome = await finished, { jobId: _job, ...read } = await counted;
  return { outcome, read, request, value: outcome.state === "complete" ? (await result(f, request)).value : undefined };
}
// The same request would get the finished report, so each question names a zone of its own.
const zones = Intl.supportedValuesOf("timeZone");
let asked = 0;
const zone = () => ({ tz: zones[asked++ % zones.length] });
/** The same question answered from the stored copy and from the whole source. */
export async function both(f, begin, filter) {
  const copy = await ask(f, begin, filter, zone());
  await f.db.prepare("UPDATE skill_screen_states SET ready=-ready").run();
  const full = await ask(f, begin, filter, zone());
  await f.db.prepare("UPDATE skill_screen_states SET ready=-ready").run();
  assert.equal(full.read.screen, 0);
  return { copy, full };
}
export const answer = ({ outcome, value }) => value === undefined ? { state: outcome.state, error: outcome.error } : {
  coverage: value.coverage, payload: { ...value.payload,
    skills: value.payload.skills.map(skill => ({ ...skill, weeks: [...skill.weeks].sort((a, b) => a[0] - b[0]) }))
      .sort((a, b) => a.uri < b.uri ? -1 : 1) } };

/** Batches through the real encryption and ledger code, each with its own upload time. */
export async function upload(f, begin, { sequence, cut }, documents, createdAt) {
  const { deviceId, sourceDomain, generation, consentVersion, projectId, rootId, range, backfill } = begin;
  for (let at = 0; at < documents.length; at += 200) {
    await f.action("seedBatches", { scope: { deviceId, sourceDomain, generation, consentVersion, projectId, rootId, range, backfill },
      sequence: sequence + at, cut: cut + at, documents: documents.slice(at, at + 200), createdAt: createdAt.slice(at, at + 200) });
  }
  return { sequence: sequence + documents.length, cut: cut + documents.length };
}
