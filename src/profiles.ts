import { access, chmod, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseModel } from "./policy.ts"
import { profileNameSchema, profileOverlaySchema } from "./schemas.ts"
import { roles, tiers, type CatalogModel, type Policy, type ProfileInfo, type ProfileOverlay } from "./types.ts"

export function mergeProfile(base: Policy, overlay: ProfileOverlay): Policy {
  const merged = structuredClone(base)
  if (overlay.aliases) merged.aliases = { ...merged.aliases, ...overlay.aliases }
  if (overlay.roles) {
    for (const [role, tierMap] of Object.entries(overlay.roles)) {
      if (!tierMap) continue
      const target = merged.roles[role as keyof typeof merged.roles]
      for (const [tier, list] of Object.entries(tierMap)) {
        if (list !== undefined) target[tier as keyof typeof target] = structuredClone(list)
      }
    }
  }
  if (overlay.allowPaid !== undefined) merged.allowPaid = overlay.allowPaid
  if (overlay.allowKimi !== undefined) merged.allowKimi = overlay.allowKimi
  if (overlay.quota?.softReservePp) {
    merged.quota.softReservePp = { ...merged.quota.softReservePp, ...overlay.quota.softReservePp }
  }
  return merged
}

export function mergeOverlay(existing: ProfileOverlay, patch: Omit<ProfileOverlay, "name">): ProfileOverlay {
  const next: ProfileOverlay = { ...existing, name: existing.name }
  if (patch.description !== undefined) next.description = patch.description
  if (patch.aliases !== undefined) next.aliases = { ...(existing.aliases ?? {}), ...patch.aliases }
  if (patch.roles !== undefined) {
    const nextRoles: NonNullable<ProfileOverlay["roles"]> = structuredClone(existing.roles ?? {})
    for (const [role, tierMap] of Object.entries(patch.roles)) {
      if (!tierMap) continue
      const r = role as keyof typeof nextRoles
      nextRoles[r] = { ...(nextRoles[r] ?? {}) }
      for (const [tier, list] of Object.entries(tierMap)) {
        if (list !== undefined) nextRoles[r]![tier as keyof NonNullable<typeof nextRoles[typeof r]>] = structuredClone(list)
      }
    }
    next.roles = nextRoles
  }
  if (patch.allowPaid !== undefined) next.allowPaid = patch.allowPaid
  if (patch.allowKimi !== undefined) next.allowKimi = patch.allowKimi
  if (patch.quota?.softReservePp !== undefined) {
    next.quota = { ...(existing.quota ?? {}), softReservePp: { ...(existing.quota?.softReservePp ?? {}), ...patch.quota.softReservePp } }
  }
  return next
}

export function validateProfile(base: Policy, overlay: ProfileOverlay, catalogModels?: CatalogModel[]) {
  const merged = mergeProfile(base, overlay)
  const errors: string[] = []
  const warnings: string[] = []

  for (const [alias, target] of Object.entries(merged.aliases)) {
    try { parseModel(target) }
    catch { errors.push(`Invalid model reference for alias '${alias}': ${target}`) }
  }

  const allowed = new Set(Object.values(merged.aliases))
  const checkEntries = (path: string, entries: Array<string | string[]>) => {
    if (!entries.length || entries.length > 64) {
      errors.push(`${path} must have between 1 and 64 preference entries`)
      return
    }
    for (const entry of entries) {
      for (const item of Array.isArray(entry) ? entry : [entry]) {
        const resolved = merged.aliases[item] ?? item
        if (!allowed.has(resolved)) {
          errors.push(`Unresolvable alias or unallowlisted model in ${path}: ${item}`)
          continue
        }
        try {
          const ref = parseModel(resolved)
          if (catalogModels && catalogModels.length > 0) {
            const found = catalogModels.find(m => m.providerID === ref.providerID && m.id === ref.id)
            if (!found || !found.enabled) warnings.push(`Model '${resolved}' (${path}) is not currently enabled in the caller catalog`)
            else if (ref.variant && !found.variants.some(v => v.id === ref.variant)) warnings.push(`Variant '${ref.variant}' for '${resolved}' (${path}) is not in the caller catalog`)
          }
        } catch {
          errors.push(`Invalid model reference in ${path}: ${resolved}`)
        }
      }
    }
  }

  for (const role of roles) {
    for (const tier of tiers) {
      checkEntries(`roles.${role}.${tier}`, merged.roles[role]?.[tier] ?? [])
    }
  }
  for (const tier of tiers) {
    const entries = merged.fallbacks[tier] ?? []
    if (entries.length > 64) errors.push(`fallbacks.${tier} exceeds 64 entries`)
    else if (entries.length > 0) checkEntries(`fallbacks.${tier}`, entries)
  }

  return {
    valid: errors.length === 0,
    errors: [...new Set(errors)],
    warnings: [...new Set(warnings)],
  }
}

