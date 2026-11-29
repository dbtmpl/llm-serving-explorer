import { describe, expect, it } from "vitest";
import { Scene } from "../render.js";
import { advance, createWorld, DEFAULT_PARAMS, setParam, setSessions } from "../../sim/index.js";

function podVerticalCenter(scene: Scene, w: ReturnType<typeof createWorld>): number {
  const rects = w.pods
    .filter((p) => p.state !== "terminated")
    .map((p) => scene.rectOf(w, { type: "pod", id: p.id, part: "all" }))
    .filter((r): r is NonNullable<typeof r> => r !== null);
  expect(rects.length).toBeGreaterThan(0);
  const minY = Math.min(...rects.map((r) => r.y));
  const maxY = Math.max(...rects.map((r) => r.y + r.h));
  return (minY + maxY) / 2;
}

describe("Scene pod layout centering", () => {
  it("centers replacement pods around y=0 after a fleet restart while terminated pods linger and after they vanish", () => {
    const w = createWorld({ ...DEFAULT_PARAMS, returnProb: 0 });
    const scene = new Scene();
    setSessions(w, 60);
    for (let i = 0; i < 60; i++) {
      advance(w, 0.05);
      scene.update(w, w.events.splice(0), 0.05, true, 1280, 800);
    }
    expect(Math.abs(podVerticalCenter(scene, w))).toBeLessThan(5);

    // Restart fleet (old pods enter terminated state and linger for TERMINATED_LINGER_S)
    setParam(w, "model", "llama-3.1-70b");
    setParam(w, "tp", 2);
    // Advance briefly while terminated pods still linger, then after they vanish
    for (let i = 0; i < 40; i++) {
      advance(w, 0.05);
      scene.update(w, w.events.splice(0), 0.05, true, 1280, 800);
    }
    expect(Math.abs(podVerticalCenter(scene, w))).toBeLessThan(5);
  });

  it("recenters remaining pods around y=0 when lower-slot pods are removed", () => {
    const w = createWorld({ ...DEFAULT_PARAMS, returnProb: 0 });
    const scene = new Scene();
    setSessions(w, 40);
    for (let i = 0; i < 40; i++) {
      advance(w, 0.05);
      scene.update(w, w.events.splice(0), 0.05, true, 1280, 800);
    }
    expect(w.pods.length).toBeGreaterThanOrEqual(3);
    // Simulate lower-slot pods being evicted/removed, leaving only the highest-slot pod
    w.pods.splice(0, w.pods.length - 1);
    expect(w.pods.length).toBe(1);
    expect(w.pods[0]!.slot).toBeGreaterThan(0);
    for (let i = 0; i < 60; i++) {
      scene.update(w, [], 0.05, true, 1280, 800);
    }
    expect(Math.abs(podVerticalCenter(scene, w))).toBeLessThan(5);
  });
});
