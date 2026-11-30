import { createHash, createHmac } from 'node:crypto';
export const approvalKey = '82'.repeat(32);
export function signInventory(inventory, digestFor) {
  for (const skill of inventory.skills) skill.approval = {
    status: 'verified', digest: digestFor(skill), owner: 'IYENTeam',
    pr: 'https://github.com/changeroa/iyen-skills/pull/99', commit: inventory.commit,
    reviewed_commit: 'f'.repeat(40), reviewer: 'changeroa',
    review: 'https://github.com/changeroa/iyen-skills/pull/99#pullrequestreview-123',
  };
  sealInventory(inventory);
}
export function sealInventory(inventory) {
  delete inventory.approval_signature;
  inventory.approval_signature = createHmac('sha256', Buffer.from(approvalKey, 'hex')).update(JSON.stringify(inventory)).digest('hex');
}
export function contentDigest(skill) {
  const root = skill.uri.slice(0, -'SKILL.md'.length);
  const files = skill.resources.map(({ uri, digest, size }) => ({ path: uri.slice(root.length), digest, size })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return `sha256:${createHash('sha256').update(JSON.stringify(files)).digest('hex')}`;
}
export function ownerBaseline(skill, digest) {
  return { status: 'verified', kind: 'owner-baseline', digest, content_digest: contentDigest(skill), reviewer: 'changeroa', decided_at: '2026-11-30T15:05:42Z',
    evidence: 'https://iyen.slack.com/archives/C0C9JEZAJAY/p1796051142191359', method: 'owner bulk approval of published baseline', baseline_release: '20261028.61' };
}
