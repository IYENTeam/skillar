import type { PrivatePackSearchResult } from "../private-packs.js";

export function packSearchEntries(result: PrivatePackSearchResult) {
  return result.packs.map(pack => ({
    uri: pack.uri, digest: pack.digest, name: pack.display_name,
    description: `Ordered skill pack: ${pack.description}\nScope: ${pack.scope}`,
    invocation: "explicit" as const,
  }));
}
