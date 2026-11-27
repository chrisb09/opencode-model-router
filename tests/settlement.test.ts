import { afterEach, describe, expect, test } from "bun:test"
import { Ledger } from "../src/ledger.ts"
import { Router } from "../src/router.ts"
import { RouterService } from "../src/service.ts"
import { RouterClient } from "../src/client.ts"
import { defaultPolicy, type Settings } from "../src/config.ts"
import { settledUsagePp, type UsageRateSnapshot } from "../src/mistral-cost.ts"
import { accounts, bindings, models, now, snapshot, task } from "./fixtures.ts"
import type { CollectorSnapshot } from "../src/collector.ts"

const open: Ledger[] = []
afterEach(() => { for (const l of open.splice(0)) l.close() })

describe("usage-rate settlement", () => {
  const basis: UsageRateSnapshot = { ratePp: 0.2, unmeasuredPp: 0.5 }

  test("measured completion settles to rate-scaled usage, capped at the hold", () => {
    expect(settledUsagePp(basis, { inputTokens: 45_000, outputTokens: 5_000, status: "completed" }, 2)).toBeCloseTo(0.2, 12)
    expect(settledUsagePp(basis, { inputTokens: 45_000, outputTokens: 5_000, status: "completed" }, 0.15)).toBeCloseTo(0.15, 12)
    expect(settledUsagePp(basis, { inputTokens: 100, outputTokens: 50, status: "completed" }, 2)).toBeCloseTo(0.0006, 12)
  })

  test("unmeasured completion settles flat when configured and retains the hold otherwise", () => {
    expect(settledUsagePp(basis, { inputTokens: null, outputTokens: null, status: "completed" }, 2)).toBe(0.5)
    expect(settledUsagePp({ ratePp: 0.5, unmeasuredPp: null }, { inputTokens: null, outputTokens: null, status: "completed" }, 2)).toBeNull()
  })

  test("a partial measurement cannot bound the request and retains the full hold", () => {
    expect(settledUsagePp(basis, { inputTokens: 40_000, outputTokens: null, status: "completed" }, 2)).toBeNull()
    expect(settledUsagePp(basis, { inputTokens: null, outputTokens: 500, status: "completed" }, 2)).toBeNull()
  })

  test("failed, uncertain and malformed usage retain the full hold", () => {
    for (const usage of [
      { inputTokens: null, outputTokens: null, status: "failed" },
      { inputTokens: null, outputTokens: null, status: "uncertain" },
      { inputTokens: -5, outputTokens: 50, status: "completed" },
      { inputTokens: 100.5, outputTokens: 50, status: "completed" },
    ] as any[]) expect(settledUsagePp(basis, usage, 2)).toBeNull()
  })
})

describe("multi-request debt between collector observations", () => {
  function fixture() {
    const ledger = new Ledger(":memory:"); open.push(ledger)
    const policy = defaultPolicy(), catalog = models()
    const model = catalog.find(m => m.providerID === "openai")!
    const router = new Router(policy, ledger, () => now)
    const execution = router.reserve("reviewer", task({ role: "reviewer", tier: "HARD", requestedModel: policy.aliases["sol-high"] }), catalog, accounts())
    ledger.bind(execution.id, "ses_reviewer", now)
    return { ledger, model, router, execution }
  }
  const estimate = (ledger: Ledger, requestID: string) =>
    ledger.db.query<{ estimate_pp: number }, [string]>("SELECT estimate_pp FROM requests WHERE id=?").get(requestID)!.estimate_pp

  test("a grown-context child accumulates measured usage, not byte-bound holds", () => {
    const f = fixture()
    const key = f.execution.candidate.account.key
    let totalMeasured = 0
    for (let i = 0; i < 9; i++) {
      const req = f.router.preflight(f.execution.id, f.model, accounts(), 50_000 * (i + 1), 16_384)
      totalMeasured += 40_000 + 5_000 * i + 400
      f.router.record(req.requestID, { inputTokens: 40_000 + 5_000 * i, outputTokens: 400, status: "completed" })
    }
    expect(f.ledger.pressure(key, "codex-weekly", now - 1)).toBeCloseTo(0.2 * totalMeasured / 50000, 9)
    expect(f.ledger.pressure(key, "codex-weekly", now + 1)).toBe(0)
  })

  test("transports that never report usage settle to the configured flat per-request value", () => {
    const f = fixture()
    const key = f.execution.candidate.account.key
    for (let i = 0; i < 9; i++) {
      const req = f.router.preflight(f.execution.id, f.model, accounts(), 150_000, 16_384)
      f.router.record(req.requestID, { inputTokens: null, outputTokens: null, status: "completed" })
    }
    expect(f.ledger.pressure(key, "codex-weekly", now - 1)).toBeCloseTo(9 * 0.5, 12)
  })

  test("failed and uncertain requests retain their full holds", () => {
    const f = fixture()
    const key = f.execution.candidate.account.key
    let retained = 0
    for (const status of ["failed", "uncertain"] as const) {
      const req = f.router.preflight(f.execution.id, f.model, accounts(), 400_000, 16_384)
      retained += estimate(f.ledger, req.requestID)
      f.router.record(req.requestID, { inputTokens: null, outputTokens: null, status })
    }
    expect(f.ledger.pressure(key, "codex-weekly", now - 1)).toBeCloseTo(retained, 12)
  })
})

