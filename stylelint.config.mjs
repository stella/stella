import { createUiStylesStylelintConfig } from "@stll/oxlint-plugin/stylelint-ui-styles";

const uiStyles = createUiStylesStylelintConfig({
  ownerFiles: {
    backdropFilter: ["packages/ui/src/styles/soft-surface.css"],
    shadow: ["packages/ui/src/styles/shadows.css"],
    fontSize: ["packages/ui/src/styles/text-scale-theme.css"],
    easing: ["packages/ui/src/styles/motion-theme.css"],
  },
});

export default {
  ignoreFiles: ["**/generated/**", "**/*.min.css", "**/.astro/**"],
  plugins: uiStyles.plugins,
  reportDescriptionlessDisables: true,
  reportInvalidScopeDisables: true,
  reportNeedlessDisables: true,
  reportUnscopedDisables: true,
  overrides: [
    {
      files: [
        "packages/ui/src/styles/theme.css",
        "apps/landing/src/styles/global.css",
        "apps/landing/src/styles/docs.css",
        "apps/extension/src/entrypoints/popup/theme.gen.css",
        "apps/mobile/ui-theme.gen.css",
      ],
      rules: {
        "color-named": null,
        "color-no-hex": null,
        "function-disallowed-list": null,
      },
    },
    {
      files: ["packages/decision-reader/**/*.css"],
      rules: {
        "declaration-property-value-allowed-list": [
          {
            "/^-webkit-hyphens$|^hyphens$/": ["manual", "none"],
          },
          {
            message:
              'Decision reader styles must not enable automatic hyphenation. Found "%s: %s".',
          },
        ],
      },
    },
    ...uiStyles.overrides,
  ],
  rules: {
    ...uiStyles.rules,
    "color-named": [
      "never",
      {
        message:
          "Named colour: use a theme token (`var(--token)`, `var(--color-white)`, `var(--color-black)`). Raw colours live only in the theme stylesheets (DESIGN.md, Colour Discipline).",
      },
    ],
    "color-no-hex": [
      true,
      {
        message:
          "Raw hex colour: use a theme token (`var(--token)`). Raw colours live only in the theme stylesheets (DESIGN.md, Colour Discipline).",
      },
    ],
    "color-no-invalid-hex": true,
    "declaration-block-no-duplicate-properties": [
      true,
      {
        ignore: ["consecutive-duplicates-with-different-values"],
      },
    ],
    "declaration-property-value-disallowed-list": [
      {
        "text-transform": ["/uppercase/i"],
        "/^(-webkit-)?text-decoration(-style)?$/": ["/\\bdotted\\b/i"],
        "/^transition(-property)?$/": [
          "/(^|[\\s,])all([\\s,]|$)/",
          "/(^|[\\s,])(min-|max-)?(width|height|top|right|bottom|left|inset|margin|padding|flex-basis|font-size)(-[a-z-]+)?([\\s,]|$)/",
        ],
      },
      {
        message:
          'conventions-ux: never transition `all` or a layout property (layout motion forces a recalculation on every frame), never set text in capitals (write a code\'s capitals in its value), and never draw a dotted underline (`DottedDetail` from `@stll/ui/dotted-detail` owns it). Found "%s: %s".',
      },
    ],
    "declaration-property-value-no-unknown": true,
    "value-no-invalid": true,
    "function-disallowed-list": [
      [
        "rgb",
        "rgba",
        "hsl",
        "hsla",
        "hwb",
        "lab",
        "lch",
        "oklab",
        "oklch",
        "color",
        "device-cmyk",
      ],
      {
        message:
          "Raw colour function: use a theme token, or `color-mix()` over tokens. Raw colours live only in the theme stylesheets (DESIGN.md, Colour Discipline).",
      },
    ],
    "property-no-unknown": true,
    "rule-selector-property-disallowed-list": [
      {
        "/\\[\\s*data-slot\\s*[*~|^$]?=\\s*['\"]?(composer-veil|docked-chat-column)\\b/i":
          ["/^(background(-.*)?|display|(-webkit-)?backdrop-filter)$/i"],
        "/^\\s*(from|to|-?\\d+(\\.\\d+)?%)(\\s*,\\s*(from|to|-?\\d+(\\.\\d+)?%))*\\s*$/":
          [
            "/^(min-|max-)?(width|height|top|right|bottom|left|inset|margin|padding|flex-basis|font-size)(-[a-z-]+)?$/",
          ],
      },
      {
        message:
          "conventions-ux (Interactions & Animations): animate transform and opacity only. DockedComposer owns the floating bar and its veil. Found `%s` setting `%s`.",
      },
    ],
    "media-feature-name-value-allowed-list": [
      {
        "/^(any-)?hover$/": ["hover"],
      },
      {
        message:
          'conventions-ux (Interactions & Animations): keep touch reveals on the `pointer-coarse` query, not `hover: none`. Found "(%s: %s)".',
      },
    ],
    "selector-no-unmatchable": true,
    "unit-disallowed-list": [
      ["vh"],
      {
        message:
          "conventions-ux (Viewport & Responsive): `vh` resolves against the largest viewport and ignores mobile browser chrome. Use `dvh`, or `svh` for a length that must not move while the toolbar collapses.",
      },
    ],
  },
};
