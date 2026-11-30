// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { searchEndpoint } from "../../../shared/search/agent.ts";
import { readContentKey, writeContentKey } from "../activity/content-keys.ts";
import { decryptContent, encryptContent } from "../activity/crypto.ts";
import { PrivateSkillError } from "./contracts.ts";
import type { PrivateSkillStore } from "./store.ts";

const input = z.strictObject({
  SKILLAR_SEARCH_BASE_URL: z.string().trim().min(1).max(2048),
  SKILLAR_SEARCH_API_KEY: z.string().regex(/^[\x21-\x7e]{1,4096}$/),
  SKILLAR_SEARCH_MODEL: z.string().trim().min(1).max(256),
});
const record = z.strictObject({ version: z.number().int(), envelope: z.unknown() });

export function accountSearchProvider(storage: DurableObjectStorage, store: PrivateSkillStore) {
  const { env, principal } = store;
  // This storage belongs to the authenticated account actor; never reuse retired generations.
  const objectKey = `search-provider:${principal.generation}`;
  const context = { accountId: principal.accountId, generation: principal.generation,
    objectKey, revision: 0, schemaVersion: 1 };
  const keyring = () => {
    if (!env.CONTENT_KEYRING) throw new PrivateSkillError(503, "search_provider_storage_unavailable");
    return env.CONTENT_KEYRING;
  };
  const read = async () => {
    const raw = await storage.get(objectKey);
    if (raw === undefined) return undefined;
    const { version, envelope } = record.parse(raw);
    const key = await readContentKey(env.ACTIVITY, principal, keyring(), version);
    return input.parse(JSON.parse(new TextDecoder().decode(await decryptContent(key, context, envelope))));
  };
  return {
    async status(includeModel: boolean) {
      // Legacy Pages validates the boolean-only response and does not need decryption.
      if (!includeModel) return { configured: (await storage.get(objectKey)) !== undefined };
      const settings = await read();
      return settings === undefined ? { configured: false } : { configured: true, model: settings.SKILLAR_SEARCH_MODEL };
    },
    async write(value: unknown, includeModel: boolean) {
      const settings = input.parse(value);
      try { searchEndpoint(settings.SKILLAR_SEARCH_BASE_URL, true); }
      catch { throw new PrivateSkillError(400, "invalid_search_provider_url"); }
      const secret = keyring();
      await store.live();
      // An account can configure search before publishing its first skill.
      await env.ACTIVITY.prepare(`INSERT INTO tenant_fences(account_id,generation,state)
        VALUES (?,?,'active') ON CONFLICT(account_id) DO NOTHING`)
        .bind(principal.accountId, principal.generation).run();
      await store.live();
      if (await env.ACTIVITY.prepare(`SELECT 1 FROM tenant_fences
        WHERE account_id=? AND generation=? AND state='active'`)
        .bind(principal.accountId, principal.generation).first() === null) {
        throw new PrivateSkillError(403, "tenant_fenced");
      }
      const { key, version } = await writeContentKey(env.ACTIVITY, principal, secret);
      const envelope = await encryptContent(key, context, new TextEncoder().encode(JSON.stringify(settings)));
      await store.live();
      await storage.put(objectKey, { version, envelope });
      return includeModel ? { configured: true, model: settings.SKILLAR_SEARCH_MODEL } : { configured: true };
    },
    async remove() {
      await store.live();
      await storage.delete(objectKey);
      return { configured: false };
    },
    read,
  };
}
