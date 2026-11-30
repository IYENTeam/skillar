// SPDX-License-Identifier: AGPL-3.0-only
import { canonicalUri, readResource, readSnapshot } from "../release-reader.ts";
import { ReleaseError } from "../r2-objects.ts";

export const publicSkillPrefix = "skill://public/";

export async function publicSearchEntries(bucket: R2Bucket) {
  const { identity, inventory } = await readSnapshot(bucket);
  return inventory.skills.map(({ uri, frontmatter, resources }) => ({
    uri: `${publicSkillPrefix}${identity.commit}/${uri.slice("skill://".length)}`,
    name: frontmatter.name,
    description: frontmatter.description,
    invocation: frontmatter["disable-model-invocation"] === true ? "explicit" as const : "automatic" as const,
    digest: resources.find(file => file.uri === uri)!.digest,
  }));
}

export async function readPublicSkillFile(bucket: R2Bucket, requested: string) {
  const path = requested.slice(publicSkillPrefix.length);
  const match = /^([a-f0-9]{40})\/(.+)$/.exec(path);
  if (!requested.startsWith(publicSkillPrefix) || !match) throw new ReleaseError("Invalid public skill URI", 400);
  const uri = canonicalUri(`skill://${match[2]}`);
  // Completed releases can be staged; only the current release is public here.
  const snapshot = await readSnapshot(bucket);
  if (snapshot.identity.commit !== match[1]) throw new ReleaseError("Public release is not current", 404);
  const file = await readResource(bucket, snapshot, uri);
  return { uri: requested, mimeType: String(file.mimeType),
    ...(typeof file.text === "string" ? { text: file.text } : { blob: String(file.blob) }) };
}
