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
import { nativeCopy, type Translate } from "./copy";
import {
  readLanguage,
  saveLanguage,
  subscribeLanguage,
  type initialLanguage,
  type LanguageOption,
  type WorkbenchLanguages,
} from "./runtime";

const LanguageContext = createContext<{
  options: readonly LanguageOption[];
  language: string;
  locale: string;
  t: Translate;
  save: typeof saveLanguage;
} | null>(null);

export const useCopy = () => useContext(LanguageContext)?.t ?? nativeCopy;
export const useWorkbenchLocale = () => useContext(LanguageContext)?.locale;

export function LanguageProvider({
  initial,
  languages,
  children,
}: {
  initial: Awaited<ReturnType<typeof initialLanguage>>;
  languages: WorkbenchLanguages;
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
      .then((preference) => languages.load(preference))
      .then((selection) => {
        if (request === generation.current) setSelection(selection);
      })
      .catch(() => undefined);
  }, [languages]);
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
        options: languages.options(t),
        language,
        locale,
        t,
        async save(value) {
          const request = ++generation.current;
          saving.current = true;
          try {
            await saveLanguage(value);
            const selection = await languages.load(value);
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
  const { options, language, t, save } = preference;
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
          value={language}
          disabled={saving}
          onChange={(event) => void change(event.currentTarget.value)}
        >
          {options.map(({ value, label, lang }) => (
            <option key={value} value={value} lang={lang}>
              {label}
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