describe("preflight forced-refresh retry", () => {
  const codexWeekly = (data: CollectorSnapshot, remaining: number) => {
    data.accounts.find((a: any) => a.accountKey === "codex:default")!.quotas.find((q: any) => q.key === "codex-weekly")!.remaining = remaining
    return data
  }

  test("quota-reached preflight retries once against a forced collector refresh", async () => {
    const ledger = new Ledger(":memory:"); open.push(ledger)
    let refreshed = false
    const fetcher = (async (url: any) => {
      if (String(url).endsWith("/api/refresh")) { refreshed = true; return Response.json({}) }
      return Response.json(refreshed ? codexWeekly(snapshot(), 0.4) : codexWeekly(snapshot(), 0.055))
    }) as unknown as typeof fetch
    const config: Settings = { url: "http://127.0.0.1:7695", collectorUrl: "https://quota.example.com", enabled: true }
    const service = new RouterService(config, defaultPolicy(), ledger, "private-token", fetcher)
    const client = new RouterClient(config, "private-token", ((url: any, init: any) => service.fetch(new Request(url, init))) as typeof fetch)
    await client.call("/registry", { directory: "/test", models: models(), bindings: bindings() })
    const e = await client.call("/reserve", { id: "codex", task: task({ requestedModel: defaultPolicy().aliases["sol-high"] }) })
    await client.call("/bind", { id: e.id, childSessionID: "ses_codex" })
    const reserved = await client.call("/preflight", { id: e.id, inputBound: 130_000, outputBound: 8192 })
    expect(refreshed).toBe(true)
    expect(reserved.requestID).toBeTruthy()
  })

  test("a window the collector still reports drained fails closed after the retry", async () => {
    const ledger = new Ledger(":memory:"); open.push(ledger)
    const drained = codexWeekly(snapshot(), 0.055)
    const fetcher = (async () => Response.json(drained)) as unknown as typeof fetch
    const config: Settings = { url: "http://127.0.0.1:7695", collectorUrl: "https://quota.example.com", enabled: true }
    const service = new RouterService(config, defaultPolicy(), ledger, "private-token", fetcher)
    const client = new RouterClient(config, "private-token", ((url: any, init: any) => service.fetch(new Request(url, init))) as typeof fetch)
    await client.call("/registry", { directory: "/test", models: models(), bindings: bindings() })
    const e = await client.call("/reserve", { id: "codex", task: task({ requestedModel: defaultPolicy().aliases["sol-high"] }) })
    await client.call("/bind", { id: e.id, childSessionID: "ses_codex" })
    await expect(client.call("/preflight", { id: e.id, inputBound: 130_000, outputBound: 8192 })).rejects.toThrow("no longer eligible")
  })

  test("a refreshed observation frees debt from requests completed before it", async () => {
    const ledger = new Ledger(":memory:"); open.push(ledger)
    let refreshed = false
    const freshened = () => {
      const data = codexWeekly(snapshot(), 0.06)
      data.accounts.find((a: any) => a.accountKey === "codex:default").lastSuccessAt = new Date().toISOString()
      return data
    }
    const fetcher = (async (url: any) => {
      if (String(url).endsWith("/api/refresh")) { refreshed = true; return Response.json({}) }
      return Response.json(refreshed ? freshened() : codexWeekly(snapshot(), 0.06))
    }) as unknown as typeof fetch
    const config: Settings = { url: "http://127.0.0.1:7695", collectorUrl: "https://quota.example.com", enabled: true }
    const service = new RouterService(config, defaultPolicy(), ledger, "private-token", fetcher)
    const client = new RouterClient(config, "private-token", ((url: any, init: any) => service.fetch(new Request(url, init))) as typeof fetch)
    await client.call("/registry", { directory: "/test", models: models(), bindings: bindings() })
    const e = await client.call("/reserve", { id: "codex", task: task({ requestedModel: defaultPolicy().aliases["sol-high"] }) })
    await client.call("/bind", { id: e.id, childSessionID: "ses_codex" })
    const first = await client.call("/preflight", { id: e.id, inputBound: 150_000, outputBound: 8192 })
    await client.call("/usage", { requestID: first.requestID, usage: { inputTokens: null, outputTokens: null, status: "completed" } })
    // The settled flat debt blocks the next request against the stale observation
    // (6% - 0.5pp debt - 0.55pp hold < 5pp soft floor); the forced refresh frees
    // the debt by publishing a checkedAt newer than the completed request.
    const second = await client.call("/preflight", { id: e.id, inputBound: 130_000, outputBound: 8192 })
    expect(refreshed).toBe(true)
    expect(second.requestID).not.toBe(first.requestID)
  })
})
