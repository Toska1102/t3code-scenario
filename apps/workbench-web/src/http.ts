import { PRIMARY_LOCAL_ENVIRONMENT_ID, type DesktopBridge } from "@t3tools/contracts";

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}

let hostedTransport: typeof fetch | undefined;

export function installWorkbenchTransport(transport: typeof fetch) {
  const previous = hostedTransport;
  hostedTransport = transport;
  return () => {
    if (hostedTransport === transport) hostedTransport = previous;
  };
}

export const workbenchFetch: typeof fetch = async (input, options) => {
  if (hostedTransport) return hostedTransport(input, options);
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (!bridge) {
    const base = import.meta.env.BASE_URL;
    const apiPath = typeof input === "string" && input.startsWith("/api/");
    return fetch(
      apiPath && base.startsWith("/") && base !== "/" ? `${base.slice(0, -1)}${input}` : input,
      options,
    );
  }
  if (typeof input !== "string" || !input.startsWith("/") || input.startsWith("//")) {
    return fetch(input, options);
  }
  const backend = bridge
    .getLocalEnvironmentBootstraps()
    .find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
  if (!backend?.httpBaseUrl) throw new Error();
  const origin = new URL(backend.httpBaseUrl);
  const target = new URL(input, origin);
  if (target.origin !== origin.origin) throw new Error();
  const headers = new Headers(options?.headers);
  headers.set("authorization", `Bearer ${await bridge.getLocalEnvironmentBearerToken()}`);
  return fetch(target.href, {
    ...options,
    headers,
    credentials: "omit",
  });
};
