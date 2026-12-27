// Passive regression fixture for `no-css-capitals/no-css-capitals`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

// --- Flagged: capitals set through CSS ---
export const _a = () => (
  // oxlint-disable-next-line no-css-capitals/no-css-capitals -- fixture proves the class is rejected on an element
  <p className="text-xs tracking-wide uppercase">Account</p>
);
export const _b = () => (
  // oxlint-disable-next-line no-css-capitals/no-css-capitals -- fixture proves the inline style is rejected
  <p style={{ textTransform: "uppercase" }}>Account</p>
);

// --- Allowed ---
export const _ok1 = ({ language }: { language: string }) => (
  // expect-clean: no-css-capitals/no-css-capitals
  <span className="text-xs">{language.toUpperCase()}</span>
);
// Allowed: prose about capital letters.
export const _ok2 = "Use uppercase AND, OR, NOT";
