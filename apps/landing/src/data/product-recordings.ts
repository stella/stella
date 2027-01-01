import { panic } from "better-result";

import type { Locale } from "../i18n/config";
import { productCaptures } from "./product-captures";
import {
  productStoryEditorPortraitMedia,
  productStoryHeroMedia,
  type ProductStoryMedia,
  productStoryMedia,
  type ProductStorySceneId,
} from "./product-story";

// The one owner of recorded-scene addresses. Vite emits each file under a
// name that carries its content hash, so an address never changes meaning and
// a browser may keep it. `no-inline`: the site's media-src has no data: URLs.
const recordedFiles = import.meta.glob<string>(
  "../media/products/story-*.{jpg,mp4}",
  { eager: true, import: "default", query: "?url&no-inline" },
);

const recordedFile = (name: string): string =>
  recordedFiles[`../media/products/${name}`] ??
  panic(
    `${name} is not in apps/landing/src/media/products; pin it in product-media-manifest.json and run \`bun run marketing:media:sync\``,
  );

export type SceneRecording = {
  alt: string;
  darkPosterSrc: string;
  darkVideoSrc: string;
  posterSrc: string;
  videoSrc: string;
};

const resolveRecording = ({
  alt,
  captureId,
}: ProductStoryMedia): SceneRecording => ({
  alt,
  darkPosterSrc: recordedFile(`story-${captureId}-dark-poster.jpg`),
  darkVideoSrc: recordedFile(`story-${captureId}-dark.mp4`),
  posterSrc: recordedFile(`story-${captureId}-poster.jpg`),
  videoSrc: recordedFile(`story-${captureId}.mp4`),
});

const resolveScenes = (
  scenes: Record<ProductStorySceneId, ProductStoryMedia>,
): Record<ProductStorySceneId, SceneRecording> => ({
  workspace: resolveRecording(scenes.workspace),
  review: resolveRecording(scenes.review),
  "review-citation": resolveRecording(scenes["review-citation"]),
  editor: resolveRecording(scenes.editor),
  agent: resolveRecording(scenes.agent),
  cli: resolveRecording(scenes.cli),
  templates: resolveRecording(scenes.templates),
  "template-fill": resolveRecording(scenes["template-fill"]),
});

// Resolved when the module loads, so a registry entry without its file fails
// the build even when no page shows that scene.
const wideRecordings = resolveScenes(productStoryMedia);
const heroRecordings = resolveScenes(productStoryHeroMedia);
const editorPortraitRecording = resolveRecording(
  productStoryEditorPortraitMedia,
);

export type SceneRecordingVariant = "hero" | "portrait" | "wide";

export const getSceneRecording = (
  sceneId: ProductStorySceneId,
  variant: SceneRecordingVariant,
): SceneRecording => {
  switch (variant) {
    case "portrait":
      return editorPortraitRecording;
    case "hero":
      return heroRecordings[sceneId];
    case "wide":
      return wideRecordings[sceneId];
    default:
      variant satisfies never;
      return panic(`unknown recording variant ${String(variant)}`);
  }
};

export const productStoryThumbnails = (locale: Locale) =>
  ({
    workspace: {
      src: productCaptures.workspace.src[locale],
      darkSrc: productCaptures.workspace.darkSrc[locale],
      alt: "Matter workspace in stella",
    },
    review: {
      src: productCaptures["tabular-review"].src[locale],
      darkSrc: productCaptures["tabular-review"].darkSrc[locale],
      alt: "Contract review table in stella",
    },
    // Product-page-only scene (same product area as "review"); reuses its
    // thumbnail since nothing lists this scene by icon (nav mega-menu,
    // homepage chapters) the way "review" itself is.
    "review-citation": {
      src: productCaptures["tabular-review"].src[locale],
      darkSrc: productCaptures["tabular-review"].darkSrc[locale],
      alt: "Contract review table in stella",
    },
    editor: {
      src: productCaptures.editor.src[locale],
      darkSrc: productCaptures.editor.darkSrc[locale],
      alt: "Word document open in the stella Editor",
    },
    agent: {
      src: productCaptures.agent.src[locale],
      darkSrc: productCaptures.agent.darkSrc[locale],
      alt: "AI chat in stella: a cited change-of-control review with a generated exposure view",
    },
    cli: {
      src: wideRecordings.cli.posterSrc,
      darkSrc: wideRecordings.cli.darkPosterSrc,
      alt: "The tools and capability catalogue in stella",
    },
    templates: {
      src: productCaptures.templates.src[locale],
      darkSrc: productCaptures.templates.darkSrc[locale],
      alt: "A template with fields and conditional clauses in the stella template studio",
    },
    // Product-page-only scene (same product area as "templates"); reuses its
    // thumbnail since nothing lists this scene by icon.
    "template-fill": {
      src: productCaptures.templates.src[locale],
      darkSrc: productCaptures.templates.darkSrc[locale],
      alt: "A template with fields and conditional clauses in the stella template studio",
    },
  }) satisfies Record<
    ProductStorySceneId,
    { alt: string; darkSrc: string; src: string }
  >;
