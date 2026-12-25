import { Link, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { loadCatalogue } from "@stll/catalogue";
import { Button } from "@stll/ui/button";

import { CatalogueRow } from "@/components/catalogue/catalogue-row";
import { CollectionCreateContent } from "@/components/collection-toolbar.pending";
import { toKnowledgeTool } from "@/features/knowledge/public/public-tools";
import { ToolsCatalogueView } from "@/features/knowledge/views/tools/tools-catalogue-view";
import { detached } from "@/lib/detached";

/** The published tools for every visitor; each opens its own page. */
export function PublicToolsCatalogue() {
  const t = useTranslations();
  const navigate = useNavigate();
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
          focused={false}
          key={`${tool.kind}:${tool.slug}`}
          onFocus={() => {
            detached(
              navigate({
                to: "/knowledge/tools/$entry",
                params: { entry: tool.slug },
              }),
              "public-tools-catalogue.open",
            );
          }}
        />
      )}
      source={{ entries: tools }}
    />
  );
}
