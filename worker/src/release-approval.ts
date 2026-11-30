import { manifestDigest, type ReleaseInventory } from './release-reader.ts';
import { ReleaseError } from './r2-objects.ts';

export type ReleaseApproval = {
  status: 'verified'; digest: string; owner: string; pr: string;
  commit: string; reviewed_commit: string; reviewer: string; review: string;
};

const hex = (value: string) => Uint8Array.from(value.match(/../g)!, byte => Number.parseInt(byte, 16));
const commit = /^[a-f0-9]{40}$/;
const login = /^[a-z\d][a-z\d-]{0,38}(?:\[bot\])?$/i;
const pull = /^https:\/\/github\.com\/changeroa\/iyen-skills\/pull\/[1-9]\d*$/;

export async function requireReleaseApproval(inventory: ReleaseInventory, secret: string | undefined): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(secret ?? '')) throw new ReleaseError('Release approval key is not configured', 503);
  const { approval_signature: signature, ...payload } = inventory;
  if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) throw new ReleaseError('Signed approval evidence is required');
  const key = await crypto.subtle.importKey('raw', hex(secret!), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  if (!await crypto.subtle.verify('HMAC', key, hex(signature), new TextEncoder().encode(JSON.stringify(payload)))) throw new ReleaseError('Invalid release approval signature');
  for (const skill of inventory.skills) {
    const a = skill.approval;
    if (a?.status !== 'verified' || a.digest !== await manifestDigest(skill) || !login.test(a.owner) || !login.test(a.reviewer) || a.owner.toLowerCase() === a.reviewer.toLowerCase() || !commit.test(a.commit) || !commit.test(a.reviewed_commit) || !pull.test(a.pr) || typeof a.review !== 'string' || !a.review.startsWith(`${a.pr}#pullrequestreview-`) || !/^[1-9]\d*$/.test(a.review.slice(`${a.pr}#pullrequestreview-`.length))) throw new ReleaseError(`Exact version approval is missing for ${skill.uri}`);
  }
}
