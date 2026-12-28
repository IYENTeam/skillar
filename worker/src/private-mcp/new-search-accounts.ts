// SPDX-License-Identifier: AGPL-3.0-only

export function newSearchAccount(configured: string | undefined, accountId: string): boolean {
  return (configured ?? "").split(",").some(id => id.trim() === accountId);
}
