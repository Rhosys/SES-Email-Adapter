import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    VERSION_INFO: JSON.stringify({ releaseDate: "2026-01-01T00:00:00.000Z", buildNumber: "test", buildRef: "test", buildCommit: "test" }),
  },
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["tests/helpers/setup.ts"],
    env: {
      AURORA_CLUSTER_ARN: "arn:aws:rds:eu-central-1:123456789012:cluster:aurora-prod-titan-v2",
      AURORA_SECRET_ARN:  "arn:aws:secretsmanager:eu-central-1:123456789012:secret:aurora-prod-titan-v2-test",
      AURORA_DB_NAME:     "signals",
    },
    // Unit tests only. LLM integration tests (llm-tests/) have their own config
    // and call real Bedrock — run separately via `npm run test:llm-bedrock-classifier`.
    include: ["tests/**/*.spec.ts", "tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.ts"],
      exclude: ["tests/**/*.spec.ts", "tests/**/*.test.ts"],
    },
  },
});
