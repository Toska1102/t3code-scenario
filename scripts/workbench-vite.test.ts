import { describe, expect, it, vi } from "vite-plus/test";
import { loadConfigFromFile } from "vite-plus";

describe("workbench development entry", () => {
  it("honors runner ports and proxies all backend entry points without changing the origin", async () => {
    using _environment = { [Symbol.dispose]: () => vi.unstubAllEnvs() };
    vi.stubEnv("PORT", "6743");
    vi.stubEnv("T3CODE_PORT", "4783");
    vi.stubEnv("HOST", "127.0.0.1");
    const loaded = await loadConfigFromFile(
      { command: "serve", mode: "development" },
      "apps/workbench-web/vite.config.ts",
    );
    expect(loaded?.config.server).toMatchObject({
      host: "127.0.0.1",
      port: 6743,
      strictPort: true,
      allowedHosts: [".ts.net"],
      hmr: { protocol: "ws", host: "127.0.0.1", clientPort: 6743 },
    });
    for (const prefix of ["/api", "/oauth", "/.well-known", "/ws", "/mcp"]) {
      expect(loaded?.config.server?.proxy?.[prefix]).toMatchObject({
        target: "http://127.0.0.1:4783",
        changeOrigin: false,
      });
    }
    expect(loaded?.config.server?.proxy?.["/ws"]).toMatchObject({ ws: true });
  });
});
