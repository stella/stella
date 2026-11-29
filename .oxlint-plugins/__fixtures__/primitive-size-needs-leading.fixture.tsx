// Passive regression fixture for
// `primitive-size-needs-leading/primitive-size-needs-leading`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

import { PopoverTitle } from "@stll/ui/popover";
import { TableCell } from "@stll/ui/table";
import { cn } from "@stll/ui/utils";

const extra = "";

// --- Flagged: a caller size without its line height ---
export const _a = () => (
  // oxlint-disable-next-line primitive-size-needs-leading/primitive-size-needs-leading
  <TableCell className="text-xs">cell</TableCell>
);
export const _b = () => (
  // oxlint-disable-next-line primitive-size-needs-leading/primitive-size-needs-leading
  <PopoverTitle className={cn("text-sm font-medium", extra)}>title</PopoverTitle>
);

// --- Allowed: the line height stated, a variant size, or no size ---
// expect-clean: primitive-size-needs-leading/primitive-size-needs-leading
export const _c = () => (
  <TableCell className="text-xs leading-(--text-xs--line-height)">cell</TableCell>
);
export const _d = () => <PopoverTitle className="text-sm/5">title</PopoverTitle>;
export const _e = () => <TableCell className="sm:text-sm">cell</TableCell>;
export const _f = () => <TableCell className="text-end">cell</TableCell>;
