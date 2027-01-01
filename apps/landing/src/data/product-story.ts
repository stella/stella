import type { TranslationKey } from "../i18n/utils";

type SceneWindowLabelKey = Extract<
  TranslationKey,
  | "story.bringEditorToFront"
  | "story.bringTerminalToFront"
  | "story.bringWorkspaceToFront"
>;

const productStorySceneIds = [
  "workspace",
  "review",
  "review-citation",
  "editor",
  "agent",
  "cli",
  "templates",
  "template-fill",
] as const;

export type ProductStorySceneId = (typeof productStorySceneIds)[number];

export type ProductStoryMedia = {
  alt: string;
  /** Names the recording's files; product-recordings.ts holds their addresses. */
  captureId: string;
};

export type ProductStoryWindowId = "app" | "editor" | "teams" | "terminal";

/**
 * The scene windows a viewer can bring to front that are ours to name. The
 * Microsoft Teams companion is deliberately absent: its title is a third-party
 * proper noun, and so is its handle's accessible name.
 */
export type SceneWindowId = "workspace" | "source" | "terminal";

/**
 * Accessible names for those handles, resolved for one locale. `CliMcpPreview`
 * is a React island with no translator, so every Astro mount passes these in;
 * the prop is required, because a scene that renders the handles without them
 * would ship an English `aria-label` onto a localized page. Written out per
 * window: `satisfies` here
 * turns a new scene window into a typecheck error, not a silent English label.
 */
export const resolveSceneWindowLabels = (
  t: (key: SceneWindowLabelKey) => string,
) =>
  ({
    workspace: t("story.bringWorkspaceToFront"),
    source: t("story.bringEditorToFront"),
    terminal: t("story.bringTerminalToFront"),
  }) satisfies Record<SceneWindowId, string>;

export type ProductStoryPlaybackStep = {
  id: string;
  durationMs: number;
  focus: ProductStoryWindowId;
  sceneId: ProductStorySceneId;
};

export const openingProductStory = [
  {
    id: "teams-request",
    durationMs: 1500,
    focus: "teams",
    sceneId: "workspace",
  },
  {
    id: "teams-answer",
    durationMs: 2200,
    focus: "teams",
    sceneId: "workspace",
  },
  {
    id: "open-matter",
    durationMs: 2000,
    focus: "app",
    sceneId: "workspace",
  },
  {
    id: "review-findings",
    durationMs: 2800,
    focus: "app",
    sceneId: "review",
  },
  {
    id: "edit-clause",
    durationMs: 2800,
    focus: "app",
    sceneId: "editor",
  },
  {
    id: "grounded-answer",
    durationMs: 3600,
    focus: "app",
    sceneId: "agent",
  },
  {
    id: "run-from-terminal",
    durationMs: 5200,
    focus: "terminal",
    sceneId: "cli",
  },
] as const satisfies readonly ProductStoryPlaybackStep[];

// Stella-owned surfaces are recorded from deterministic, seeded app routes by
// apps/web/e2e/marketing/record-product-story.ts. The homepage and product
// pages consume this one registry, so they cannot drift onto separate demos.
export const productStoryMedia = {
  workspace: {
    captureId: "workspace",
    alt: "A seeded matter workspace open in stella",
  },
  review: {
    captureId: "review",
    alt: "A contract review table running in stella",
  },
  "review-citation": {
    captureId: "review-citation",
    alt: "Clicking a cited table cell to open its source passage in stella",
  },
  editor: {
    captureId: "editor",
    alt: "A Word document being reviewed in the stella Editor",
  },
  agent: {
    captureId: "agent",
    alt: "A cited change-of-control review in stella, opening each source from the answer",
  },
  cli: {
    captureId: "cli",
    alt: "The tools and capability catalogue in stella",
  },
  templates: {
    captureId: "templates",
    alt: "A template with fields and conditional clauses in the stella template studio",
  },
  "template-fill": {
    captureId: "template-fill",
    alt: "Filling a template from a matter's own documents with AI in stella",
  },
} as const satisfies Record<ProductStorySceneId, ProductStoryMedia>;

// Aspect-matched variants for the companion composition (CliMcpPreview with
// side windows): its main window content box is ~1.674:1, not 16:9, so these
// captures fill it without cropping. Scene-only embeds (product pages,
// HomeProductStory chapters) keep the 16:9 masters above. `cli` reuses the
// agent capture, mirroring productStoryMedia.
export const productStoryHeroMedia = {
  workspace: {
    captureId: "workspace-hero",
    alt: "A seeded matter workspace open in stella",
  },
  review: {
    captureId: "review-hero",
    alt: "A contract review table running in stella",
  },
  // Product-page section only; like templates below, this has a wide
  // capture only, so the hero record reuses it (object-cover crops
  // slightly in the companion composition, which never renders this scene
  // in practice — see openingProductStory).
  "review-citation": {
    captureId: "review-citation",
    alt: "Clicking a cited table cell to open its source passage in stella",
  },
  editor: {
    captureId: "editor-hero",
    alt: "A Word document being reviewed in the stella Editor",
  },
  agent: {
    captureId: "agent-hero",
    alt: "A cited change-of-control review in stella, opening each source from the answer",
  },
  cli: {
    captureId: "cli-hero",
    alt: "The tools and capability catalogue in stella",
  },
  // Templates has a wide capture only; the hero record reuses it, which
  // object-cover crops slightly in the companion composition.
  templates: {
    captureId: "templates",
    alt: "A template with fields and conditional clauses in the stella template studio",
  },
  // Product-page section only, wide capture only; the hero record reuses it,
  // which object-cover crops slightly in the companion composition (which
  // never renders this scene in practice — see openingProductStory).
  "template-fill": {
    captureId: "template-fill",
    alt: "Filling a template from a matter's own documents with AI in stella",
  },
} as const satisfies Record<ProductStorySceneId, ProductStoryMedia>;

// Portrait capture (~0.869:1) for the floating "stella Editor" side window in
// the companion composition; recorded at a narrow viewport so the app's
// responsive compact layout fills the window without cropping.
export const productStoryEditorPortraitMedia = {
  captureId: "editor-portrait",
  alt: "A Word document being reviewed in the stella Editor",
} as const satisfies ProductStoryMedia;

export const storyTeamsExchange = {
  channel: "Supplier agreement",
  context: "Procurement · Contract review",
  role: "Procurement",
  prompt: "Does this agreement follow our procurement playbook?",
  response: "Mostly. Two positions need Legal review.",
  result: "Liability cap · termination notice",
} as const;
