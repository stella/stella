export type DocSource = {
  dependencies: readonly [string, ...string[]];
  markdownPages?: {
    pathIncludes: string;
    rewrite: "append-md" | "replace-html-with-md";
  };
  url: string;
};

export type NoLlmsTxtExclusion = {
  checkedAt: string;
  dependency: string;
  explanation: string;
  expiresAt: string;
  reason: "no-llms-txt";
};

export const DOC_SOURCES = {
  AGUI: {
    dependencies: ["@ag-ui/core"],
    url: "https://docs.ag-ui.com/llms.txt",
  },
  Zod: {
    dependencies: ["zod"],
    url: "https://zod.dev/llms.txt",
  },
  Anthropic: {
    dependencies: ["@anthropic-ai/sdk"],
    url: "https://platform.claude.com/llms.txt",
  },
  OpenAI: {
    dependencies: ["openai"],
    url: "https://developers.openai.com/llms.txt",
  },
  OpenRouter: {
    dependencies: ["@openrouter/sdk"],
    url: "https://openrouter.ai/docs/llms.txt",
  },
  Drizzle: {
    dependencies: ["drizzle-orm", "drizzle-kit"],
    url: "https://orm.drizzle.team/llms.txt",
  },
  TanStack: {
    dependencies: [
      "@tanstack/ai",
      "@tanstack/ai-anthropic",
      "@tanstack/ai-bedrock",
      "@tanstack/ai-client",
      "@tanstack/ai-code-mode",
      "@tanstack/ai-codex",
      "@tanstack/ai-gemini",
      "@tanstack/ai-mcp",
      "@tanstack/ai-mistral",
      "@tanstack/ai-openai",
      "@tanstack/ai-openrouter",
      "@tanstack/ai-persistence",
      "@tanstack/ai-sandbox",
      "@tanstack/charts",
      "@tanstack/devtools-vite",
      "@tanstack/eslint-plugin-router",
      "@tanstack/hotkeys",
      "@tanstack/react-devtools",
      "@tanstack/react-form",
      "@tanstack/react-hotkeys",
      "@tanstack/react-router",
      "@tanstack/react-router-devtools",
      "@tanstack/react-table",
      "@tanstack/react-table-devtools",
      "@tanstack/react-virtual",
      "@tanstack/router-generator",
      "@tanstack/table-core",
    ],
    markdownPages: {
      pathIncludes: "/docs/",
      rewrite: "append-md",
    },
    url: "https://tanstack.com/llms.txt",
  },
  TanStackQuery: {
    dependencies: [
      "@tanstack/eslint-plugin-query",
      "@tanstack/react-query",
      "@tanstack/react-query-devtools",
      "@tanstack/react-router-ssr-query",
    ],
    markdownPages: {
      pathIncludes: "/docs/",
      rewrite: "append-md",
    },
    url: "https://tanstack.com/query/latest/llms.txt",
  },
  TanStackStart: {
    dependencies: ["@tanstack/react-start"],
    markdownPages: {
      pathIncludes: "/docs/",
      rewrite: "append-md",
    },
    url: "https://tanstack.com/start/latest/llms.txt",
  },
  React: {
    dependencies: ["react", "react-dom", "@types/react", "@types/react-dom"],
    url: "https://react.dev/llms.txt",
  },
  BaseUI: {
    dependencies: ["@base-ui/react"],
    url: "https://base-ui.com/llms.txt",
  },
  Valibot: {
    dependencies: ["valibot", "@valibot/to-json-schema"],
    url: "https://valibot.dev/llms.txt",
  },
  TipTap: {
    dependencies: [
      "@tiptap/core",
      "@tiptap/extension-bold",
      "@tiptap/extension-document",
      "@tiptap/extension-hard-break",
      "@tiptap/extension-heading",
      "@tiptap/extension-italic",
      "@tiptap/extension-list",
      "@tiptap/extension-mention",
      "@tiptap/extension-paragraph",
      "@tiptap/extension-text",
      "@tiptap/extensions",
      "@tiptap/pm",
      "@tiptap/react",
      "@tiptap/suggestion",
      "@hocuspocus/extension-redis",
      "@hocuspocus/provider",
      "@hocuspocus/server",
    ],
    url: "https://tiptap.dev/docs/llms.txt",
  },
  Tauri: {
    dependencies: ["@tauri-apps/api", "@tauri-apps/cli"],
    url: "https://v2.tauri.app/llms.txt",
  },
  Vite: {
    dependencies: ["vite", "@vitejs/plugin-react"],
    url: "https://vite.dev/llms.txt",
  },
  Expo: {
    dependencies: [
      "@expo-google-fonts/dm-sans",
      "@expo/fingerprint",
      "@expo/ui",
      "@expo/vector-icons",
      "expo",
      "expo-asset",
      "expo-audio",
      "expo-constants",
      "expo-crypto",
      "expo-dev-client",
      "expo-document-picker",
      "expo-doctor",
      "expo-file-system",
      "expo-font",
      "expo-glass-effect",
      "expo-notifications",
      "expo-linking",
      "expo-router",
      "expo-secure-store",
      "expo-status-bar",
      "expo-system-ui",
      "expo-updates",
      "expo-web-browser",
      "expo-widgets",
      "react-native-safe-area-context",
      "react-native-screens",
      "react-native-svg",
    ],
    url: "https://docs.expo.dev/llms.txt",
  },
  ReactNative: {
    dependencies: ["react-native"],
    url: "https://reactnative.dev/llms.txt",
  },
  MCP: {
    dependencies: [
      "@modelcontextprotocol/client",
      "@modelcontextprotocol/ext-apps",
      "@modelcontextprotocol/server",
    ],
    url: "https://modelcontextprotocol.io/llms.txt",
  },
  AWSSDK: {
    dependencies: [
      "@aws-sdk/client-bedrock-runtime",
      "@aws-sdk/client-s3",
      "@aws-sdk/client-ssm",
      "@aws-sdk/client-sts",
      "@aws-sdk/s3-request-presigner",
      "@smithy/fetch-http-handler",
    ],
    url: "https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/llms.txt",
  },
  Bun: {
    dependencies: ["bun-types"],
    url: "https://bun.sh/llms.txt",
  },
  BetterAuth: {
    dependencies: [
      "better-auth",
      "@better-auth/api-key",
      "@better-auth/core",
      "@better-auth/oauth-provider",
      "@better-auth/cimd",
      "@better-auth/scim",
      "@better-auth/sso",
    ],
    url: "https://better-auth.com/llms.txt",
  },
  Turborepo: {
    dependencies: ["turbo"],
    url: "https://turborepo.dev/llms.txt",
  },
  PostHog: {
    dependencies: ["posthog-js"],
    url: "https://posthog.com/llms.txt",
  },
  Zustand: {
    dependencies: ["zustand"],
    url: "https://zustand.docs.pmnd.rs/llms.txt",
  },
  Oxlint: {
    dependencies: [
      "oxlint",
      "@oxlint/plugins",
      "oxc-parser",
      "oxc-transform-react",
      "oxlint-tsgolint",
    ],
    markdownPages: {
      pathIncludes: "/docs/",
      rewrite: "replace-html-with-md",
    },
    url: "https://oxc.rs/llms.txt",
  },
  Streamdown: {
    dependencies: ["streamdown", "@streamdown/cjk", "@streamdown/math"],
    url: "https://streamdown.dev/llms.txt",
  },
  BetterResult: {
    dependencies: ["better-result"],
    url: "https://better-result.dev/llms.txt",
  },
  BullMQ: {
    dependencies: ["bullmq"],
    url: "https://bullmq.io/llms.txt",
  },
  Crossws: {
    dependencies: ["crossws"],
    url: "https://crossws.h3.dev/llms.txt",
  },
  FastCheck: {
    dependencies: ["fast-check"],
    url: "https://fast-check.dev/llms.txt",
  },
  Fontsource: {
    dependencies: ["@fontsource-variable/source-serif-4"],
    url: "https://fontsource.org/llms.txt",
  },
  Lucide: {
    dependencies: ["lucide-react", "lucide-react-native", "lucide-static"],
    url: "https://lucide.dev/llms.txt",
  },
  Tsdown: {
    dependencies: ["tsdown"],
    url: "https://tsdown.dev/llms.txt",
  },
  WXT: {
    dependencies: ["wxt"],
    url: "https://wxt.dev/llms.txt",
  },
  Yjs: {
    dependencies: ["yjs", "y-protocols"],
    url: "https://docs.yjs.dev/llms.txt",
  },
  OxlintTailwind: {
    dependencies: ["oxlint-tailwindcss"],
    url: "https://oxlint-tailwindcss.pages.dev/llms.txt",
  },
  GeminiAPI: {
    dependencies: ["@google/genai"],
    url: "https://ai.google.dev/gemini-api/docs/llms.txt",
  },
  ClassVarianceAuthority: {
    dependencies: ["class-variance-authority"],
    url: "https://cva.style/llms.txt",
  },
  Lefthook: {
    dependencies: ["lefthook"],
    url: "https://lefthook.dev/llms.txt",
  },
  AgentDevice: {
    dependencies: ["agent-device"],
    url: "https://agent-device.dev/llms.txt",
  },
  Uniwind: {
    dependencies: ["uniwind"],
    url: "https://docs.uniwind.dev/llms.txt",
  },
  "@embedpdf/pdfium": {
    dependencies: ["@embedpdf/pdfium"],
    url: "https://www.embedpdf.com/llms.txt",
  },
  "@silurus/ooxml": {
    dependencies: ["@silurus/ooxml"],
    url: "https://ooxml.silurus.dev/llms.txt",
  },
  "driver.js": {
    dependencies: ["driver.js"],
    url: "https://driverjs.com/llms.txt",
  },
} as const satisfies Record<string, DocSource>;

