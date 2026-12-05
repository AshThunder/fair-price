import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Tests never touch a real database or live APIs: in-memory PGlite, no keys.
    env: {
      FAIRPRICE_STORE: "memory",
      DATABASE_URL: "",
      POSTGRES_URL: "",
      OPENSERV_API_KEY: "",
      SERV_API_KEY: "",
      REPPO_API_KEY: "",
      FAIRPRICE_TELEGRAM_BOT_TOKEN: "",
      // Live unit tests stub the chat API. They stay on the local graph even if a key is set.
      FAIRPRICE_GRAPH_EXECUTOR: "local",
    },
    testTimeout: 20000,
    hookTimeout: 30000,
  },
});
