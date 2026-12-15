// API code the treemap browser check needs, loaded through
// `importSourceModule`.
export { courtTierLabelsForLanguage } from "@stll/api-contract/case-law-court-tier-locales";

export { treemapFixture } from "../src/handlers/visual-sandbox/browser/treemap-fixture";
export { visualOuterDocument } from "../src/handlers/visual-sandbox/document";
export { sanitizeVisualHtml } from "../src/handlers/visual-sandbox/sanitize";
export {
  composeVisualDocument,
  escapeVisualJson,
} from "../src/handlers/visual-sandbox/srcdoc";
