// SPDX-License-Identifier: AGPL-3.0-only
import { AccountHub as Hub } from "../activity/account-hub.ts";
import { PrivateSkillCatalog as Catalog } from "../private-skills/index.ts";
import { createPrivateSkillSearch } from "../private-skills/search-index.ts";
import { dump, restore } from "./snapshot.ts";
import type { Account, Kind } from "./snapshot.ts";

type Env = { REHEARSAL: string; ACCOUNT_HUB: DurableObjectNamespace; PRIVATE_SKILL_CATALOG: DurableObjectNamespace };
const accounts: readonly Account[] = ["iyen78-fixture-a", "iyen78-fixture-b"];
const enabled = (env: Env) => env.REHEARSAL === "iyen78-isolated-fixtures-v1";
const notFound = () => new Response(null, { status: 404 });

function command(request: Request, env: Env): { account: Account; kind: Kind; op: string } | undefined {
  if (!enabled(env) || request.method !== "POST") return;
  const url = new URL(request.url);
  if (url.origin !== "https://do-rehearsal.internal" || url.search) return;
  const [, account, kind, op, extra] = url.pathname.split("/");
  if (extra !== undefined || !accounts.includes(account as Account) ||
      (kind !== "AccountHub" && kind !== "PrivateSkillCatalog") ||
      !["seed", "dump", "marker", "restore"].includes(op)) return;
  return { account: account as Account, kind, op };
}

async function run(ctx: DurableObjectState, env: Env, request: Request, kind: Kind) {
  const step = command(request, env);
  if (!step || step.kind !== kind || !binding(env, kind).idFromName(step.account).equals(ctx.id)) return notFound();
  const { storage } = ctx;
  return ctx.blockConcurrencyWhile(async () => {
    try {
      // The rehearsal has no sockets or alarms. Do not silently claim to restore runtime state.
      if (await storage.getAlarm() !== null || ctx.getWebSockets().length !== 0) throw new Error("object not quiescent");
      if (step.op === "dump") return Response.json(dump(storage, kind, step.account));
      if (step.op === "restore") restore(storage, kind, step.account, await request.json());
      if (step.op === "marker") await storage.put("rehearsal-after-dump", true);
      if (step.op === "seed") {
        await storage.put(kind === "AccountHub" ? "notification" : "search-provider:1", { fixture: step.account });
        if (kind === "PrivateSkillCatalog") {
          createPrivateSkillSearch(storage).rebuild([{
            uri: `fixture:${step.account}`, name: `Fixture ${step.account}`, description: "Rehearsal skill",
            examples: [], aliasesKo: [], bodyHead: "Synthetic skill", invocation: "explicit", digest: "fixture",
          }]);
        }
      }
      return Response.json({ ok: true });
    } catch {
      return Response.json({ error: "rehearsal_command_failed" }, { status: 409 });
    }
  });
}

function binding(env: Env, kind: Kind) {
  return kind === "AccountHub" ? env.ACCOUNT_HUB : env.PRIVATE_SKILL_CATALOG;
}

// Only this separate Worker exports these subclasses. The live Activity entrypoint is unchanged.
export class AccountHub extends Hub {
  override fetch(request: Request) { return run(this.ctx, this.env as typeof this.env & Env, request, "AccountHub"); }
}
export class PrivateSkillCatalog extends Catalog {
  override fetch(request: Request) { return run(this.ctx, this.env as typeof this.env & Env, request, "PrivateSkillCatalog"); }
}
export default {
  fetch(request: Request, env: Env) {
    const step = command(request, env);
    if (!step) return notFound();
    return binding(env, step.kind).getByName(step.account).fetch(request);
  },
};