async function exists(path: string) {
  try { await access(path); return true } catch { return false }
}

async function scanDir(dir: string): Promise<Map<string, ProfileOverlay>> {
  const result = new Map<string, ProfileOverlay>()
  if (!(await exists(dir))) return result
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue
    const stem = entry.name.slice(0, -5)
    const parsedName = profileNameSchema.safeParse(stem)
    if (!parsedName.success) continue
    const raw = JSON.parse(await readFile(join(dir, entry.name), "utf8"))
    const overlay = profileOverlaySchema.parse(raw)
    result.set(stem, { ...overlay, name: stem })
  }
  return result
}

export class ProfileStore {
  private overlays = new Map<string, { overlay: ProfileOverlay; source: "live" | "repo" }>()
  private mergedCache = new Map<string, Policy>()

  constructor(readonly liveDir: string, readonly repoDir: string) {}

  async reload() {
    this.overlays.clear()
    this.mergedCache.clear()
    const repo = await scanDir(this.repoDir)
    for (const [name, overlay] of repo) this.overlays.set(name, { overlay, source: "repo" })
    const live = await scanDir(this.liveDir)
    for (const [name, overlay] of live) this.overlays.set(name, { overlay, source: "live" })
  }

  availableNames(): string[] {
    return [...this.overlays.keys()].sort()
  }

  private availableText(): string {
    const names = this.availableNames()
    return names.length ? names.join(", ") : "(none)"
  }

  list(defaultProfile: string | null): ProfileInfo[] {
    return this.availableNames().map(name => {
      const entry = this.overlays.get(name)!
      return {
        name,
        ...(entry.overlay.description ? { description: entry.overlay.description } : {}),
        source: entry.source,
        isDefault: name === defaultProfile,
      }
    })
  }

  allAliases(base: Policy): string[] {
    const refs = new Set<string>(Object.values(base.aliases))
    for (const { overlay } of this.overlays.values()) {
      for (const ref of Object.values(overlay.aliases ?? {})) refs.add(ref)
    }
    return [...refs]
  }

  get(name: string): { overlay: ProfileOverlay; source: "live" | "repo" } {
    const entry = this.overlays.get(name)
    if (!entry) throw new Error(`Profile '${name}' not found. Available: ${this.availableText()}`)
    return { overlay: structuredClone(entry.overlay), source: entry.source }
  }

  resolve(base: Policy, name: string): Policy {
    const cached = this.mergedCache.get(name)
    if (cached) return cached
    const { overlay } = this.get(name)
    const check = validateProfile(base, overlay)
    if (!check.valid) throw new Error(`Profile '${name}' is invalid: ${check.errors.join("; ")}`)
    const merged = mergeProfile(base, overlay)
    this.mergedCache.set(name, merged)
    return merged
  }

  async create(nameInput: string, overlayInput: unknown): Promise<ProfileOverlay> {
    const name = profileNameSchema.parse(nameInput)
    const parsed = profileOverlaySchema.parse(overlayInput)
    const file = join(this.liveDir, `${name}.json`)
    if (await exists(file)) throw new Error(`Profile '${name}' already exists; use update_profile to modify it`)
    const overlay: ProfileOverlay = { ...parsed, name }
    await mkdir(this.liveDir, { recursive: true, mode: 0o700 })
    await writeFile(file, JSON.stringify(overlay, null, 2) + "\n", { mode: 0o600 })
    await chmod(file, 0o600)
    await this.reload()
    return overlay
  }

  async update(nameInput: string, overlayInput: unknown): Promise<ProfileOverlay> {
    const name = profileNameSchema.parse(nameInput)
    const patch = profileOverlaySchema.parse(overlayInput)
    const existing = this.get(name)
    const updated = mergeOverlay(existing.overlay, patch)
    const file = join(this.liveDir, `${name}.json`)
    await mkdir(this.liveDir, { recursive: true, mode: 0o700 })
    await writeFile(file, JSON.stringify(updated, null, 2) + "\n", { mode: 0o600 })
    await chmod(file, 0o600)
    await this.reload()
    return updated
  }

  async delete(nameInput: string, defaultProfile: string | null): Promise<void> {
    const name = profileNameSchema.parse(nameInput)
    if (name === defaultProfile) throw new Error(`Cannot delete active default profile '${name}'; switch default profile first`)
    const file = join(this.liveDir, `${name}.json`)
    if (!(await exists(file))) {
      const entry = this.overlays.get(name)
      if (entry?.source === "repo") throw new Error(`Profile '${name}' is a built-in repo profile and cannot be deleted`)
      throw new Error(`Profile '${name}' not found. Available: ${this.availableText()}`)
    }
    await unlink(file)
    await this.reload()
  }
}
