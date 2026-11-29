import { useEffect, useState } from "react";

import { getInitialSession, WorkbenchSession } from "./WorkbenchSession";
import { installWorkbenchTransport } from "./http";
import { initialLanguage, LanguageProvider } from "./i18n/LanguageProvider";
import { ProductApp } from "./projects/ProductApp";
import "./session.css";

export function EmbeddedWorkbench({ transport }: { transport: typeof fetch }) {
  const [boot, setBoot] = useState<{
    language: Awaited<ReturnType<typeof initialLanguage>>;
    session: Awaited<ReturnType<typeof getInitialSession>>;
  } | null>(null);
  const [error, setError] = useState<unknown>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the hosted transport and cancels its session bootstrap and requests on unmount
  useEffect(() => {
    const controller = new AbortController();
    const restore = installWorkbenchTransport((input, init) =>
      transport(input, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([init.signal, controller.signal])
          : controller.signal,
      }),
    );
    void Promise.all([initialLanguage(), getInitialSession()]).then(
      ([language, session]) => {
        if (!controller.signal.aborted) setBoot({ language, session });
      },
      (cause) => {
        if (!controller.signal.aborted) setError(cause);
      },
    );
    return () => {
      controller.abort();
      restore();
    };
  }, [transport]);
  if (error) throw error;
  if (!boot) return null;
  return (
    <LanguageProvider initial={boot.language}>
      <WorkbenchSession initial={boot.session}>
        <ProductApp />
      </WorkbenchSession>
    </LanguageProvider>
  );
}
