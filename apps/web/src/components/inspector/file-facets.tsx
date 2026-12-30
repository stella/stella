import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Skeleton } from "@stll/ui/skeleton";

import { useUnreadableDocx } from "@/components/docx/docx-document-status-store";
import { FacetBar } from "@/components/inspector/inspector-facet-bar";
import type {
  FileFacet,
  FileTab,
} from "@/components/inspector/inspector-store-types";
import { isEmailFile } from "@/lib/consts";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { entityVersionsOptions } from "@/lib/workspaces/queries/entity-versions";

export type Facet = FileFacet;

/**
 * Mounted only inside the fullscreen branch. If the user enters Full
 * view while their tab still holds `facet: "preview"` (carried over
 * from sidepeek), silently swap to Metadata. Silently: the swap fires on
 * every remount of the branch, and a toast explaining it read as noise
 * the second time.
 */
type FullViewPreviewGuardProps = {
  tabId: string;
  facet: FileTab["facet"];
  setFileFacet: (tabId: string, facet: NonNullable<FileTab["facet"]>) => void;
};

export const FullViewPreviewGuard = ({
  tabId,
  facet,
  setFileFacet,
}: FullViewPreviewGuardProps) => {
  useExternalSyncEffect(() => {
    if (facet !== "preview") {
      return;
    }
    setFileFacet(tabId, "metadata");
  }, [facet, tabId, setFileFacet]);
  return null;
};

/**
 * Per-tab wrapper around the shared `FacetBar`. Two jobs:
 *  - Resolve the active version label ("v1", "v3", …) for the
 *    current field id and feed it as `activeBadge`.
 *  - Hide DOCX-only chips on tabs they cannot target.
 *
 * Lives as its own component so the version read stays scoped per
 * tab — no conditional hooks inside the parent's pdfTabs.map.
 */
type TabFacetBarProps = {
  isActive: boolean;
  facet: Facet;
  onChange: (next: Facet) => void;
  pulseSeq?: number | undefined;
  workspaceId: string;
  entityId: string;
  fieldId: string;
  fileName: string;
  mimeType: string | undefined;
  /**
   * Base list before this component drops the chips a tab cannot use.
   * Sidepeek passes the full list; fullscreen passes the preview-less
   * variant.
   */
  baseFacets: readonly Facet[];
};

export const TabFacetBar = ({
  isActive,
  facet,
  onChange,
  pulseSeq,
  workspaceId,
  entityId,
  fieldId,
  fileName,
  mimeType,
  baseFacets,
}: TabFacetBarProps) => {
  const t = useTranslations();
  const dataQuery = useQuery({
    ...entityVersionsOptions({ workspaceId, entityId }),
    enabled: isActive,
  });
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "TabFacetBar:query");
  const data = dataView.type === "items" ? dataView.items : undefined;
  const version = data?.versions.find((v) => v.file?.fieldId === fieldId);
  const activeBadge = version ? `v${String(version.versionNumber)}` : undefined;
  const unreadable = useUnreadableDocx(workspaceId, entityId, fieldId);
  const isDocx = mimeType === DOCX_MIME_TYPE && !unreadable;
  const isEmail = isEmailFile({ fileName, mimeType });
  const facets = baseFacets.filter(
    (f) => (isDocx || f !== "playbook") && (isEmail || f !== "attachments"),
  );

  const labels: Record<Facet, string> = {
    preview: t("common.preview"),
    attachments: t("emailViewer.attachments"),
    metadata: t("common.metadata"),
    versions: t("fileDetail.versionHistory"),
    playbook: t("inspector.review.title"),
    anonymization: t("inspector.facet.anonymization"),
  };

  return (
    <FacetBar
      activeBadge={activeBadge}
      facet={facet}
      facets={facets}
      labels={labels}
      onChange={onChange}
      pulseSeq={pulseSeq}
    />
  );
};

export const MetadataPanelSkeleton = () => (
  <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex flex-col px-2 py-3">
      {[0, 1, 2, 3].map((i) => (
        <div
          className="grid h-8 grid-cols-[8.5rem_minmax(0,1fr)] items-center gap-x-3 px-2"
          key={i}
        >
          <Skeleton className="h-4 w-20" />
          <Skeleton className="h-4 w-full" />
        </div>
      ))}
    </div>
  </div>
);
