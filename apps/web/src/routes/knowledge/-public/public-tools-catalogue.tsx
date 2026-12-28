import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { loadCatalogue } from "@stll/catalogue";
import { Button } from "@stll/ui/button";

import { CatalogueRow } from "@/components/catalogue/catalogue-row";
import { CollectionCreateContent } from "@/components/collection-toolbar.pending";
import { toKnowledgeTool } from "@/features/knowledge/public/public-tools";
import { ToolsCatalogueView } from "@/features/knowledge/views/tools/tools-catalogue-view";

/** The published tools for every visitor; each opens its own page. */
export function PublicToolsCatalogue() {
  const t = useTranslations();
  // The published catalogue ships with the app; nothing is read per visitor.
  const tools = loadCatalogue().map(toKnowledgeTool);

  return (
    <ToolsCatalogueView
      addAction={
        <Button
          aria-label={t("publicTools.addSkill")}
          render={<Link to="/knowledge/tools/contribute" />}
          size="xs"
          title={t("publicTools.addSkill")}
          variant="ghost"
        >
          <CollectionCreateContent label={t("publicTools.addSkill")} />
        </Button>
      }
      renderEntry={(tool) => (
        <CatalogueRow
          display={tool}
          key={`${tool.kind}:${tool.slug}`}
          link={
            <Link params={{ entry: tool.slug }} to="/knowledge/tools/$entry" />
          }
        />
      )}
      source={{ entries: tools }}
    />
  );
}
