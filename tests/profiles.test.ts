import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { defaultPolicy } from "../src/config.ts"
import { Ledger } from "../src/ledger.ts"
import { RouterClient } from "../src/client.ts"
import { RouterService } from "../src/service.ts"
import { mergeProfile, ProfileStore, validateProfile } from "../src/profiles.ts"
import { accounts, bindings, models, now, snapshot, task } from "./fixtures.ts"

const dirs: string[] = []
const open: Ledger[] = []
afterEach(() => {
  open.splice(0).forEach(l => l.close())
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})

function tempDirs() {
  const root = mkdtempSync(join(tmpdir(), "router-profiles-"))
  dirs.push(root)
  const live = join(root, "live")
  const repo = join(root, "repo")
  const configFile = join(root, "config.json")
  writeFileSync(configFile, JSON.stringify({ url: "http://127.0.0.1:7695", collectorUrl: "https://quota.example.com", enabled: true }, null, 2))
  return { root, live, repo, configFile }
}

function fixture(defaultProfile: string | null = null) {
  const d = tempDirs()
  const ledger = new Ledger(":memory:"); open.push(ledger)
  const config = { url: "http://127.0.0.1:7695", collectorUrl: "https://quota.example.com", enabled: true, defaultProfile } as any
  const service = new RouterService(config, defaultPolicy(), ledger, "test-token", (async () => Response.json(snapshot())) as unknown as typeof fetch, fetch, {
    configFile: d.configFile, liveProfilesDir: d.live, repoProfilesDir: d.repo,
  })
  const client = new RouterClient(config, "test-token", ((u: any, init: any) => service.fetch(new Request(u, init))) as typeof fetch)
  return { ...d, ledger, service, client }
}