// The waiver recheck reads the first URL an explanation names, so that is the
// documentation's own llms.txt location where the project has a site. Each
// entry writes its own dates: the recheck then renews it whatever the others
// answer.
export const DOC_SOURCE_EXCLUSIONS = [
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@astrojs/check",
    explanation:
      "https://raw.githubusercontent.com/withastro/astro/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@astrojs/react",
    explanation:
      "https://docs.astro.build/llms.txt and https://docs.astro.build/en/guides/integrations-guide/react/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@astrojs/sitemap",
    explanation:
      "https://docs.astro.build/llms.txt and https://docs.astro.build/en/guides/integrations-guide/sitemap/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@astrojs/starlight",
    explanation:
      "https://starlight.astro.build/llms.txt and https://starlight.astro.build/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  // https://atlassian.design/llms.txt covers the design system components, not
  // Pragmatic drag and drop.
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@atlaskit/pragmatic-drag-and-drop",
    explanation:
      "https://atlassian.design/components/pragmatic-drag-and-drop/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@atlaskit/pragmatic-drag-and-drop-auto-scroll",
    explanation:
      "https://atlassian.design/components/pragmatic-drag-and-drop/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@atlaskit/pragmatic-drag-and-drop-hitbox",
    explanation:
      "https://atlassian.design/components/pragmatic-drag-and-drop/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@atlaskit/pragmatic-drag-and-drop-live-region",
    explanation:
      "https://atlassian.design/components/pragmatic-drag-and-drop/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@babel/core",
    explanation:
      "https://babel.dev/llms.txt and https://babel.dev/docs/en/next/babel-core/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@changesets/changelog-github",
    explanation:
      "https://raw.githubusercontent.com/changesets/changesets/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@changesets/cli",
    explanation:
      "https://changesets.dev/llms.txt and https://changesets.dev/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@electric-sql/pglite",
    explanation:
      "https://pglite.dev/llms.txt and https://pglite.dev/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@emnapi/core",
    explanation:
      "https://emnapi.netlify.app/llms.txt and https://raw.githubusercontent.com/toyobayashi/emnapi/main/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@emnapi/runtime",
    explanation:
      "https://emnapi.netlify.app/llms.txt and https://raw.githubusercontent.com/toyobayashi/emnapi/main/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@firecrawl/anydoc",
    explanation:
      "https://raw.githubusercontent.com/firecrawl/anydoc/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@formatjs/icu-messageformat-parser",
    explanation:
      "https://raw.githubusercontent.com/formatjs/formatjs/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@formatjs/intl-pluralrules",
    explanation:
      "https://formatjs.github.io/llms.txt and https://raw.githubusercontent.com/formatjs/formatjs/HEAD/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@happy-dom/global-registrator",
    explanation:
      "https://raw.githubusercontent.com/capricorn86/happy-dom/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@jitl/quickjs-wasmfile-release-asyncify",
    explanation:
      "https://raw.githubusercontent.com/justjake/quickjs-emscripten/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@libpdf/core",
    explanation:
      "https://libpdf.documenso.com/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@litko/yara-x",
    explanation:
      "https://raw.githubusercontent.com/cawalch/node-yara-x/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@mcp-ui/client",
    explanation:
      "https://mcpui.dev/llms.txt and https://raw.githubusercontent.com/MCP-UI-Org/mcp-ui/HEAD/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@neftaly/editcontext-polyfill",
    explanation:
      "https://neftaly.com/editcontext-polyfill/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@playwright/test",
    explanation:
      "https://playwright.dev/llms.txt and https://playwright.dev/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@resvg/resvg-js",
    explanation:
      "https://raw.githubusercontent.com/yisibl/resvg-js/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@shadcn/lint",
    explanation:
      "https://raw.githubusercontent.com/shadcn-ui/lint/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@stricli/core",
    explanation:
      "https://raw.githubusercontent.com/bloomberg/stricli/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@t3-oss/env-core",
    explanation:
      "https://raw.githubusercontent.com/t3-oss/t3-env/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@tailwindcss/vite",
    explanation:
      "https://tailwindcss.com/llms.txt and https://tailwindcss.com/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@testing-library/dom",
    explanation:
      "https://raw.githubusercontent.com/testing-library/dom-testing-library/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@testing-library/react",
    explanation:
      "https://raw.githubusercontent.com/testing-library/react-testing-library/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@types/chrome",
    explanation:
      "https://raw.githubusercontent.com/DefinitelyTyped/DefinitelyTyped/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@types/hast",
    explanation:
      "https://raw.githubusercontent.com/DefinitelyTyped/DefinitelyTyped/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@types/node",
    explanation:
      "https://raw.githubusercontent.com/DefinitelyTyped/DefinitelyTyped/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@vscode/markdown-editor",
    explanation:
      "https://raw.githubusercontent.com/microsoft/vscode-packages/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@vscode/observables",
    explanation:
      "https://raw.githubusercontent.com/microsoft/vscode-packages/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "astro",
    explanation:
      "https://docs.astro.build/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "cheerio",
    explanation:
      "https://cheerio.js.org/llms.txt and https://cheerio.js.org/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "clsx",
    explanation:
      "https://raw.githubusercontent.com/lukeed/clsx/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "cobe",
    explanation:
      "https://raw.githubusercontent.com/shuding/cobe/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "diff",
    explanation:
      "https://raw.githubusercontent.com/kpdecker/jsdiff/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "disposable-email-domains-js",
    explanation:
      "https://raw.githubusercontent.com/mziyut/disposable-email-domains-js/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "domhandler",
    explanation:
      "https://raw.githubusercontent.com/fb55/domhandler/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "entities",
    explanation:
      "https://raw.githubusercontent.com/fb55/entities/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "eslint",
    explanation:
      "https://eslint.org/llms.txt and https://eslint.org/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "franc",
    explanation:
      "https://raw.githubusercontent.com/wooorm/franc/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "happy-dom",
    explanation:
      "https://raw.githubusercontent.com/capricorn86/happy-dom/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "immer",
    explanation:
      "https://raw.githubusercontent.com/immerjs/immer/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "input-otp",
    explanation:
      "https://input-otp.rodz.dev/llms.txt and https://input-otp.rodz.dev/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "ioredis",
    explanation:
      "https://raw.githubusercontent.com/redis/ioredis/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "jose",
    explanation:
      "https://raw.githubusercontent.com/panva/jose/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "katex",
    explanation:
      "https://katex.org/llms.txt and https://katex.org/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "knip",
    explanation:
      "https://knip.dev/llms.txt and https://knip.dev/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "lightningcss",
    explanation:
      "https://lightningcss.dev/llms.txt and https://raw.githubusercontent.com/parcel-bundler/lightningcss/HEAD/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "nodemailer",
    explanation:
      "https://nodemailer.com/llms.txt and https://nodemailer.com/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "onnxruntime-node",
    explanation:
      "https://raw.githubusercontent.com/Microsoft/onnxruntime/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "parse5",
    explanation:
      "https://parse5.js.org/llms.txt and https://parse5.js.org/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "parse5-htmlparser2-tree-adapter",
    explanation:
      "https://parse5.js.org/llms.txt and https://parse5.js.org/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "pdfjs-dist",
    explanation:
      "https://mozilla.github.io/llms.txt and https://mozilla.github.io/pdf.js/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "postal-mime",
    explanation:
      "https://postal-mime.postalsys.com/llms.txt and https://postal-mime.postalsys.com/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prism-react-renderer",
    explanation:
      "https://raw.githubusercontent.com/FormidableLabs/prism-react-renderer/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "quickjs-emscripten-core",
    explanation:
      "https://raw.githubusercontent.com/justjake/quickjs-emscripten/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "re2-wasm",
    explanation:
      "https://raw.githubusercontent.com/google/re2-wasm/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "react-native-web",
    explanation:
      "https://raw.githubusercontent.com/necolas/react-native-web/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "rollup-plugin-visualizer",
    explanation:
      "https://raw.githubusercontent.com/btd/rollup-plugin-visualizer/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "saxes",
    explanation:
      "https://raw.githubusercontent.com/lddubeau/saxes/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "scslre",
    explanation:
      "https://raw.githubusercontent.com/RunDevelopment/scslre/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "sharp",
    explanation:
      "https://sharp.pixelplumbing.com/llms.txt and https://raw.githubusercontent.com/lovell/sharp/HEAD/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "sherif",
    explanation:
      "https://raw.githubusercontent.com/QuiiBz/sherif/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "slimdom",
    explanation:
      "https://raw.githubusercontent.com/bwrrp/slimdom/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "squawk-cli",
    explanation:
      "https://raw.githubusercontent.com/sbdchd/squawk/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "ssf",
    explanation:
      "https://docs.sheetjs.com/llms.txt and https://sheetjs.com/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "tailwind-merge",
    explanation:
      "https://raw.githubusercontent.com/dcastil/tailwind-merge/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "tailwindcss",
    explanation:
      "https://tailwindcss.com/llms.txt and https://tailwindcss.com/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "tw-animate-css",
    explanation:
      "https://raw.githubusercontent.com/Wombosvideo/tw-animate-css/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "tsrs",
    explanation:
      "https://raw.githubusercontent.com/oxc-project/tsrs/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "typescript",
    explanation:
      "https://www.typescriptlang.org/llms.txt and https://www.typescriptlang.org/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "typescript6",
    explanation:
      "https://www.typescriptlang.org/llms.txt and https://raw.githubusercontent.com/microsoft/TypeScript/HEAD/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "unified",
    explanation:
      "https://unifiedjs.com/llms.txt and https://unifiedjs.com/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "uqr",
    explanation:
      "https://raw.githubusercontent.com/unjs/uqr/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "use-debounce",
    explanation:
      "https://raw.githubusercontent.com/xnimorz/use-debounce/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "icu-minify",
    explanation:
      "https://raw.githubusercontent.com/amannn/next-intl/HEAD/llms.txt and https://raw.githubusercontent.com/amannn/next-intl/HEAD/packages/icu-minify/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "use-intl",
    explanation:
      "https://next-intl.dev/llms.txt and https://next-intl.dev/docs/llms.txt return no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "uuid",
    explanation:
      "https://raw.githubusercontent.com/uuidjs/uuid/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "xmllint-wasm",
    explanation:
      "https://raw.githubusercontent.com/noppa/xmllint-wasm/HEAD/llms.txt returns no llms.txt. Use the project's own documentation directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-11T00:00:00.000Z",
    dependency: "@anomaly/tear",
    explanation:
      "https://raw.githubusercontent.com/anomalyco/tear/dev/llms.txt returns 404. Use the book under https://github.com/anomalyco/tear/tree/dev/web/book/src/content/docs and the package's bundled skill directly.",
    expiresAt: "2027-01-10T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-07T00:00:00.000Z",
    dependency: "@resvg/resvg-wasm",
    explanation:
      "https://raw.githubusercontent.com/yisibl/resvg-js/HEAD/llms.txt returns 404. See the WebAssembly build's README at https://github.com/yisibl/resvg-js/blob/HEAD/wasm/README.md and the type declarations in the package.",
    expiresAt: "2027-01-06T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-01T00:00:00.000Z",
    dependency: "unicode-segmenter",
    explanation:
      "https://raw.githubusercontent.com/cometkim/unicode-segmenter/HEAD/llms.txt returns 404. See the grapheme API in the repository README at https://github.com/cometkim/unicode-segmenter.",
    expiresAt: "2026-12-31T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-11-30T00:00:00.000Z",
    dependency: "samlify",
    explanation:
      "https://samlify.js.org/llms.txt and https://raw.githubusercontent.com/tngan/samlify/master/llms.txt return 404. Use the documentation at https://samlify.js.org and the type declarations in the package directly.",
    expiresAt: "2026-12-30T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-11-22T00:00:00.000Z",
    dependency: "utif2",
    explanation:
      "https://raw.githubusercontent.com/photopea/UTIF.js/HEAD/llms.txt and https://raw.githubusercontent.com/photopea/UTIF.js/master/llms.txt return 404. Use the README and UTIF.d.ts in https://github.com/photopea/UTIF.js directly.",
    expiresAt: "2026-12-22T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@dnd-kit/core",
    explanation:
      "https://raw.githubusercontent.com/clauderic/dnd-kit/master/llms.txt returns 404; https://dndkit.com/llms.txt and https://docs.dndkit.com/llms.txt reject retrieval with 403. No retrievable index was found. Use the official legacy API reference at https://dndkit.com/legacy/ directly for the retained Kanban consumer contract.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@dnd-kit/sortable",
    explanation:
      "https://raw.githubusercontent.com/clauderic/dnd-kit/master/llms.txt returns 404; https://dndkit.com/llms.txt and https://docs.dndkit.com/llms.txt reject retrieval with 403. No retrievable index was found. Use the official legacy API reference at https://dndkit.com/legacy/ directly for the retained Kanban consumer contract.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-commands",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-dropcursor",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-gapcursor",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-history",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-keymap",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-model",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-state",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-tables",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-transform",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "prosemirror-view",
    explanation:
      "https://prosemirror.net/llms.txt and https://prosemirror.net/docs/llms.txt return 404. Use the official guide and package API reference at https://prosemirror.net/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-08T00:00:00.000Z",
    dependency: "@mdn/browser-compat-data",
    explanation:
      "https://raw.githubusercontent.com/mdn/browser-compat-data/HEAD/llms.txt and https://developer.mozilla.org/llms.txt return 404. The package ships data only (browser support per feature, read at build time by the supported browser check); use the schema at https://github.com/mdn/browser-compat-data/blob/main/schemas/compat-data-schema.md directly.",
    expiresAt: "2027-01-07T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-08T00:00:00.000Z",
    dependency: "baseline-browser-mapping",
    explanation:
      "https://raw.githubusercontent.com/web-platform-dx/baseline-browser-mapping/HEAD/llms.txt and https://web-platform-dx.github.io/baseline-browser-mapping/llms.txt return 404. The package ships data only (Baseline browser versions, read at build time to derive the browser floor); use the README at https://github.com/web-platform-dx/baseline-browser-mapping directly.",
    expiresAt: "2027-01-07T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "world-atlas",
    explanation:
      "https://raw.githubusercontent.com/topojson/world-atlas/HEAD/llms.txt and https://www.naturalearthdata.com/llms.txt return 404. The package ships data only (Natural Earth TopoJSON); use the README at https://github.com/topojson/world-atlas and the TopoJSON specification at https://github.com/topojson/topojson-specification directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@noble/hashes",
    explanation:
      "The repository's https://raw.githubusercontent.com/paulmillr/noble-hashes/main/llms.txt returns 404. Use the official README and API declarations at https://github.com/paulmillr/noble-hashes directly; the shared SHA-256 owner uses create(), update() and digest() for bounded browser Blob hashing.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "whatwg-fetch",
    explanation:
      "https://github.github.io/fetch/llms.txt and the repository's llms.txt return 404. Use the README at https://github.com/JakeChampion/fetch directly; the iOS app's request tests use only its Headers, Request and Response classes, which React Native installs as globals.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "lzma1",
    explanation:
      "https://xseman.github.io/lzma1/llms.txt and the repository's llms.txt return 404. Use the README and type declarations at https://github.com/xseman/lzma1 directly; PAY by square uses only compress() with explicit lc/lp/pb/dictSize options.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "bysquare",
    explanation:
      "https://raw.githubusercontent.com/xseman/bysquare/master/llms.txt and the typescript/llms.txt path return 404. Use the TypeScript README and API declarations at https://github.com/xseman/bysquare/tree/master/typescript directly; the package is used only as an independent PAY by square decoder in tests.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@types/emscripten",
    explanation:
      "https://emscripten.org/llms.txt returns no llms.txt. Type declarations for the Emscripten runtime that @embedpdf/pdfium's module extends; they have no documentation site of their own. Use the Emscripten API reference at https://emscripten.org/docs/api_reference/ and the declarations directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@myriaddreamin/typst-ts-renderer",
    explanation:
      "https://myriad-dreamin.github.io/typst.ts/llms.txt and https://typst.app/llms.txt return 404. Use the typst.ts guide at https://myriad-dreamin.github.io/typst.ts/cookery/ and the Typst reference at https://typst.app/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@myriaddreamin/typst-ts-web-compiler",
    explanation:
      "https://myriad-dreamin.github.io/typst.ts/llms.txt and https://typst.app/llms.txt return 404. Use the typst.ts guide at https://myriad-dreamin.github.io/typst.ts/cookery/ and the Typst reference at https://typst.app/docs/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "pele",
    explanation:
      "https://pele.run/llms.txt and https://raw.githubusercontent.com/obsidianmd/pele/main/llms.txt return 404. Use the documentation at https://pele.run and the README at https://github.com/obsidianmd/pele#readme directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "shell-quote",
    explanation:
      "https://raw.githubusercontent.com/ljharb/shell-quote/main/llms.txt returns 404. Use the canonical package README at https://github.com/ljharb/shell-quote#readme directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@gdp-ts/core",
    explanation:
      "https://raw.githubusercontent.com/rauchg/gdp-ts/HEAD/llms.txt returns 404. Use the package README at https://github.com/rauchg/gdp-ts#readme directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "d3-scale",
    explanation:
      "https://d3js.org/llms.txt returns 404. Use the official scale API reference at https://d3js.org/d3-scale directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@types/d3-scale",
    explanation:
      "Type declarations for d3-scale have no separate documentation site. https://d3js.org/llms.txt returns 404; use https://d3js.org/d3-scale and the declarations in @types/d3-scale directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@tailwindcss/postcss",
    explanation:
      "https://tailwindcss.com/llms.txt returns 404. Use the PostCSS installation guide at https://tailwindcss.com/docs/installation/using-postcss directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-07T00:00:00.000Z",
    dependency: "@tailwindcss/cli",
    explanation:
      "https://tailwindcss.com/llms.txt and https://tailwindcss.com/docs/llms.txt return 404. Use the CLI installation guide at https://tailwindcss.com/docs/installation/tailwind-cli directly; the Outlook add-in build runs only its --input, --output and --minify options.",
    expiresAt: "2027-01-06T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-07T00:00:00.000Z",
    dependency: "@types/office-js",
    explanation:
      "https://raw.githubusercontent.com/DefinitelyTyped/DefinitelyTyped/HEAD/llms.txt and https://raw.githubusercontent.com/OfficeDev/office-js/HEAD/llms.txt return 404. Use the Outlook add-in API reference at https://learn.microsoft.com/javascript/api/outlook directly, with the declarations in @types/office-js.",
    expiresAt: "2027-01-06T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-07T00:00:00.000Z",
    dependency: "libxml2-wasm",
    explanation:
      "https://jameslan.github.io/libxml2-wasm/llms.txt and the repository's llms.txt return 404. Use the API documentation at https://jameslan.github.io/libxml2-wasm/ directly; the Outlook add-in uses it only to validate its manifest against the Office XML schemas.",
    expiresAt: "2027-01-06T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-07T00:00:00.000Z",
    dependency: "mimetext",
    explanation:
      "https://muratgozel.github.io/MIMEText/llms.txt and the repository's llms.txt return 404. Use the README at https://github.com/muratgozel/MIMEText directly; the Outlook add-in uses it only to assemble an .eml message from a mail item.",
    expiresAt: "2027-01-06T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "playwright-core",
    explanation:
      "https://playwright.dev/llms.txt returns 404. Use the canonical documentation at https://playwright.dev/docs/api/class-browser directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "postcss",
    explanation:
      "https://postcss.org/llms.txt returns 404. Use the API reference at https://postcss.org/api/ directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@sparticuz/chromium-min",
    explanation:
      "https://raw.githubusercontent.com/Sparticuz/chromium/main/llms.txt returns 404. Use the canonical documentation at https://github.com/Sparticuz/chromium directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "mdast-util-from-markdown",
    explanation:
      "https://unifiedjs.com/llms.txt and the canonical repository's raw llms.txt endpoint return 404. Use the parser API at https://github.com/syntax-tree/mdast-util-from-markdown directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "mdast-util-gfm",
    explanation:
      "https://unifiedjs.com/llms.txt and the canonical repository's raw llms.txt endpoint return 404. Use the GFM tree extension API at https://github.com/syntax-tree/mdast-util-gfm directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "micromark-extension-gfm",
    explanation:
      "https://unifiedjs.com/llms.txt and the canonical repository's raw llms.txt endpoint return 404. Use the GFM syntax extension API at https://github.com/micromark/micromark-extension-gfm directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "@standard-schema/spec",
    explanation:
      "https://standardschema.dev/llms.txt returns 404. Use the specification at https://standardschema.dev and the typed interfaces in @standard-schema/spec directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "mailauth",
    explanation:
      "https://raw.githubusercontent.com/postalsys/mailauth/HEAD/llms.txt returns no llms.txt. The canonical repository has no llms.txt (raw endpoint returns 404). Use the authentication API documentation at https://github.com/postalsys/mailauth directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "linkify-it",
    explanation:
      "https://markdown-it.github.io/linkify-it/llms.txt returns no llms.txt. The canonical raw repository and documentation-site llms.txt endpoints return 404. Use the API reference at https://markdown-it.github.io/linkify-it/ and repository documentation at https://github.com/markdown-it/linkify-it directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "tldts",
    explanation:
      "https://raw.githubusercontent.com/remusao/tldts/HEAD/llms.txt returns no llms.txt. The canonical repository has no llms.txt (raw endpoint returns 404). Use the domain parsing API documentation at https://github.com/remusao/tldts directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "ajv",
    explanation:
      "https://ajv.js.org/llms.txt returns 404. Use the API reference at https://ajv.js.org/api.html and the strict-mode rules at https://ajv.js.org/strict-mode.html directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "ajv-formats",
    explanation:
      "https://ajv.js.org/llms.txt returns no llms.txt. The Ajv project publishes no llms.txt. Use the format list in the README at https://github.com/ajv-validator/ajv-formats directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "cldr-misc-full",
    explanation:
      "https://cldr.unicode.org/llms.txt, https://www.unicode.org/llms.txt and the repository llms.txt at https://raw.githubusercontent.com/unicode-org/cldr-json/HEAD/llms.txt return 404. A CLDR JSON data package with no API; the Unicode CLDR project publishes no llms.txt. Use the data layout at https://github.com/unicode-org/cldr-json and the exemplar-character specification at https://unicode.org/reports/tr35/tr35-general.html#Character_Elements directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "asn1js",
    explanation:
      "https://asn1js.org/llms.txt, https://asn1js.org/llms-full.txt, https://asn1js.org/docs/llms.txt and the repository llms.txt return 404; the project publishes no llms.txt. Use the documentation at https://asn1js.org/docs/api/, the README at https://github.com/PeculiarVentures/ASN1.js and the typed API in its package directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "pkijs",
    explanation:
      "https://pkijs.org/llms.txt, https://pkijs.org/llms-full.txt, https://pkijs.org/docs/llms.txt and the repository llms.txt return 404; the project publishes no llms.txt. Use the documentation at https://pkijs.org/docs/installation and https://pkijs.org/docs/api/ and the typed API in its package directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "stylelint",
    explanation:
      "https://stylelint.io/llms.txt returns 404. Use https://stylelint.io/user-guide/rules/ and https://stylelint.io/user-guide/configure/ directly for the CSS correctness configuration.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "isbot",
    explanation:
      "https://raw.githubusercontent.com/omrilotan/isbot/main/llms.txt returns 404 and https://isbot.js.org/llms.txt returns 404. Use the canonical README at https://github.com/omrilotan/isbot#readme directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "hyparquet",
    explanation:
      "https://hyparam.github.io/hyparquet/llms.txt returns 404 and the project publishes no other llms.txt. Use the README at https://github.com/hyparam/hyparquet and the typed API in its package (src/types.d.ts) directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
  {
    checkedAt: "2026-12-15T00:00:00.000Z",
    dependency: "temporal-polyfill",
    explanation:
      "https://raw.githubusercontent.com/fullcalendar/temporal-polyfill/HEAD/llms.txt returns no llms.txt. The package publishes Markdown documentation at https://github.com/fullcalendar/temporal-polyfill and API documentation at https://tc39.es/proposal-temporal/docs/, but neither publishes llms.txt. Use those canonical references directly.",
    expiresAt: "2027-01-14T00:00:00.000Z",
    reason: "no-llms-txt",
  },
] satisfies NoLlmsTxtExclusion[];
