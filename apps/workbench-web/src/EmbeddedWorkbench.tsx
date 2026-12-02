import { useEffect, useState } from "react";

import { getInitialSession, WorkbenchSession } from "./WorkbenchSession";
import { installWorkbenchTransport } from "./http";
import { hostedLanguages } from "./i18n/hosted";
import { LanguageProvider } from "./i18n/LanguageProvider";
import { initialLanguage } from "./i18n/runtime";
import { ProductApp } from "./projects/ProductApp";
import "./session.css";

export function EmbeddedWorkbench({ transport }: { transport: typeof fetch }) {
  const [boot, setBoot] = useState<{
    language: Awaited<ReturnType<typeof initialLanguage>>;
    session: Awaited<ReturnType<typeof getInitialSession>>;
  } | null>(null);
  const [error, setError] = useState<unknown>();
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
    void Promise.all([initialLanguage(hostedLanguages), getInitialSession()]).then(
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
    <LanguageProvider initial={boot.language} languages={hostedLanguages}>
      <WorkbenchSession initial={boot.session}>
        <ProductApp />
      </WorkbenchSession>
    </LanguageProvider>
  );
}
