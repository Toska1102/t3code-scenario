import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import gtConfig from "../../../web/gt.config.json";
import { catalogs } from "./catalog";

const sourceRoot = new URL("../../", import.meta.url);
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

it("covers workbench source copy with matching placeholders in every locale", () => {
  const sourceKeys = new Set<string>();
  for (const folder of ["src", "features"]) {
    const directory = new URL(`${folder}/`, sourceRoot);
    for (const file of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/.test(file) || /\.test\./.test(file)) continue;
      const source = readFileSync(new URL(file, directory), "utf8");
      for (const match of source.matchAll(literalCall)) sourceKeys.add(JSON.parse(match[1]!));
      if (file.endsWith("/RootGoalContent.tsx")) {
        for (const match of source.matchAll(goalCopyPair)) sourceKeys.add(JSON.parse(match[1]!));
      }
    }
  }

  expect(Object.keys(catalogs).sort()).toEqual(
    gtConfig.locales.filter((locale) => locale !== "zh").sort(),
  );
  expect(sourceKeys.size).toBeGreaterThan(0);
  const referenceKeys = Object.keys(catalogs.fr!).sort();
  for (const [locale, catalog] of Object.entries(catalogs)) {
    expect(Object.keys(catalog).sort(), locale).toEqual(referenceKeys);
    expect([...sourceKeys].filter((key) => !Object.hasOwn(catalog, key)).sort(), locale).toEqual([]);
    const invalid = Object.entries(catalog).flatMap(([source, translation]) =>
      translation?.trim() && placeholders(source).join() === placeholders(translation).join()
        ? []
        : [source],
    );
    expect(invalid, `${locale}: empty translation or changed placeholders`).toEqual([]);
  }
});
