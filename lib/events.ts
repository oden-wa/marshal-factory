import { z } from "zod";
import { assessmentInputSchema } from "./assessment";
import { evidenceShape } from "./evidence";
import { screenshotShape } from "./screenshots";

export const usageSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  model: z.string(),
});
export type Usage = z.infer<typeof usageSchema>;

export const STAGES = [
  "queued",
  "triage",
  "investigating",
  "implementing",
  "verifying",
  "pr",
  "waiting",
  "merged",
  "failed",
] as const;
export const stageSchema = z.enum(STAGES);
export type Stage = z.infer<typeof stageSchema>;

/** What a factory thread passes to `report_stage`; the hook re-parses the same shape from tool_input. */
export const stageReportShape = {
  stage: stageSchema.describe("The stage the run just entered."),
  summary: z
    .string()
    .min(1)
    .max(500)
    .describe("One or two sentences on what happened. For failed, the reason."),
  prUrl: z.url().optional().describe("Required for stage pr: the pull request URL."),
  question: z
    .string()
    .min(1)
    .max(2000)
    .optional()
    .describe("Required for stage waiting: the concrete question the human must answer."),
  assessment: assessmentInputSchema.optional().describe("Stage pr only: your merge assessment, as the factory playbook describes."),
};
export const stageReportSchema = z
  .object(stageReportShape)
  .refine((r) => r.stage !== "pr" || r.prUrl, { message: "stage pr needs prUrl", path: ["prUrl"] })
  .refine((r) => r.stage === "pr" || !r.assessment, { message: "only stage pr takes an assessment", path: ["assessment"] })
  .refine((r) => r.stage !== "waiting" || r.question, {
    message: "stage waiting needs question",
    path: ["question"],
  });
export type StageReport = z.infer<typeof stageReportSchema>;

const base = {
  eventId: z.string().min(1),
  sessionId: z.string().min(1),
  at: z.number().int().nonnegative(),
  /** The main session transcript; recorded so usage can be rebuilt when no Stop hook ever fires. */
  transcriptPath: z.string().optional(),
};

export const eventSchema = z.discriminatedUnion("kind", [
  z.object({
    ...base,
    kind: z.literal("session_start"),
    cwd: z.string(),
    branch: z.string().optional(),
    repo: z.string().optional(),
    source: z.enum(["startup", "resume", "compact"]).optional(),
    t3ThreadId: z.string().optional(),
    title: z.string().optional(),
    model: z.string().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("agent_start"),
    toolUseId: z.string().min(1),
    subagentType: z.string(),
    description: z.string(),
    model: z.string().optional(),
    parentAgentId: z.string().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("agent_launched"),
    toolUseId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  z.object({
    ...base,
    kind: z.literal("agent_stop"),
    agentId: z.string().min(1),
    status: z.enum(["completed", "failed"]),
    usage: usageSchema,
    model: z.string().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("turn_stop"),
    usage: usageSchema,
    lastMessage: z.string().max(500).optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("stage"),
    ...stageReportShape,
    jobKey: z.string().optional(),
    issueKey: z.undefined({ error: "issueKey was renamed to jobKey" }).optional(),
    /** The branch the reporting thread was on; absent on events the runner posts itself. */
    branch: z.string().optional(),
    /** The commit the reporting thread had checked out, read by the reporter and never by the agent. */
    headSha: z.string().optional(),
    /** Set by the runner when a human answered a waiting question and the run resumes. */
    answer: z.string().max(4000).optional(),
  }),
  z.object({
    ...base,
    // A mid-turn snapshot of the main session's usage, so spend is known before the turn ends.
    kind: z.literal("usage"),
    usage: usageSchema,
    /** Subagents of the session with their usage so far, so running ones count before SubagentStop. */
    agents: z
      .array(z.object({ agentId: z.string().min(1), toolUseId: z.string().optional(), usage: usageSchema }))
      .optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("session_end"),
    reason: z.string().optional(),
  }),
  z.object({
    ...base,
    // The checks run at one commit, by factory-verify or by the runner; see lib/evidence.ts.
    kind: z.literal("evidence"),
    ...evidenceShape,
  }),
  z.object({
    ...base,
    // One image a pr report's assessment attached; see lib/screenshots.ts.
    kind: z.literal("screenshot"),
    ...screenshotShape,
  }),
]);
export type FactoryEvent = z.infer<typeof eventSchema>;
export type EventKind = FactoryEvent["kind"];

export const MAX_BATCH = 100;

export const ingestBodySchema = z
  .union([eventSchema, z.array(eventSchema).min(1).max(MAX_BATCH)])
  .transform((body) => (Array.isArray(body) ? body : [body]));
