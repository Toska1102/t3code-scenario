import { expect, it, vi } from "vite-plus/test";

import { workbenchFetch } from "./http";

function setupDesktop() {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
  const token = vi.fn(async () => "desktop-session");
  vi.stubGlobal("fetch", transport);
  vi.stubGlobal("window", {
    desktopBridge: {
      getLocalEnvironmentBootstraps: () => [
        { id: "primary", httpBaseUrl: "http://127.0.0.1:4773/" },
      ],
      getLocalEnvironmentBearerToken: token,
    },
  });
  return { transport, token, [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

it("does not send the desktop bearer credential to a URL that escapes the backend origin", async () => {
  using desktop = setupDesktop();
  await expect(workbenchFetch("/\\untrusted.test/api/workbench/teams")).rejects.toThrow();
  expect(desktop.transport).not.toHaveBeenCalled();
  expect(desktop.token).not.toHaveBeenCalled();
});

it("does not attach a desktop credential to external requests", async () => {
  using desktop = setupDesktop();
  await workbenchFetch("https://external.test/api/workbench/teams");
  expect(desktop.transport).toHaveBeenCalledWith(
    "https://external.test/api/workbench/teams",
    undefined,
  );
  expect(desktop.token).not.toHaveBeenCalled();
});

it("preserves browser cookie authentication and single-origin paths", async () => {
  using desktop = setupDesktop();
  vi.stubGlobal("window", {});
  const options = { credentials: "same-origin", method: "POST", body: "{}" } as const;
  await workbenchFetch("/api/workbench/teams", options);
  expect(desktop.transport).toHaveBeenCalledWith("/api/workbench/teams", options);
  expect(desktop.token).not.toHaveBeenCalled();
});

it("prefixes only standalone browser API calls when built below the site root", async () => {
  using desktop = setupDesktop();
  vi.stubEnv("BASE_URL", "/workbench/");
  try {
    vi.stubGlobal("window", {});
    await workbenchFetch("/api/auth/session");
    await workbenchFetch("https://example.test/api/file");
    expect(desktop.transport.mock.calls).toEqual([
      ["/workbench/api/auth/session", undefined],
      ["https://example.test/api/file", undefined],
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("preserves mutation headers, body and cancellation in the desktop renderer", async () => {
  using desktop = setupDesktop();
  const controller = new AbortController();
  await workbenchFetch("/api/workbench/teams", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
    signal: controller.signal,
  });
  const [, options] = desktop.transport.mock.calls[0]!;
  expect(options).toMatchObject({
    method: "POST",
    body: "{}",
    signal: controller.signal,
    credentials: "omit",
  });
  expect(new Headers(options?.headers).get("content-type")).toBe("application/json");
});
