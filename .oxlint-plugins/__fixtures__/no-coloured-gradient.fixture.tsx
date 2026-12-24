// Passive regression fixture for `no-coloured-gradient/no-coloured-gradient`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

// --- Flagged: a gradient with a colour of its own ---
export const _a = () => (
  // oxlint-disable-next-line no-coloured-gradient/no-coloured-gradient
  <div className="bg-linear-to-b from-primary/20 to-transparent" />
);
export const _b = {
  backgroundImage:
    // oxlint-disable-next-line no-coloured-gradient/no-coloured-gradient
    "linear-gradient(var(--option-blue), transparent)",
};

export const _e = () => (
  <svg>
    {/* oxlint-disable-next-line no-coloured-gradient/no-coloured-gradient */}
    <linearGradient id="rays" />
  </svg>
);

// --- Allowed: a surface fading into itself ---
export const _c = () => (
  // expect-clean: no-coloured-gradient/no-coloured-gradient
  <div className="from-background bg-linear-to-t to-transparent" />
);
// expect-clean: no-coloured-gradient/no-coloured-gradient
export const _d = "[mask-image:linear-gradient(to_bottom,black,transparent)]";
