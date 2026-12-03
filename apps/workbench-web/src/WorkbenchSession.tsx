import { getPairingTokenFromUrl, stripPairingTokenFromUrl } from "@t3tools/shared/remote";
import { createContext, useContext, useState, type FormEvent, type ReactNode } from "react";

import type { ProductIdentity } from "./projects/productMounts";
import { workbenchFetch } from "./http";
import { LanguageSelect, useCopy } from "./i18n/LanguageProvider";

const pairingFailure = new Error("Pairing failed");
type SessionProblem = "pairing" | "session" | "connection";

const IdentityContext = createContext<ProductIdentity>({ authenticated: false });
export function useWorkbenchIdentity() {
  return useContext(IdentityContext);
}

async function pair(credential: string) {
  const response = await workbenchFetch("/api/auth/browser-session", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential }),
  });
  if (!response.ok) throw pairingFailure;
}

export async function getInitialSession(
  standalone = false,
): Promise<ProductIdentity & { problem?: SessionProblem }> {
  try {
    if (standalone) {
      const local = await workbenchFetch("/api/auth/local-workbench-session", {
        method: "POST",
        credentials: "same-origin",
      });
      if (!local.ok) return { authenticated: false, problem: "session" };
    }
    const url = new URL(window.location.href);
    const credential = standalone ? undefined : getPairingTokenFromUrl(url);
    if (credential) {
      const clean = stripPairingTokenFromUrl(url);
      const base = import.meta.env.BASE_URL;
      if (base.startsWith("/") && clean.pathname === `${base}pair`) clean.pathname = base;
      window.history.replaceState(window.history.state, "", clean);
      await pair(credential);
    }
    const response = await workbenchFetch("/api/auth/session", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) return { authenticated: false, problem: "session" };
    const session = await response.json();
    return {
      authenticated: session.authenticated === true,
      sessionId: session.sessionId,
      ...(session.authenticated === true &&
        typeof session.requestReplayScope === "string" &&
        session.requestReplayScope && { requestReplayScope: session.requestReplayScope }),
      scopes: session.scopes,
    };
  } catch (error) {
    return {
      authenticated: false,
      problem: error === pairingFailure ? "pairing" : "connection",
    };
  }
}

export function WorkbenchSession({
  initial,
  children,
  standalone = false,
}: {
  initial: Awaited<ReturnType<typeof getInitialSession>>;
  children: ReactNode;
  standalone?: boolean;
}) {
  const [identity, setIdentity] = useState(initial);
  const [problem, setProblem] = useState(initial.problem);
  const t = useCopy();
  const messages = {
    pairing: t(
      "连接失败，请检查配对凭据后重试。",
      "Connection failed. Check your pairing credential and try again.",
    ),
    session: t(
      "无法读取登录状态，请重新连接。",
      "Could not read the sign-in status. Please reconnect.",
    ),
    connection: t("无法连接工作台。", "Could not connect to the workbench."),
  };
  const [busy, setBusy] = useState(false);
  if (identity.authenticated) return <IdentityContext value={identity}>{children}</IdentityContext>;
  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const credential = String(new FormData(event.currentTarget).get("credential") ?? "").trim();
    if ((!standalone && !credential) || busy) return;
    setBusy(true);
    try {
      if (!standalone) await pair(credential);
      const session = await getInitialSession(standalone);
      if (session.authenticated) setIdentity(session);
      else setProblem(session.problem ?? (standalone ? "session" : "pairing"));
    } catch {
      setProblem(standalone ? "connection" : "pairing");
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="workbench-session" data-workbench-ready="connection">
      <form onSubmit={connect}>
        <h1>{t("连接工作台", "Connect to the workbench")}</h1>
        {!standalone && (
          <label>
            {t("配对凭据", "Pairing credential")}
            <input name="credential" type="password" autoComplete="off" required />
          </label>
        )}
        {problem && <p role="alert">{messages[problem]}</p>}
        <button type="submit" disabled={busy}>
          {busy ? t("连接中…", "Connecting…") : t("连接", "Connect")}
        </button>
        <LanguageSelect />
      </form>
    </main>
  );
}
