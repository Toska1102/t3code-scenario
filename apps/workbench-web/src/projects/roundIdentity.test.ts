import { expect, it } from "vite-plus/test";

import { currentRoundOrdinal, roundOrdinalAt } from "./roundIdentity";

it("keeps legacy ordinals stable when a new explicit round is prepended", () => {
  const legacy: { roundId: string; ordinal?: number | undefined }[] = [
    { roundId: "a" },
    { roundId: "b" },
    { roundId: "c", ordinal: 1 },
  ];
  expect([0, 1, 2].map((index) => roundOrdinalAt(legacy, index))).toEqual([3, 2, 1]);
  expect(currentRoundOrdinal(legacy)).toBe(4);
  // A newer archived round carries its own ordinal; the legacy rows keep their numbers.
  const mixed: { roundId: string; ordinal?: number | undefined }[] = [
    { roundId: "d", ordinal: 4 },
    ...legacy,
  ];
  expect([0, 1, 2, 3].map((index) => roundOrdinalAt(mixed, index))).toEqual([4, 3, 2, 1]);
  expect(currentRoundOrdinal(mixed)).toBe(5);
});

it("numbers an all-legacy history from the oldest round", () => {
  const legacy: { roundId: string; ordinal?: number | undefined }[] = [
    { roundId: "a" },
    { roundId: "b" },
  ];
  expect([0, 1].map((index) => roundOrdinalAt(legacy, index))).toEqual([2, 1]);
  expect(currentRoundOrdinal(legacy)).toBe(3);
  expect(currentRoundOrdinal([])).toBe(1);
});
