import { describe, expect, it } from "vitest";
import { run, world } from "../../testing.js";
import { setSessions, spawnBurst } from "../../workload/index.js";
import { costPerMTok, median } from "../selectors.js";
import { setParam } from "../tick.js";

describe("request lifecycle", () => {
  it("a request passes every stage in order and completes", () => {
    const w = world({ returnProb: 0 });
    spawnBurst(w, 1);
    run(w, 30, () => w.m.completed === 1);
    expect(w.m.completed).toBe(1);
    const order = w.events.map((e) => e.kind);
    const stages = ["req.new", "req.tokenized", "req.queued", "req.routed", "req.admitted", "req.firstToken", "req.done"];
    for (let i = 1; i < stages.length; i++) expect(order.indexOf(stages[i]!), stages[i]).toBeGreaterThan(order.indexOf(stages[i - 1]!));
  });
  it("every request is accounted for: completed plus failed plus in flight equals created", () => {
    const w = world({ maxPods: 2, shedAfterS: 5, arrivalRate: 4 });
    spawnBurst(w, 60);
    run(w, 40);
    const created = w.events.filter((e) => e.kind === "req.new").length;
    expect(w.m.completed + w.m.failed + w.reqs.size).toBe(created);
  });
});

describe("step scheduling (vLLM scheduler; Sarathi-Serve)", () => {
  it("never puts more sequences in a step than max_num_seqs, nor more prefill tokens than the budget", () => {
    const w = world({ maxPods: 1, maxNumSeqs: 8, tokenBudget: 4096, promptTokens: 9000, returnProb: 0 });
    spawnBurst(w, 30);
    for (let i = 0; i < 400; i++) {
      run(w, 0.05);
      const pod = w.pods[0];
      if (!pod?.last) continue;
      expect(pod.running.length).toBeLessThanOrEqual(8);
      expect(pod.last.batch).toBeLessThanOrEqual(8);
      expect(pod.last.prefillTok + pod.last.batch).toBeLessThanOrEqual(4096 + 8);
    }
  });
  it("a long prompt is prefilled in chunks that share steps with running decodes", () => {
    const w = world({ maxPods: 1, minPods: 1, promptTokens: 30000, outputTokens: 400, returnProb: 0 });
    run(w, 4);
    spawnBurst(w, 3);
    run(w, 6);
    spawnBurst(w, 1);
    run(w, 60, () => w.m.completed === 4);
    expect(w.events.some((e) => e.kind === "step.mixed")).toBe(true);
  });
});

