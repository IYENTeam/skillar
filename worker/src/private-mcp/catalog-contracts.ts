import { z } from "zod";

function legacyQueryError(issue: { code: string; keys?: readonly string[] }) {
  if (issue.code === "unrecognized_keys" && issue.keys?.includes("query")) {
    return "Remove query and send current_task and next_action together.";
  }
}
import {
  privateSkillCatalogSchema, privateSkillManifestSchema, privateSkillResourceSchema,
  privateSkillVersionSchema, privateSkillSearchResultSchema, PRIVATE_SKILL_MAX_URI_LENGTH,
} from "../../../shared/private-skills.ts";
import { privatePackLoadSchema } from "../../../shared/private-packs.ts";
import { searchEntrySchema } from "../private-skills/contracts.ts";

/** Matches Local's search tool input, without altering the P10 transport. */
export const mcpSearchSchema = z.strictObject({
  current_task: z.string().trim().min(1).max(1024).describe("What you are doing and why, including relevant code and environment. Do not include secrets or conversation history."),
  next_action: z.string().trim().min(1).max(1024).describe("The concrete action you will take next. Do not include secrets or conversation history."),
  mode: z.enum(["discovery", "automatic", "explicit"]).default("discovery"),
  limit: z.number().int().min(1).max(50).default(5),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
}, { error: legacyQueryError }).readonly();
export const mcpSearchResultSchema = privateSkillSearchResultSchema.unwrap().extend({
  candidates: z.array(privateSkillSearchResultSchema.unwrap().shape.candidates.unwrap().element.unwrap().extend({
    reason: z.string().min(1).max(240).optional(),
  }).readonly()).max(50).readonly(),
  total: z.number().int().nonnegative().safe(),
  packRecommendation: privatePackLoadSchema.unwrap().extend({
    kind: z.literal("pack"), reason: z.string().trim().min(1).max(240),
  }).optional(),
}).readonly();
export const mcpCatalogVersionSchema = privateSkillVersionSchema.unwrap().extend({
  current: z.boolean(),
  entry: searchEntrySchema,
  manifest: privateSkillManifestSchema,
  resources: z.array(privateSkillResourceSchema.unwrap().extend({
    uri: z.string().min(1).max(PRIVATE_SKILL_MAX_URI_LENGTH),
  }).readonly()).readonly(),
}).readonly();
export const mcpCatalogSchema = z.strictObject({
  revision: privateSkillCatalogSchema.unwrap().shape.revision,
  skills: z.array(privateSkillCatalogSchema.unwrap().shape.skills.unwrap().element.unwrap().extend({
    versions: z.array(mcpCatalogVersionSchema).readonly(),
  }).readonly()).readonly(),
}).readonly();
export type McpCatalog = z.infer<typeof mcpCatalogSchema>;
export type McpSearchResult = z.infer<typeof mcpSearchResultSchema>;
