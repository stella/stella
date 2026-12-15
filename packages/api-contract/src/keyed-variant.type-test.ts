import * as v from "valibot";

import { keyedVariant } from "./keyed-variant";

const found = v.strictObject({ status: v.literal("found") });
const missing = v.strictObject({ status: v.literal("missing") });
const reviewed = v.strictObject({ status: v.picklist(["upheld", "unknown"]) });

// Each branch stands under a value it accepts; a picklist under each value.
keyedVariant("status", {
  found,
  missing,
  upheld: reviewed,
  unknown: reviewed,
});

keyedVariant("status", {
  found,
  // @ts-expect-error A branch under a value it does not accept fails to compile.
  missing: found,
});

keyedVariant("status", {
  found,
  // @ts-expect-error A picklist branch only stands under its own values.
  missing: reviewed,
});
