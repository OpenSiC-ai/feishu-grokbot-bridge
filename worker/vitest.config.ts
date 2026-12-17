import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: [
      "test/worker-runtime.integration.test.ts",
      "test/worker-ingress-off.test.ts",
      "test/worker-ttl.test.ts",
      "test/worker-feishu-egress.test.ts",
      "test/worker-runtime.unstable-dev.test.ts",
      "test/worker-runtime-env.test.ts",
      "test/feishu-ingress.unstable-dev.test.ts",
      "test/feishu-egress.unstable-dev.test.ts",
      "test/feishu-multibinding.unstable-dev.test.ts",
      "test/feishu-direct-bearer.unstable-dev.test.ts",
      "test/owner-binding.unstable-dev.test.ts",
      "test/feishu-task.unstable-dev.test.ts",
    ],
    environment: "node",
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});