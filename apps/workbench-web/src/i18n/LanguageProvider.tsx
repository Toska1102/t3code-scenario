import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { nativeLanguageName, SYSTEM_LANGUAGE } from "../../../web/src/i18n/locales";

import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  loadTranslator,
  readLanguage,
  resolveLanguage,
  saveLanguage,
  subscribeLanguage,
  translator,
} from "./runtime";

const pencilCopy = translator("zh");
const LanguageContext = createContext<{
  language: string;
  t: ReturnType<typeof translator>;
  save: typeof saveLanguage;
} | null>(null);

export const useCopy = () => useContext(LanguageContext)?.t ?? pencilCopy;

async function loadSelection(language: string) {
  const locale = resolveLanguage(language);
  return { language, locale, t: await loadTranslator(locale) };
}

export function LanguageProvider({
  initial,
  children,
}: {
  initial: Awaited<ReturnType<typeof loadSelection>>;
  children: ReactNode;
}) {
  const [{ language, locale, t }, setSelection] = useState(initial);
  const generation = useRef(0);
  const saving = useRef(false);
  const changedDuringSave = useRef(false);
  const refresh = useCallback(() => {
    if (saving.current) {
      changedDuringSave.current = true;
      return;
    }
    const request = ++generation.current;
    void readLanguage()
      .then(loadSelection)
      .then((selection) => {
        if (request === generation.current) setSelection(selection);
      })
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    const unsubscribe = subscribeLanguage(refresh);
    refresh();
    return () => {
      ++generation.current;
      unsubscribe();
    };
  }, [refresh]);
  const title = t("Agent 团队工作台", "Agent Team Workbench");
  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = title;
  }, [locale, title]);
  return (
    <LanguageContext
      value={{
        language,
        t,
        async save(value) {
          const request = ++generation.current;
          saving.current = true;
          try {
            await saveLanguage(value);
            const selection = await loadSelection(value);
            if (request === generation.current) setSelection(selection);
          } finally {
            saving.current = false;
            if (request === generation.current && changedDuringSave.current) {
              changedDuringSave.current = false;
              refresh();
            }
          }
        },
      }}
    >
      {children}
    </LanguageContext>
  );
}

export function LanguageSelect() {
  const preference = useContext(LanguageContext);
  const labelId = useId();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!preference) return null;
  const { language, t, save } = preference;
  async function change(value: string) {
    setSaving(true);
    setFailed(false);
    try {
      await save(value);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="workbench-language">
      <label>
        <span id={labelId}>{t("语言", "Language")}</span>
        <select
          className="workbench-language-picker"
          aria-labelledby={labelId}
          value={SUPPORTED_LOCALES.includes(language) ? language : SYSTEM_LANGUAGE}
          disabled={saving}
          onChange={(event) => void change(event.currentTarget.value)}
        >
          <option value={SYSTEM_LANGUAGE}>{t("系统默认", "System default")}</option>
          {SUPPORTED_LOCALES.map((locale) => (
            <option key={locale} value={locale} lang={locale}>
              {nativeLanguageName(locale)}
            </option>
          ))}
        </select>
      </label>
      {failed && (
        <span role="alert">
          {t("无法保存语言设置。", "Could not save the language preference.")}
        </span>
      )}
    </div>
  );
}

export async function initialLanguage() {
  return loadSelection(await readLanguage().catch(() => DEFAULT_LOCALE));
}
