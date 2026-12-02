import { within } from "@testing-library/dom";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { renderDom } from "../test/renderDom";
import { EmbeddedWorkbench } from "./EmbeddedWorkbench";
import { getInitialSession } from "./WorkbenchSession";
import { installWorkbenchTransport, workbenchFetch } from "./http";

it("renders the real hosted workbench through the selected transport without replacing browser preferences", async () => {
  window.history.replaceState({}, "", "/");
  const key = "t3code:client-settings:v1";
  const previous = window.localStorage.getItem(key);
  using _settings = {
    [Symbol.dispose]: () =>
      previous === null
        ? window.localStorage.removeItem(key)
        : window.localStorage.setItem(key, previous),
  };
  const preferences = JSON.stringify({
    ...DEFAULT_CLIENT_SETTINGS,
    language: "fr",
    confirmQuit: false,
    futurePreference: { keep: true },
  });
  window.localStorage.setItem(key, preferences);
  using nativeFetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Hosted-origin API requests must not be used"));
  const transport = vi.fn<typeof fetch>(async (input) => {
    switch (String(input)) {
      case "/api/auth/session":
        return Response.json({
          authenticated: true,
          sessionId: "private-remote-session",
          scopes: ["*"],
        });
      case "/api/workbench/teams":
        return Response.json({
          teams: [{ id: "remote-team", name: "Remote team", projectCount: 0, taskCount: 0 }],
        });
      case "/api/workbench/projects":
        return Response.json({ projects: [] });
      case "/api/workbench/summary":
        return Response.json({ teams: 1, projects: 0, tasks: 0 });
      case "/api/workbench/agents":
        return Response.json({ instances: [], availableCount: 0, totalCount: 0 });
      default:
        throw new Error(`Unexpected workbench path: ${String(input)}`);
    }
  });
  {
    await using screen = await renderDom(<EmbeddedWorkbench transport={transport} />);
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Remote team"));
    expect(screen.container.textContent).toContain("Vue d’ensemble des équipes");
    expect(screen.container.textContent).toContain("Connexions des agents");
    const workbench = within(screen.container);
    const picker = workbench.getByRole<HTMLSelectElement>("combobox", { name: "Langue" });
    expect(picker.value).toBe("fr");
    expect([...picker.options].map(({ value }) => value)).toEqual([
      "system",
      "en",
      "de",
      "es",
      "fr",
      "ja",
      "ko",
      "pt-BR",
      "ru",
      "sv",
      "zh",
    ]);
    expect(workbench.queryByRole("button", { name: "Préférences" })).toBeNull();
    expect(window.localStorage.getItem(key)).toBe(preferences);
    expect(nativeFetch).not.toHaveBeenCalled();
  }
  expect(transport.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await workbenchFetch("/after-unmount").catch(() => undefined);
  expect(nativeFetch).toHaveBeenCalledWith("/after-unmount", undefined);
});

it("retains distinct private sessions even when the server's issuance labels match", async () => {
  window.history.replaceState({}, "", "/");
  for (const sessionId of ["private-session-a", "private-session-b"]) {
    const restore = installWorkbenchTransport(async () =>
      Response.json({
        authenticated: true,
        sessionId,
        label: "Shared issuance label",
        requestReplayScope: `scope-${sessionId}`,
        scopes: ["*"],
      }),
    );
    using _transport = { [Symbol.dispose]: restore };
    const identity = await getInitialSession();
    expect(identity.sessionId).toBe(sessionId);
    expect(identity.requestReplayScope).toBe(`scope-${sessionId}`);
    expect(identity).not.toHaveProperty("label");
  }
});

it("does not mount project or agent controls before the remote session is authenticated", async () => {
  window.history.replaceState({}, "", "/");
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ authenticated: false }));
  await using screen = await renderDom(<EmbeddedWorkbench transport={transport} />);
  await vi.waitFor(() => expect(screen.container.querySelector("form")).not.toBeNull());
  expect(screen.container.querySelector(".product-shell")).toBeNull();
  expect(transport).toHaveBeenCalledTimes(1);
});
