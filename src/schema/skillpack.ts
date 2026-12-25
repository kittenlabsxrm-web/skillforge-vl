import { z } from "zod";

export const SelectorKindSchema = z.enum([
  "data-testid",
  "role",
  "label",
  "placeholder",
  "id",
  "text",
  "css",
  "xpath",
]);

export type SelectorKind = z.infer<typeof SelectorKindSchema>;

export const SelectorCandidateSchema = z.object({
  kind: SelectorKindSchema,
  value: z.string().min(1),
  score: z.number().min(0).max(1),
  roleName: z.string().optional(),
  accessibleName: z.string().optional(),
});

export type SelectorCandidate = z.infer<typeof SelectorCandidateSchema>;

export const BoundingBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});

export type BoundingBox = z.infer<typeof BoundingBoxSchema>;

export const DomElementSnapshotSchema = z.object({
  tag: z.string().min(1),
  role: z.string().optional(),
  accessibleName: z.string().optional(),
  textPreview: z.string().optional(),
  attributes: z.record(z.string(), z.string()),
  boundingBox: BoundingBoxSchema,
  inShadowDom: z.boolean().default(false),
  selectors: z.array(SelectorCandidateSchema).min(1),
});

export type DomElementSnapshot = z.infer<typeof DomElementSnapshotSchema>;

export const InteractionTypeSchema = z.enum(["click", "change", "submit", "navigate"]);

export type InteractionType = z.infer<typeof InteractionTypeSchema>;

export const CapturedInteractionSchema = z.object({
  stepIndex: z.number().int().positive(),
  timestampIso: z.string(),
  elapsedMs: z.number().nonnegative(),
  type: InteractionTypeSchema,
  pageUrl: z.string(),
  pageTitle: z.string(),
  inputValue: z.string().optional(),
  inputRedacted: z.boolean().default(false),
  beforeFrame: z.string().optional(),
  afterFrame: z.string().optional(),
  element: DomElementSnapshotSchema.optional(),
});

export type CapturedInteraction = z.infer<typeof CapturedInteractionSchema>;

export const RedactedNetworkEventSchema = z.object({
  requestId: z.string().min(1),
  timestampIso: z.string(),
  elapsedMs: z.number().nonnegative(),
  resourceType: z.string(),
  method: z.string(),
  url: z.string(),
  status: z.number().int().optional(),
  durationMs: z.number().nonnegative().optional(),
  requestHeaders: z.record(z.string(), z.string()),
  responseHeaders: z.record(z.string(), z.string()),
  requestBodyRedacted: z.unknown().optional(),
  requestBodySchema: z.unknown().optional(),
  responseBodyRedacted: z.unknown().optional(),
  responseBodySchema: z.unknown().optional(),
  redactedFieldCount: z.number().int().nonnegative(),
  relatedStepIndex: z.number().int().positive().optional(),
});

export type RedactedNetworkEvent = z.infer<typeof RedactedNetworkEventSchema>;

export const SkillPackManifestSchema = z.object({
  version: z.literal("1.0"),
  packId: z.string().min(1),
  createdAtIso: z.string(),
  startUrl: z.string(),
  viewport: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  browserChannel: z.string(),
  interactionCount: z.number().int().nonnegative(),
  networkEventCount: z.number().int().nonnegative(),
  frameCount: z.number().int().nonnegative(),
  totalRedactedFields: z.number().int().nonnegative(),
  files: z.object({
    interactions: z.string(),
    network: z.string(),
    framesDir: z.string(),
  }),
});

export type SkillPackManifest = z.infer<typeof SkillPackManifestSchema>;

export interface LoadedSkillPack {
  dir: string;
  manifest: SkillPackManifest;
  interactions: CapturedInteraction[];
  network: RedactedNetworkEvent[];
}
