import { defineConfig } from "vitest/config";

/** Node-driven workerd tests (unstable_dev). vitest-pool-workers blocked on vm._setUnsafeEval in this environment. */
export default defineConfig({
  test: {
    globalSetup: ["test/vitest-global-setup.ts"],
    include: [
      "test/worker-runtime.unstable-dev.test.ts",
      "test/worker-runtime-env.test.ts",
      "test/feishu-ingress.unstable-dev.test.ts",
      "test/feishu-egress.unstable-dev.test.ts",
      "test/feishu-multibinding.unstable-dev.test.ts",
      "test/feishu-direct-bearer.unstable-dev.test.ts",
      "test/owner-binding.unstable-dev.test.ts",
      "test/feishu-task.unstable-dev.test.ts",
    ],
    sequence: { concurrent: false, shuffle: false },
    environment: "node",
    testTimeout: 180_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    maxWorkers: 1,
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
});