import { manifestDigest, type ReleaseInventory, type SkillEntry } from './release-reader.ts';
import { ReleaseError, sha256 } from './r2-objects.ts';

export type ReleaseApproval = {
  status: 'verified'; digest: string; owner: string; pr: string;
  commit: string; reviewed_commit: string; reviewer: string; review: string;
} | {
  // An owner decision recorded in the reviewed approvals/*.json of the skills repository.
  status: 'verified'; kind: 'owner-baseline'; digest: string; content_digest: string;
  reviewer: string; decided_at: string; evidence: string; method: string; baseline_release: string;
};

const hex = (value: string) => Uint8Array.from(value.match(/../g)!, byte => Number.parseInt(byte, 16));
const commit = /^[a-f0-9]{40}$/;
const login = /^[a-z\d][a-z\d-]{0,38}(?:\[bot\])?$/i;
const pull = /^https:\/\/github\.com\/changeroa\/iyen-skills\/pull\/[1-9]\d*$/;
const slack = /^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[A-Z0-9]+\/p\d+$/;

// Skill-relative file digests, so an owner-approved version keeps its approval across URI renames.
async function contentDigest(skill: SkillEntry): Promise<string> {
  const root = skill.uri.slice(0, -'SKILL.md'.length);
  return sha256(JSON.stringify(skill.resources.map(({ uri, digest, size }) => ({ path: uri.slice(root.length), digest, size })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
}

async function approved(skill: SkillEntry): Promise<boolean> {
  const a = skill.approval;
  if (a?.status !== 'verified' || a.digest !== await manifestDigest(skill) || !login.test(a.reviewer)) return false;
  if ('kind' in a) return a.kind === 'owner-baseline' && skill.resources.every(file => file.uri.startsWith(skill.uri.slice(0, -'SKILL.md'.length))) && a.content_digest === await contentDigest(skill) && slack.test(a.evidence) && typeof a.method === 'string' && !!a.method && !Number.isNaN(Date.parse(a.decided_at)) && typeof a.baseline_release === 'string';
  return login.test(a.owner) && a.owner.toLowerCase() !== a.reviewer.toLowerCase() && commit.test(a.commit) && commit.test(a.reviewed_commit) && pull.test(a.pr) && typeof a.review === 'string' && a.review.startsWith(`${a.pr}#pullrequestreview-`) && /^[1-9]\d*$/.test(a.review.slice(`${a.pr}#pullrequestreview-`.length));
}

export async function requireReleaseApproval(inventory: ReleaseInventory, secret: string | undefined): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(secret ?? '')) throw new ReleaseError('Release approval key is not configured', 503);
  const { approval_signature: signature, ...payload } = inventory;
  if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) throw new ReleaseError('Signed approval evidence is required');
  const key = await crypto.subtle.importKey('raw', hex(secret!), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  if (!await crypto.subtle.verify('HMAC', key, hex(signature), new TextEncoder().encode(JSON.stringify(payload)))) throw new ReleaseError('Invalid release approval signature');
  for (const skill of inventory.skills) {
    if (!await approved(skill)) throw new ReleaseError(`Exact version approval is missing for ${skill.uri}`);
  }
}
