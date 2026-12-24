import { PublicToolsCatalogue } from "@/routes/knowledge/-public/public-tools-catalogue";
import { ToolsCatalogueShell } from "@/routes/knowledge/-public/tools-catalogue.pending";

/** The published tools' list, the same for every visitor. */
export const ToolsCataloguePage = () => (
  <ToolsCatalogueShell>
    <PublicToolsCatalogue />
  </ToolsCatalogueShell>
);
