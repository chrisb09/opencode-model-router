import { homedir } from "node:os"
import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { z } from "zod"
import defaults from "../config/policy.json"
import { roles, type Policy } from "./types.ts"

export const paths = (home = homedir()) => ({
  config: join(home, ".config/opencode-model-router/config.json"),
  token: join(home, ".config/opencode-model-router/service-token"),
  profiles: join(home, ".config/opencode-model-router/profiles"),
  state: join(home, ".local/share/opencode-model-router"),
  database: join(home, ".local/share/opencode-model-router/router.db"),
})
export const repoProfilesDir = () => join(import.meta.dir, "../config/profiles")
const settingsSchema = z.object({
  url: z.string().url().default("http://127.0.0.1:7695"),
  collectorUrl: z.string().url().default("https://usage.christian-f-brinkmann.de"),
  collectorAuthorizationFile: z.string().optional(),
  policyFile: z.string().optional(),
  defaultProfile: z.string().min(1).nullable().optional(),
  enabled: z.boolean().default(true),
  /** Temporary operator-only mode for concurrency measurement. Never leave enabled. */
  testMode: z.boolean().optional(),
  workflow: z.object({ enabled: z.boolean().default(true), captureLabels: z.boolean().default(true) }).strict().optional(),
  credentialBindings: z.array(z.object({ providerID: z.string(), credentialID: z.string(), accountKey: z.string(), credentialFingerprint: z.string().optional(), integrationID: z.string().optional(), workspaceID: z.string().optional() }).strict()).optional(),
}).strict()
export type Settings = z.infer<typeof settingsSchema>
export const defaultPolicy = (): Policy => structuredClone(defaults) as Policy
export async function settings(file = paths().config): Promise<Settings> {
  return settingsSchema.parse(JSON.parse(await readFile(file, "utf8")))
}
export async function loadPolicy(file?: string): Promise<Policy> {
  const p = file ? JSON.parse(await readFile(file, "utf8")) : defaultPolicy()
  // Validate the complete user policy rather than silently accepting misspelled
  // safeguards. Role/tier arrays are validated when expanding candidates too.
  const nonnegative = z.number().finite().nonnegative()
  const tierMap = <T extends z.ZodTypeAny>(v: T) => z.object({ LOW: v, DEFAULT: v, HARD: v, EXCEPTIONAL: v }).strict()
  const preference = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)])
  // The critic-family bonus (100_000) must dominate any rank penalty (1_000 per
  // rank); bounding the list keeps that invariant for custom policies.
  const roleMap = Object.fromEntries(roles.map(r => [r, tierMap(z.array(preference).min(1).max(64))]))
  return z.object({
    version: z.literal(1), aliases: z.record(z.string(), z.string().min(1)), roles: z.object(roleMap).strict(),
    fallbacks: tierMap(z.array(preference).max(64)), criticPreferences: z.record(z.string(), z.enum(["gemini", "deepseek", "sol", "kimi", "opus", "glm", "mistral", "unknown"])),
    outputTokens: tierMap(z.number().int().positive()),
    steps: z.object({ default: z.number().int().positive().max(100), extended: z.number().int().positive().max(100) }).strict()
      .refine(v => v.extended >= v.default, "Extended native step budget must be at least the default"),
    maxRequestsPerExecution: z.number().int().positive().max(500),
    queueTimeoutMs: z.number().int().nonnegative().max(60_000),
    quota: z.object({ maxAgeMs: z.number().int().positive(), hardReservePp: nonnegative.max(100),
      softReservePp: z.record(z.string(), nonnegative.max(100)), estimatedRequestPp: z.record(z.string(), nonnegative.positive().max(100)),
      unmeasuredRequestPp: z.record(z.string(), nonnegative.max(100)).optional(),
      mistralBudgetUsd: z.record(z.string(), nonnegative.positive()).optional(),
      maxConcurrentPerAccount: z.record(z.string(), z.number().int().positive().max(64)),
      maxConcurrentTotal: z.number().int().positive().max(128).optional() }).strict(),
    allowPaid: z.boolean(), allowKimi: z.boolean(), maxTaskUsd: nonnegative, totalBudgetUsd: nonnegative,
  }).strict().parse(p) as Policy
}
export function assertLocalUrl(url: string): URL {
  const u = new URL(url)
  if (u.protocol !== "http:" || u.hostname !== "127.0.0.1" || u.username || u.password || u.pathname !== "/") throw new Error("Router URL must be http://127.0.0.1:<port>")
  return u
}
