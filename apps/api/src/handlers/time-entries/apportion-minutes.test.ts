import { expect, test } from "bun:test";

import { apportionMinutes } from "@/api/handlers/time-entries/split-durations";

// Whole minutes first, then one each to the largest fractions, the earlier
// part winning a tie. Unlike logged minutes, a part may bill nothing.
test.each([
  [60, [70, 30], [42, 18]],
  [31, [50, 50], [16, 15]],
  [17, [10, 20, 70], [2, 3, 12]],
  [1, [50, 50], [1, 0]],
  [0, [70, 30], [0, 0]],
])("%p billed minutes at %p %% are %p", (total, percentages, minutes) => {
  expect(apportionMinutes(total, percentages)).toEqual(minutes);
});
