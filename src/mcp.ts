import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { connect } from "./client.ts"
import { profileNameSchema, profileOverlaySchema } from "./schemas.ts"
import { roles, tiers } from "./types.ts"

const client = await connect()
const server = new McpServer({ name: "model-router", version: "0.1.0" }, { instructions: "Quota-aware subagent routing status, recommendations, and routing profile management. Native subagent dispatch automatically enforces routing; recommendations do not reserve capacity or grant spending authority." })
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] })
server.registerTool("get_workflow", {
  description: "Read a local session workflow with logical tasks, actual model spans, nullable usage and explicit contribution assessments, or export Mermaid. Labels/notes and credentials are never included. No contribution percentage or remote export.",
  inputSchema: { sessionID: z.string().regex(/^[A-Za-z0-9_.:-]+$/).max(200), format: z.enum(["json", "mermaid"]).default("json") }, annotations: { readOnlyHint: true },
}, async ({ sessionID, format }) => result(await client.call("/workflow/read", { sessionID, format })))
server.registerTool("list_workflows", { description: "List recent local workflow session IDs and timestamps, without labels, notes, paths or credentials.", inputSchema: { limit: z.number().int().min(1).max(100).default(20) }, annotations: { readOnlyHint: true } }, async ({ limit }) => result(await client.call("/workflow/list", { limit })))
server.registerTool("get_model_status", { description: "Inspect router health, safeguards, reservations and recent routing decisions. Read-only.", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => result(await client.call("/status")))
server.registerTool("recommend_model", {
  description: "Rank model/account candidates without reserving or dispatching. Quotas may be refreshed through the existing collector's cooldown-controlled API.",
  inputSchema: { role: z.enum(roles), tier: z.enum(tiers).default("DEFAULT"), importance: z.enum(["low", "normal", "high", "critical"]).default("normal"), directory: z.string(), inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().positive().optional(), originModel: z.string().optional(), profile: profileNameSchema.optional() },
  annotations: { readOnlyHint: true },
}, async ({ directory, role, tier, importance, inputTokens, outputTokens, originModel, profile }) => result(await client.call("/recommend", { task: { directory, role, tier, importance, inputTokens, outputTokens, originModel, profile, parentAgent: "build", parentSessionID: "ses_recommendation", modalities: ["text"] } })))
server.registerTool("list_profiles", {
  description: "List available routing profiles and which profile is currently the active default.",
  inputSchema: {}, annotations: { readOnlyHint: true },
}, async () => result(await client.call("/profiles")))
server.registerTool("get_profile", {
  description: "Read a routing profile's sparse overlay JSON.",
  inputSchema: { name: profileNameSchema }, annotations: { readOnlyHint: true },
}, async ({ name }) => result(await client.call("/profiles/get", { name })))
server.registerTool("validate_profile", {
  description: "Validate a routing profile against the base policy (alias resolution, role coverage, and catalog availability).",
  inputSchema: { name: profileNameSchema }, annotations: { readOnlyHint: true },
}, async ({ name }) => result(await client.call("/profiles/validate", { name })))
server.registerTool("set_default_profile", {
  description: "Set the global default routing profile (validates before activating) or pass null to revert to the base policy.",
  inputSchema: { name: profileNameSchema.nullable() },
}, async ({ name }) => result(await client.call("/profiles/default", { name })))
server.registerTool("create_profile", {
  description: "Create a new routing profile overlay in the live profiles directory. Does not validate alias resolution until validate_profile or set_default_profile.",
  inputSchema: { name: profileNameSchema, overlay: profileOverlaySchema },
}, async ({ name, overlay }) => result(await client.call("/profiles/create", { name, overlay })))
server.registerTool("update_profile", {
  description: "Merge a partial overlay into an existing routing profile and save it to the live profiles directory.",
  inputSchema: { name: profileNameSchema, overlay: profileOverlaySchema },
}, async ({ name, overlay }) => result(await client.call("/profiles/update", { name, overlay })))
server.registerTool("delete_profile", {
  description: "Delete a non-active routing profile from the live profiles directory.",
  inputSchema: { name: profileNameSchema },
}, async ({ name }) => result(await client.call("/profiles/delete", { name })))
server.registerTool("reload_policy", {
  description: "Re-read policy.json, config.json, and all profiles from disk and rebuild the merged policy cache.",
  inputSchema: {},
}, async () => result(await client.call("/reload", {})))
await server.connect(new StdioServerTransport())
