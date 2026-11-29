import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts";

let pendingDesktopWrite = Promise.resolve();

export async function readDesktopClientSettings() {
  const bridge = window.desktopBridge;
  if (!bridge) throw new Error("Desktop client settings are unavailable.");
  return (await bridge.getClientSettings()) ?? DEFAULT_CLIENT_SETTINGS;
}

export function updateDesktopClientSettings(
  patch: Partial<Pick<ClientSettings, "language" | "confirmQuit">>,
) {
  const write = pendingDesktopWrite.then(async () => {
    const bridge = window.desktopBridge;
    if (!bridge) throw new Error("Desktop client settings are unavailable.");
    await bridge.setClientSettings({ ...(await readDesktopClientSettings()), ...patch });
  });
  pendingDesktopWrite = write.catch(() => undefined);
  return write;
}
