import { createHmac } from 'node:crypto';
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
