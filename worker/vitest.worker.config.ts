import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    include: [
      "test/worker-runtime.integration.test.ts",
      "test/worker-ingress-off.test.ts",
      "test/worker-ttl.test.ts",
      "test/worker-feishu-egress.test.ts",
    ],
    poolOptions: {
      workers: {
        wrangler: { configPath: "./wrangler.vitest.toml" },
        singleWorker: true,
        isolatedStorage: true,
      },
    },
  },
});