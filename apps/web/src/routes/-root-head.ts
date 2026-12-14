export const THEME_COLOR = "theme-color";

/** The default palette's `--background` per scheme (packages/ui theme.css). */
const THEME_COLOR_META = [
  {
    name: THEME_COLOR,
    media: "(prefers-color-scheme: light)",
    content: "#ffffff",
  },
  {
    name: THEME_COLOR,
    media: "(prefers-color-scheme: dark)",
    content: "#161616",
  },
] as const;

/**
 * `viewport-fit=cover` lets the shell paint under the notch and home
 * indicator; edge-attached surfaces pad with the safe-area insets.
 */
export const VIEWPORT_CONTENT =
  "width=device-width, initial-scale=1.0, viewport-fit=cover";

export const PUBLIC_KNOWLEDGE_META = {
  name: "public-knowledge",
  content: "enabled",
} as const;

export const createRootHead = (publicKnowledgeEnabled: boolean) => ({
  // The charset is __root.tsx's first head child, ahead of the inline
  // scripts; head meta renders after them.
  meta: [
    { name: "viewport", content: VIEWPORT_CONTENT },
    ...THEME_COLOR_META,
    { title: "stella" },
    { name: "robots", content: "noindex,nofollow" },
    ...(publicKnowledgeEnabled ? [PUBLIC_KNOWLEDGE_META] : []),
  ],
  links: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
});
