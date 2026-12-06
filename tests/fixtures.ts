import { defaultPolicy } from "../src/config.ts"
import { parseModel } from "../src/policy.ts"
import type { Account, CatalogModel, Task } from "../src/types.ts"
import type { Binding, CollectorSnapshot } from "../src/collector.ts"
import { credentialFingerprint } from "../src/identity.ts"

export const now = Date.now()
export const task = (patch: Partial<Task> = {}): Task => ({ role: "explore", tier: "DEFAULT", importance: "normal", parentAgent: "build", parentSessionID: "ses_parent", directory: "/test", inputTokens: 1000, modalities: ["text"], ...patch })
export const models = (): CatalogModel[] => [...new Set(Object.values(defaultPolicy().aliases).map(s => s.split("#")[0]))].map(name => {
  const ref = parseModel(name)
  const input = ref.providerID === "mistral-vibe" ? (ref.id === "zai-glm-5-3-flash" ? ["text", "image", "video", "pdf"] : ["text"])
    : ref.providerID === "openai" || ref.providerID === "oneprovider" ? ["text", "image", "pdf"]
    : ref.providerID === "opencode-go" && (ref.id === "kimi-k3.1-pro" || ref.id === "glm-5.3-flash") ? ["text", "image", "video"]
    : ["text", "image"]
  return { ...ref, enabled: true, limit: ref.providerID === "openai" ? { context: 628000, input: 500000, output: 128000 } : { context: 1000000, output: 65536 },
    variants: (ref.providerID === "oneprovider" ? [] : ["low", "medium", "high", "max", "xhigh"]).map(id => ({ id })), capabilities: { tools: true, input, output: ["text"] }, cost: [] }
})
export const jwt = (account = "test-account") => `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.test-signature`
export const bindings = (secret?: string): Binding[] => [
  { providerID: "antigravity", credentialID: "cred_a", label: "a@example.com", accountKey: "google:a@example.com", method: "oauth" },
  { providerID: "antigravity", credentialID: "cred_b", label: "b@example.com", accountKey: "google:b@example.com", method: "oauth" },
  { providerID: "opencode-go", credentialID: "cred_go", label: "Go", accountKey: "opencode-go:default", method: "key" },
  { providerID: "openai", credentialID: "cred_sol", label: "Codex", accountKey: "codex:default", method: "oauth" },
  { providerID: "oneprovider", credentialID: "cred_opus", label: "OneProvider", accountKey: "oneprovider:default", method: "key" },
  { providerID: "mistral-vibe", credentialID: "cred_mistral", label: "Mistral Code", accountKey: "mistral-code:default", method: "key" },
].map(b => ({ ...b, ...(secret ? { credentialFingerprint: credentialFingerprint(b.providerID, b.providerID === "openai" ? { type: "oauth", access: jwt() } : { type: "key", key: "test-go-key" }, secret) } : {}) }))
const windowKeys = (providerID: string) => providerID === "antigravity" ? ["gemini-5h", "gemini-weekly"] : providerID === "openai" ? ["codex-5h", "codex-weekly"] : providerID === "opencode-go" ? ["opencode-go-5h", "opencode-go-weekly", "opencode-go-monthly"] : providerID === "mistral-vibe" ? ["mistral-code"] : ["oneprovider"]
/** Published window durations (ms), mirroring the collector's windowSec field. */
export const windowSec = (key: string) => key.endsWith("-5h") ? 18000 : key.endsWith("-weekly") ? 604800 : 2592000
export const accounts = (): Account[] => bindings().map(b => ({ key: b.accountKey, providerID: b.providerID, credentialID: b.credentialID, label: b.label, active: true, error: null,
  windows: windowKeys(b.providerID).map(key => ({ key, checkedAt: now, remainingPct: 90, resetAt: new Date(now + 86400000).toISOString(), source: "provider" as const, durationMs: key === "oneprovider" ? undefined : windowSec(key) * 1000 })) }))
export const snapshot = (): CollectorSnapshot => ({ serverTime: new Date(now).toISOString(), accounts: accounts().map(a => ({ accountKey: a.key, active: true, lastSuccessAt: new Date(now).toISOString(), lastError: null, quotas: a.windows.map(w => ({ key: w.key, remaining: w.remainingPct! / 100, resetAt: w.resetAt, ...(w.durationMs ? { windowSec: w.durationMs / 1000 } : {}), raw: { usedPercent: 10, usedMicroCents: 10, limitMicroCents: 100 } })) })) })