describe("routing profiles", () => {
  test("mergeProfile overrides aliases, per-tier roles, gates, and soft reserves without touching operational fields", () => {
    const base = defaultPolicy()
    const merged = mergeProfile(base, {
      name: "custom",
      aliases: { "sol-high": "openai/gpt-6.1-sol#medium", "extra": "mistral-vibe/zai-glm-5-3#max" },
      roles: { general: { HARD: ["extra"] } },
      allowPaid: true,
      quota: { softReservePp: { openai: 12 } },
    })
    expect(merged.aliases["sol-high"]).toBe("openai/gpt-6.1-sol#medium")
    expect(merged.aliases["extra"]).toBe("mistral-vibe/zai-glm-5-3#max")
    expect(merged.aliases["deepseek"]).toBe(base.aliases["deepseek"])
    expect(merged.roles.general.HARD).toEqual(["extra"])
    expect(merged.roles.general.DEFAULT).toEqual(base.roles.general.DEFAULT)
    expect(merged.allowPaid).toBe(true)
    expect(merged.allowKimi).toBe(base.allowKimi)
    expect(merged.quota.softReservePp.openai).toBe(12)
    expect(merged.quota.softReservePp.antigravity).toBe(base.quota.softReservePp.antigravity)
    expect(merged.quota.hardReservePp).toBe(base.quota.hardReservePp)
    expect(merged.steps).toEqual(base.steps)
  })

  test("validateProfile catches broken alias references and invalid model strings", () => {
    const base = defaultPolicy()
    const badAlias = validateProfile(base, { name: "bad", roles: { general: { HARD: ["nonexistent-alias"] } } })
    expect(badAlias.valid).toBe(false)
    expect(badAlias.errors[0]).toContain("nonexistent-alias")

    const badRef = validateProfile(base, { name: "badref", aliases: { broken: "not-a-model-ref" } })
    expect(badRef.valid).toBe(false)
    expect(badRef.errors[0]).toContain("broken")

    const good = validateProfile(base, { name: "good", roles: { general: { HARD: ["deepseek-1017"] } } }, models())
    expect(good.valid).toBe(true)
    expect(good.errors).toHaveLength(0)
  })

  test("ProfileStore respects live > repo precedence and pure-write create/update/delete", async () => {
    const d = tempDirs()
    const store = new ProfileStore(d.live, d.repo)
    await store.create("draft", { description: "unvalidated", roles: { general: { HARD: ["missing-alias"] } } })
    await store.reload()
    expect(store.get("draft").source).toBe("live")

    // Repo profile is visible and shadowed by live profile of the same name
    const fs = await import("node:fs/promises")
    await fs.mkdir(d.repo, { recursive: true })
    await fs.writeFile(join(d.repo, "shared.json"), JSON.stringify({ name: "shared", description: "from repo", allowPaid: false }))
    await store.reload()
    expect(store.get("shared").source).toBe("repo")
    await store.update("shared", { allowPaid: true })
    expect(store.get("shared").source).toBe("live")
    expect(store.get("shared").overlay.allowPaid).toBe(true)
    expect(store.get("shared").overlay.description).toBe("from repo")

    // Cannot delete active default or missing profile
    await expect(store.delete("draft", "draft")).rejects.toThrow("Cannot delete active default")
    await store.delete("draft", null)
    expect(() => store.get("draft")).toThrow("Profile 'draft' not found. Available: shared")
  })

  test("service endpoints manage profiles, validate on set_default_profile, and route per-session profile", async () => {
    const { client, configFile } = fixture()
    await client.call("/registry", { directory: "/test", models: models(), bindings: bindings() })

    // Create an unvalidated profile with a broken alias -> allowed at write time
    await client.call("/profiles/create", { name: "wip", overlay: { roles: { general: { HARD: ["does-not-exist"] } } } })
    const invalid = await client.call("/profiles/validate", { name: "wip" })
    expect(invalid.valid).toBe(false)
    await expect(client.call("/profiles/default", { name: "wip" })).rejects.toThrow("failed validation")

    // Fix it and set as default
    await client.call("/profiles/update", { name: "wip", overlay: { description: "paid opus at HARD", allowPaid: true, roles: { general: { HARD: ["opus"] } } } })
    const valid = await client.call("/profiles/validate", { name: "wip" })
    expect(valid.valid).toBe(true)
    const def = await client.call("/profiles/default", { name: "wip" })
    expect(def.defaultProfile).toBe("wip")

    // Verify config.json persisted defaultProfile
    const savedConfig = JSON.parse(await Bun.file(configFile).text())
    expect(savedConfig.defaultProfile).toBe("wip")

    // Default profile routes general/HARD to opus
    const recDefault = await client.call("/recommend", { task: task({ role: "general", tier: "HARD" }) })
    expect(recDefault.candidates[0].model).toBe(defaultPolicy().aliases.opus)
    expect(recDefault.candidates[0].rejected).toHaveLength(0)

    // Create a second profile and pin it per-request via task.profile
    await client.call("/profiles/create", { name: "cheap", overlay: { allowPaid: false, roles: { general: { HARD: ["deepseek-1017"] } } } })
    const recPinned = await client.call("/recommend", { task: task({ role: "general", tier: "HARD", profile: "cheap" }) })
    expect(recPinned.candidates[0].model).toBe(defaultPolicy().aliases["deepseek-1017"])

    // Missing profile hard-fails with available list
    await expect(client.call("/recommend", { task: task({ profile: "ghost" }) })).rejects.toThrow("Profile 'ghost' not found. Available: cheap, wip")

    // Revert default to null and delete wip
    await client.call("/profiles/default", { name: null })
    await client.call("/profiles/delete", { name: "wip" })
    const listed = await client.call("/profiles")
    expect(listed.defaultProfile).toBeNull()
    expect(listed.profiles.map((p: any) => p.name)).toEqual(["cheap"])
  })

  test("POST /reload picks up manual profile edits from disk", async () => {
    const { client, live } = fixture()
    await client.call("/registry", { directory: "/test", models: models(), bindings: bindings() })
    const fs = await import("node:fs/promises")
    await fs.mkdir(live, { recursive: true })
    await fs.writeFile(join(live, "manual.json"), JSON.stringify({ name: "manual", description: "hand-edited" }))
    const reloaded = await client.call("/reload", {})
    expect(reloaded.profiles.some((p: any) => p.name === "manual")).toBe(true)
    const got = await client.call("/profiles/get", { name: "manual" })
    expect(got.overlay.description).toBe("hand-edited")
  })

  test("built-in acp repo profile validates and routes all roles/tiers via guarded native fallbacks", async () => {
    const { recommend } = await import("../src/policy.ts")
    const { roles, tiers } = await import("../src/types.ts")
    const { repoProfilesDir } = await import("../src/config.ts")
    const store = new ProfileStore(join(tempDirs().root, "empty-live"), repoProfilesDir())
    await store.reload()
    const base = defaultPolicy()
    const merged = store.resolve(base, "acp")
    const acpModels = [
      ...models().filter(m => ["opencode-go", "openai", "oneprovider"].includes(m.providerID)),
      ...["zai-glm-5-3", "zai-glm-5-3-flash", "deepseek-v4-1-flash-1017"].map(id => ({
        providerID: "acp-vibe", id, modelID: `vibe::${id}`, package: "aisdk:acp", enabled: true,
        limit: { context: 0, output: 32000 },
        variants: [{ id: "low" }, { id: "high" }, { id: "max" }],
        capabilities: { tools: false, input: ["text"], output: ["text"] }, cost: [],
      })),
      {
        providerID: "acp-antigravity", id: "gemini-4-hydrogen", modelID: "antigravity::gemini-4-hydrogen",
        package: "aisdk:acp", enabled: true, limit: { context: 0, output: 32000 },
        variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
        capabilities: { tools: false, input: ["text"], output: ["text"] }, cost: [],
      },
    ]
    const nativeAccounts = accounts().filter(a => ["opencode-go", "openai", "oneprovider"].includes(a.providerID))
    for (const role of roles) {
      for (const tier of tiers) {
        const res = recommend(merged, task({
          role, tier,
          modalities: role === "media" ? ["text", "video"] : ["text"],
          ...(role === "critic" ? { originModel: "openai/gpt-6.1-sol#high" } : {}),
        }), acpModels, nativeAccounts, now)
        const selected = res.candidates.find(c => !c.rejected.length)
        expect(selected, `${role}/${tier}`).toBeDefined()
        expect(selected!.ref.providerID.startsWith("acp-")).toBe(false)
      }
    }
  })
})
