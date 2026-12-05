// Passive regression fixture for
// `responsive-grid-base-columns/responsive-grid-base-columns`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

// --- Flagged: columns only from a breakpoint, an implicit `auto` below it ---
export const _a = () => (
  // oxlint-disable-next-line responsive-grid-base-columns/responsive-grid-base-columns
  <div className="grid gap-3 md:grid-cols-3" />
);
export const _b = () => (
  // oxlint-disable-next-line responsive-grid-base-columns/responsive-grid-base-columns
  <div className="col-span-full grid gap-3 md:grid-cols-subgrid" />
);
export const _c = () => (
  // oxlint-disable-next-line responsive-grid-base-columns/responsive-grid-base-columns
  <div className="grid gap-4 @md:grid-cols-2" />
);

// --- Allowed: the narrow columns are named ---
export const _ok1 = () => (
  // expect-clean: responsive-grid-base-columns/responsive-grid-base-columns
  <div className="grid grid-cols-1 gap-3 md:grid-cols-3" />
);
// Allowed: no responsive columns at all.
export const _ok2 = () => <div className="grid gap-1.5" />;
// Allowed: a max-width variant names the narrow columns.
export const _ok3 = () => (
  <div className="grid max-lg:grid-cols-1 lg:grid-cols-2" />
);
// Allowed: not a grid below the breakpoint.
export const _ok4 = () => <div className="md:grid md:grid-cols-2" />;
