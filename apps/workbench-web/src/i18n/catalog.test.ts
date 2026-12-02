/// <reference types="vite/client" />
import { expect, it } from "vite-plus/test";
import gtConfig from "../../../web/gt.config.json";
import { hostedCatalogs as catalogs } from "./hosted";

const sources = import.meta.glob<string>(
  ["../**/*.{ts,tsx}", "../../features/**/*.{ts,tsx}", "!**/*.test.{ts,tsx}"],
  { eager: true, query: "?raw", import: "default" },
);
const literal = String.raw`"(?:[^"\\]|\\.)*"`;
const literalCall = new RegExp(
  String.raw`\b(?:t|translate|this\.copy|translateRef\.current)\(\s*(?:${literal}|instance\.statusBadge),\s*(${literal})`,
  "g",
);
const goalCopyPair = new RegExp(
  String.raw`\[\s*${literal},\s*\[\s*${literal},\s*(${literal})\s*,?\s*\]\s*,?\s*\]`,
  "g",
);

function placeholders(value: string) {
  return (value.match(/\{\w+\}/g) ?? []).sort();
}

it("covers hosted workbench source copy with matching placeholders in every locale", () => {
  const sourceKeys = new Set<string>();
  for (const [file, source] of Object.entries(sources)) {
    for (const match of source.matchAll(literalCall)) sourceKeys.add(JSON.parse(match[1]!));
    if (file.endsWith("/RootGoalContent.tsx")) {
      for (const match of source.matchAll(goalCopyPair)) sourceKeys.add(JSON.parse(match[1]!));
    }
  }

  expect(Object.keys(catalogs).sort()).toEqual(
    gtConfig.locales.filter((locale) => locale !== "zh").sort(),
  );
  expect(sourceKeys.size).toBeGreaterThan(0);
  const referenceKeys = Object.keys(catalogs.fr!).sort();
  for (const [locale, catalog] of Object.entries(catalogs)) {
    expect(Object.keys(catalog).sort(), locale).toEqual(referenceKeys);
    expect([...sourceKeys].filter((key) => !Object.hasOwn(catalog, key)).sort(), locale).toEqual(
      [],
    );
    const invalid = Object.entries(catalog).flatMap(([source, translation]) =>
      translation?.trim() && placeholders(source).join() === placeholders(translation).join()
        ? []
        : [source],
    );
    expect(invalid, `${locale}: empty translation or changed placeholders`).toEqual([]);
  }
});
