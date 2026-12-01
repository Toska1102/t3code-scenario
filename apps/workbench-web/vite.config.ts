import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";
import { rootGoalUploadCommands } from "./test/rootGoalUploadCommands";
import { languageCommands } from "./test/languageAcceptance";

const unitTestProject = {
  extends: true,
  test: {
    name: "unit",
    include: ["src/**/*.test.{ts,tsx}", "features/**/*.test.ts"],
    exclude: ["src/**/*.browser.test.{ts,tsx}", "src/**/*.dom.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
  },
} satisfies TestProjectInlineConfiguration;

const domTestProject = {
  extends: true,
  test: {
    name: "dom",
    environment: "jsdom",
    include: ["src/**/*.dom.test.{ts,tsx}", "features/**/*.test.tsx"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
  },
} satisfies TestProjectInlineConfiguration;

// Pre-bundle lazy browser entries to avoid mid-run reloads (same as apps/web).
const browserTestProject = {
  extends: true,
  optimizeDeps: {
    include: ["vite-plus/test/browser", "@t3tools/contracts", "@t3tools/shared/messageMarkdown"],
  },
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    api: { port: 23_457, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
      commands: { ...rootGoalUploadCommands, ...languageCommands },
    },
  },
} satisfies TestProjectInlineConfiguration;

export default defineConfig(() => ({
  plugins: [react(), tailwindcss()],
  publicDir: "../web/public",
  server: {
    host: process.env.HOST || "localhost",
    port: Number(process.env.PORT ?? 5733),
    strictPort: true,
    ...(process.env.HOST
      ? {
          hmr: {
            protocol: "ws",
            host: process.env.HOST,
            clientPort: Number(process.env.PORT ?? 5733),
          },
        }
      : {}),
    allowedHosts: [
      ".ts.net",
      ...(process.env.T3CODE_DEV_ALLOWED_HOSTS ?? "")
        .split(",")
        .map((host) => host.trim())
        .filter(Boolean),
    ],
    proxy: Object.fromEntries(
      DEV_PROXIED_PATH_PREFIXES.map((prefix) => [
        prefix,
        {
          target: `http://${process.env.T3CODE_HOST === "::1" || process.env.T3CODE_HOST === "[::1]" ? "[::1]" : "127.0.0.1"}:${process.env.T3CODE_PORT ?? "3773"}`,
          changeOrigin: false,
          ...(prefix === "/ws" || prefix === "/api" ? { ws: true } : {}),
        },
      ]),
    ),
  },
  resolve: { tsconfigPaths: true, dedupe: ["react", "react-dom"] },
  test: {
    projects: [
      defineProject(unitTestProject),
      defineProject(domTestProject),
      defineProject(browserTestProject),
    ],
  },
}));
