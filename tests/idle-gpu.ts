import { GpuGuard } from "../src/core/3-router/gpu-guard";

export function idleGpu() {
  const gpuGuard = new GpuGuard({});
  const base = gpuGuard.getSnapshot();
  gpuGuard.getSnapshot = () => ({ ...base, state: "IDLE", effectiveState: "IDLE", isStale: false, monotonicMs: performance.now() });
  return gpuGuard;
}