describe("changing parameters mid-run", () => {
  it("changing the model restarts the fleet and still serves every request", () => {
    const w = world({ returnProb: 0 });
    spawnBurst(w, 10);
    run(w, 3);
    setParam(w, "model", "llama-3.1-70b");
    setParam(w, "tp", 4);
    run(w, 200, () => w.m.completed === 10);
    expect(w.m.completed).toBe(10);
    expect(w.pods.every((p) => p.spec.tp === 4)).toBe(true);
  });
  it("a model that does not fit its GPUs fails to start instead of serving", () => {
    const w = world({ model: "llama-3.1-70b", tp: 1 });
    spawnBurst(w, 1);
    run(w, 10);
    expect(w.pods[0]!.state).toBe("failed");
  });
  it("scaling 1 -> 10 -> 100 then switching to 70B on 1 H100 (OOM) and recovering on 2 H100s reuses slots and serves with expected 70B timing", () => {
    const w = world({ returnProb: 0 });
    setSessions(w, 1);
    run(w, 3);
    setSessions(w, 10);
    run(w, 3);
    setSessions(w, 100);
    run(w, 3);
    // switch to 70B on 1x H100: does not fit, pods fail, requests wait at gateway
    setParam(w, "model", "llama-3.1-70b");
    run(w, 2);
    expect(w.pods.some((p) => p.state === "failed")).toBe(true);
    expect(w.gatewayQueue.length).toBeGreaterThan(0);
    // switch to 2 GPUs per pod: fits (~27.6k KV tokens/pod), reuses slots starting at 0
    setParam(w, "tp", 2);
    run(w, 3);
    const active = w.pods.filter((p) => p.state !== "terminated");
    expect(active.length).toBeGreaterThan(0);
    expect(active.map((p) => p.slot).sort((a, b) => a - b)).toEqual(active.map((_, i) => i));
    // full 8192-token prefill chunk on 70B 2xH100 is ~0.94s simulated; decode drops to ~30ms once prefill drains
    const prefillPod = active.find((p) => p.last && p.last.prefillTok > 4000);
    if (prefillPod?.last) expect(prefillPod.last.dur).toBeGreaterThan(0.5);
    run(w, 30, () => w.reqs.size === 0);
    const created = w.events.filter((e) => e.kind === "req.new").length;
    expect(w.m.completed + w.m.failed + w.reqs.size).toBe(created);
    expect(w.m.completed).toBeGreaterThan(50);
  });
  it("wild mid-inference parameter changes preserve request accounting, clear stale remote KV on model change, and recover cleanly", () => {
    const w = world({ returnProb: 0.4, dramGB: 0, ssdGB: 0, remoteGB: 64, maxPods: 8 });
    spawnBurst(w, 40);
    run(w, 4);
    // seed remote KV entry from the 8B model to verify model switch invalidates it
    w.remote.set(1, { sid: 1, tokens: 1024, bytes: 1024 * 131072, lastUsed: w.t });
    w.remoteBytes = 1024 * 131072;

    const assertInvariants = () => {
      const created = w.events.filter((e) => e.kind === "req.new").length;
      expect(w.m.completed + w.m.failed + w.reqs.size).toBe(created);
      expect(new Set(w.gatewayQueue).size).toBe(w.gatewayQueue.length);
      for (const pod of w.pods) {
        if (pod.last) {
          expect(Number.isFinite(pod.last.dur)).toBe(true);
          expect(pod.last.dur).toBeGreaterThan(0);
        }
      }
    };

    // Rapid wild swings across hardware, memory, disaggregation, batching, routing, tiers, and speculative decoding
    setParam(w, "model", "llama-3.1-70b");
    expect(w.remote.size).toBe(0);
    expect(w.remoteBytes).toBe(0);
    run(w, 0.4);
    assertInvariants();

    setParam(w, "gpu", "rtx-4090"); // 70B on RTX 4090: impossible
    run(w, 0.8);
    assertInvariants();

    setParam(w, "gpu", "b200");
    setParam(w, "tp", 2);
    setParam(w, "precision", "fp8");
    setParam(w, "disagg", true);
    setParam(w, "routerReplicas", 3);
    setParam(w, "syncIntervalS", 0.25);
    setParam(w, "routing", "bounded-load-affinity");
    run(w, 3);
    assertInvariants();

    setParam(w, "batching", "static");
    setParam(w, "admission", "reserve");
    setParam(w, "specDecode", true);
    setParam(w, "prefixCaching", false);
    setParam(w, "tokenBudget", 2048);
    setParam(w, "maxNumSeqs", 4);
    setParam(w, "dramGB", 0);
    setParam(w, "ssdGB", 0);
    setParam(w, "remoteGB", 0);
    run(w, 2);
    assertInvariants();

    // Flip back to continuous, disaggregated off, 8B on H100, and let everything drain
    setParam(w, "disagg", false);
    setParam(w, "model", "llama-3.1-8b");
    setParam(w, "gpu", "h100");
    setParam(w, "tp", 1);
    setParam(w, "precision", "bf16");
    setParam(w, "batching", "continuous");
    setParam(w, "admission", "on-demand");
    setParam(w, "specDecode", false);
    setParam(w, "prefixCaching", true);
    setParam(w, "tokenBudget", 8192);
    setParam(w, "maxNumSeqs", 12);
    setParam(w, "routerReplicas", 1);
    setParam(w, "syncIntervalS", 0);
    setParam(w, "routing", "prefix-aware");
    setParam(w, "returnProb", 0);
    run(w, 40, () => w.reqs.size === 0);
    assertInvariants();
    expect(w.reqs.size).toBe(0);
    expect(w.m.completed).toBeGreaterThan(0);
  });
});

describe("summaries", () => {
  it("median is the upper median, and 0 for no data", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(3);
    expect(median([])).toBe(0);
  });
  it("cost per million tokens is GPU-seconds at the hourly price over tokens emitted", () => {
    const w = world({ pricePerGpuHour: 2.5 });
    w.m.gpuSeconds = 16 * 60;
    w.m.tokensOut = 500_000;
    expect(costPerMTok(w)).toBeCloseTo(1.333, 3);
  });
});
