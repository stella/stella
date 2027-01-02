import type { TranslationKey } from "../i18n/utils";
import { pillars, type ProductSlug } from "./products/pillars";

type NavLabelKey = Extract<
  TranslationKey,
  | "footer.anonymization"
  | "footer.agent"
  | "footer.contact"
  | "footer.documentation"
  | "footer.editor"
  | "footer.press"
  | "footer.publicData"
  | "footer.status"
  | "footer.tabularReview"
  | "footer.templates"
  | "footer.workspace"
  | "hero.selfHost"
  | "nav.aiFactSheet"
  | "nav.blog"
  | "nav.security"
>;
type ProductEyebrowKey = Extract<
  TranslationKey,
  `nav.products.${ProductSlug}.eyebrow`
>;
type ProductDiscoverKey = Extract<
  TranslationKey,
  `nav.products.${ProductSlug}.discover`
>;

// Single source of truth for the Resources/Connect link groups and product nav
// entries shared by MainNav, MobileNav, and LandingFooter. Labels that are
// translated are stored as message keys (locale resolution happens at render
// time in each component); literal brand names ("Discord", "GitHub") stay
// plain strings, and the `kind` discriminator makes that distinction
// structural.

export type NavLabel =
  | { kind: "translated"; labelKey: NavLabelKey }
  | { kind: "literal"; label: string };

export type NavLink = NavLabel & { href: string };

const githubUrl = "https://github.com/stella/stella";
const discordUrl = "https://discord.gg/8dZjmVFjTK";
const xUrl = "https://x.com/stll_app";
const linkedinUrl = "https://www.linkedin.com/company/stella-app";
const statusUrl = "https://status.stll.app";
const contactHref = "mailto:contact@stll.app";
const selfHostingUrl = `${githubUrl}/blob/main/docs/self-hosting.md`;

const linksById = {
  documentation: {
    kind: "translated",
    labelKey: "footer.documentation",
    href: "/docs/",
  },
  security: {
    kind: "translated",
    labelKey: "nav.security",
    href: "/security/",
  },
  blog: { kind: "translated", labelKey: "nav.blog", href: "/blog/" },
  aiFactSheet: {
    kind: "translated",
    labelKey: "nav.aiFactSheet",
    href: "/ai-info/",
  },
  selfHost: {
    kind: "translated",
    labelKey: "hero.selfHost",
    href: selfHostingUrl,
  },
  press: { kind: "translated", labelKey: "footer.press", href: "/press/" },
  status: { kind: "translated", labelKey: "footer.status", href: statusUrl },
  contact: {
    kind: "translated",
    labelKey: "footer.contact",
    href: contactHref,
  },
  Discord: { kind: "literal", label: "Discord", href: discordUrl },
  GitHub: { kind: "literal", label: "GitHub", href: githubUrl },
  X: { kind: "literal", label: "X", href: xUrl },
  LinkedIn: { kind: "literal", label: "LinkedIn", href: linkedinUrl },
} as const satisfies Record<string, NavLink>;

export const resourceGroups = [
  { heading: "start", ids: ["documentation", "selfHost"] },
  { heading: "trust", ids: ["security", "aiFactSheet", "status"] },
  { heading: "updates", ids: ["blog", "press"] },
] as const;

export const connectGroups = [
  { heading: "contact", ids: ["contact", "Discord"] },
  { heading: "follow", ids: ["GitHub", "LinkedIn", "X"] },
] as const;

export const menuLink = (id: keyof typeof linksById) => linksById[id];

export const resourceLinks = resourceGroups.flatMap(({ ids }) =>
  ids.map(menuLink),
);
export const connectLinks = connectGroups.flatMap(({ ids }) =>
  ids.map(menuLink),
);

export const isExternal = (href: string) => href.startsWith("http");

export const resolveNavLabel = (
  label: NavLabel,
  t: (key: NavLabelKey) => string,
): string => (label.kind === "translated" ? t(label.labelKey) : label.label);

export const resolveNavLinks = (
  links: readonly NavLink[],
  t: (key: NavLabelKey) => string,
) =>
  links.map((link) => ({ label: resolveNavLabel(link, t), href: link.href }));

// The footer names products with its own translated descriptors, keyed on the
// literal slugs, so a new pillar slug without an entry fails typecheck rather
// than silently falling back to an English label. The nav menus render
// `nav.products.<slug>.eyebrow` instead; both are catalog copy.
const productFooterLabels = {
  "public-data": { kind: "translated", labelKey: "footer.publicData" },
  anonymization: { kind: "translated", labelKey: "footer.anonymization" },
  "tabular-review": { kind: "translated", labelKey: "footer.tabularReview" },
  agent: { kind: "translated", labelKey: "footer.agent" },
  templates: { kind: "translated", labelKey: "footer.templates" },
  editor: { kind: "translated", labelKey: "footer.editor" },
  workspace: { kind: "translated", labelKey: "footer.workspace" },
  "cli-mcp": { kind: "literal", label: "CLI & MCP" },
} as const satisfies Record<ProductSlug, NavLabel>;

export type ProductNavEntry = {
  slug: ProductSlug;
  eyebrowKey: ProductEyebrowKey;
  footerLabel: NavLabel;
};

// Product pages in pillar order (the README spine), so nav surfaces and the
// footer share one ordering and cannot drift from pillars.ts. The product slug
// union is backed by the total registry, so a pillar cannot name an unregistered
// page. No `href`: every surface builds one with `productHref` from
// `data/products/links.ts`, which carries the active locale's prefix.
export const productNavEntries = pillars.flatMap((pillar) =>
  pillar.slugs.map((slug) => ({
    slug,
    eyebrowKey: `nav.products.${slug}.eyebrow` as const,
    footerLabel: productFooterLabels[slug],
  })),
) satisfies readonly ProductNavEntry[];

/**
 * The "discover this product" call to action, one whole phrase per product.
 * It cannot be assembled from a verb plus the product name: languages that
 * decline put the name in the accusative ("Objevte AI agenta"), and the
 * Romance languages need an article, so only the translator can write it.
 */
export const resolveProductDiscoverLabels = (
  t: (key: ProductDiscoverKey) => string,
) =>
  ({
    "public-data": t("nav.products.public-data.discover"),
    anonymization: t("nav.products.anonymization.discover"),
    "tabular-review": t("nav.products.tabular-review.discover"),
    agent: t("nav.products.agent.discover"),
    templates: t("nav.products.templates.discover"),
    editor: t("nav.products.editor.discover"),
    workspace: t("nav.products.workspace.discover"),
    "cli-mcp": t("nav.products.cli-mcp.discover"),
  }) satisfies Record<ProductSlug, string>;
