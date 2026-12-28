import { z } from "zod";
import {
  privateSkillCatalogSchema, privateSkillManifestSchema, privateSkillResourceSchema,
  privateSkillVersionSchema, privateSkillSearchResultSchema, PRIVATE_SKILL_MAX_URI_LENGTH,
} from "../../../shared/private-skills.ts";
import { privatePackLoadSchema, privatePackPhases, privatePackSelectionSchema } from "../../../shared/private-packs.ts";
import { searchEntrySchema } from "../private-skills/contracts.ts";

/** Matches Local's search tool input, without altering the P10 transport. */
const listedSearchFields = z.object({
  current_task: z.string().trim().min(1).max(1024).optional().describe("What you are doing and why, including relevant code and environment. Do not include secrets or conversation history."),
  next_action: z.string().trim().min(1).max(1024).optional().describe("The concrete action you will take next. Do not include secrets or conversation history."),
  mode: z.enum(["discovery", "automatic", "explicit"]).default("discovery"),
  limit: z.number().int().min(1).max(50).default(5),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
});
const discoveryRef = z.strictObject({ uri: z.string().min(1).max(PRIVATE_SKILL_MAX_URI_LENGTH), digest: z.string().min(1) });
const discoverySchema = z.strictObject({
  version: z.literal(1),
  axes: z.array(z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), required: z.array(discoveryRef).max(8) })).max(12),
  read_plan: z.array(z.strictObject({ step_id: z.string(), before_action: z.string().min(1).max(160), required: z.array(discoveryRef).max(64),
    pack: privatePackSelectionSchema.optional(), phase: z.enum(privatePackPhases).optional(),
    pack_rules: z.array(discoveryRef.extend({
      selection: z.enum(["required", "when_applicable", "when_requested"]), when: z.string().min(1).max(2048),
      before_task_action: z.string().min(1).max(160).optional(),
    })).min(1).max(64).optional(),
  })).max(30),
});
const recommendationReason = z.string().trim().min(1).max(240);
const discoveryRecommendationSchema = z.discriminatedUnion("kind", [
  discoveryRef.extend({ kind: z.literal("skill"), invocation: z.enum(["automatic", "explicit"]), reason: recommendationReason }),
  z.strictObject({ kind: z.literal("pack"), packs: z.array(discoveryRef).min(1).max(8), reason: recommendationReason }),
  z.strictObject({ kind: z.literal("set"), packs: z.array(discoveryRef).min(1).max(8).optional(),
    skills: z.array(discoveryRef.extend({ invocation: z.enum(["automatic", "explicit"]) })).min(1).max(96), reason: recommendationReason }),
]);
/** `query` stays accepted but unlisted until the cutoff; it is dropped when both context fields arrive. */
export const mcpSearchSchema = z.preprocess(
  value => {
    const input = value as Record<string, unknown> | null;
    if (input?.current_task === undefined || input.next_action === undefined) return value;
    const { query: _query, ...rest } = input;
    return rest;
  },
  z.strictObject({ ...listedSearchFields.shape, query: z.string().max(2048).optional() }).refine(
    ({ current_task, next_action }) => (current_task === undefined) === (next_action === undefined),
    "Send current_task and next_action together."),
).readonly();
/** Validates like mcpSearchSchema while tools/list shows only the listed fields. */
export const mcpSearchToolSchema = {
  "~standard": {
    ...mcpSearchSchema["~standard"],
    jsonSchema: {
      input: () => z.toJSONSchema(listedSearchFields, { target: "draft-2020-12", io: "input" }),
      output: () => z.toJSONSchema(listedSearchFields, { target: "draft-2020-12", io: "output" }),
    },
  },
};
export const mcpSearchResultSchema = privateSkillSearchResultSchema.unwrap().extend({
  candidates: z.array(privateSkillSearchResultSchema.unwrap().shape.candidates.unwrap().element.unwrap().extend({
    reason: z.string().min(1).max(240).optional(),
  }).readonly()).max(50).readonly(),
  total: z.number().int().nonnegative().safe(),
  discovery: discoverySchema.optional(),
  discoveryRecommendation: discoveryRecommendationSchema.optional(),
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
