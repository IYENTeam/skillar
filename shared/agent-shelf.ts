import { z } from "zod";
import { mcpConnectionIdSchema } from "./mcp-auth.js";
import { privateSkillDigestSchema, privateSkillIdSchema } from "./private-skills.js";

export const agentShelfPath = "/api/mcp/skill-shelf";
export const shelfSaveSchema = z.strictObject({ skillId: privateSkillIdSchema });
export const assignmentKeySchema = shelfSaveSchema.extend({ connectionId: mcpConnectionIdSchema });
export const assignmentSchema = assignmentKeySchema.extend({ digest: privateSkillDigestSchema });
export const agentShelfSchema = z.strictObject({
  skills: z.array(shelfSaveSchema), assignments: z.array(assignmentSchema),
});
export const shelfMutationSchema = z.strictObject({ ok: z.literal(true) });
