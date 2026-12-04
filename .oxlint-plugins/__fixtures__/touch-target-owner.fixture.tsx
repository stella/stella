// Passive regression fixture for `touch-target-owner/touch-target-owner`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

// --- Flagged: a touch reach written by hand ---
export const _a = () => (
  // oxlint-disable-next-line touch-target-owner/touch-target-owner
  <span className="relative pointer-coarse:after:absolute pointer-coarse:after:min-h-11" />
);
export const _b = () => (
  // oxlint-disable-next-line touch-target-owner/touch-target-owner
  <span className="relative after:absolute after:-inset-2 md:after:hidden" />
);

// --- Allowed ---
export const _ok1 = () => (
  // expect-clean: touch-target-owner/touch-target-owner
  <span className="relative pointer-fine:after:absolute pointer-fine:after:-inset-x-2" />
);
// Allowed: a stretched link covers its card, reaching nowhere past it.
export const _ok2 = () => <span className="after:absolute after:inset-0" />;
// Allowed: a control drawn at a finger's size.
export const _ok3 = () => <span className="pointer-coarse:min-h-11" />;
