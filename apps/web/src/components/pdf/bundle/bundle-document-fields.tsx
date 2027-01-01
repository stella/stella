import { useTranslations } from "use-intl";

import { BUNDLE_LIMITS } from "@stll/api-contract/pdf-bundle";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { ArrowDownIcon, ArrowUpIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";

import type { PdfBundleSource } from "./pdf-bundle-dialog";

export type BundleDetails = {
  title: string;
  subtitle: string;
  indexTitle: string;
  cover: boolean;
  index: boolean;
  bookmarks: boolean;
};

type BundleDocumentFieldsProps = {
  details: BundleDetails;
  sources: PdfBundleSource[];
  onDetailsChange: (update: Partial<BundleDetails>) => void;
  onSourcesChange?: ((sources: PdfBundleSource[]) => void) | undefined;
};

export const BundleDocumentFields = ({
  details,
  sources,
  onDetailsChange,
  onSourcesChange,
}: BundleDocumentFieldsProps) => {
  const t = useTranslations();
  const move = (
    index: number,
    direction: "up" | "down",
    source: PdfBundleSource,
  ) => {
    const next = [...sources];
    next.splice(index, 1);
    next.splice(index + (direction === "up" ? -1 : 1), 0, source);
    onSourcesChange?.(next);
  };
  return (
    <>
      <Label>
        {t("workspaces.pdf.bundle.title")}
        <Input
          maxLength={BUNDLE_LIMITS.title}
          value={details.title}
          onChange={(event) =>
            onDetailsChange({ title: event.currentTarget.value })
          }
        />
      </Label>
      <Label>
        {t("workspaces.pdf.bundle.subtitle")}
        <Input
          maxLength={BUNDLE_LIMITS.subtitle}
          value={details.subtitle}
          onChange={(event) =>
            onDetailsChange({ subtitle: event.currentTarget.value })
          }
        />
      </Label>
      <Label>
        {t("workspaces.pdf.bundle.indexTitle")}
        <Input
          maxLength={BUNDLE_LIMITS.title}
          value={details.indexTitle}
          onChange={(event) =>
            onDetailsChange({ indexTitle: event.currentTarget.value })
          }
        />
      </Label>
      <div className="flex flex-wrap gap-4">
        <Label>
          <Checkbox
            checked={details.cover}
            onCheckedChange={(cover) => onDetailsChange({ cover })}
          />
          {t("workspaces.pdf.bundle.cover")}
        </Label>
        <Label>
          <Checkbox
            checked={details.index}
            onCheckedChange={(index) => onDetailsChange({ index })}
          />
          {t("workspaces.pdf.bundle.index")}
        </Label>
        <Label>
          <Checkbox
            checked={details.bookmarks}
            onCheckedChange={(bookmarks) => onDetailsChange({ bookmarks })}
          />
          {t("workspaces.pdf.bundle.bookmarks")}
        </Label>
      </div>
      <ol className="space-y-2">
        {sources.map((source, index) => (
          <li
            className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2 rounded-md border p-3"
            key={`${source.entityId}:${source.fieldId}`}
          >
            <div className="col-span-2 flex items-center justify-between gap-2 text-sm font-medium">
              <span>{source.title ?? source.fileName}</span>
              <div className="flex gap-1">
                <Button
                  aria-label={t("common.moveUp")}
                  size="icon-sm"
                  variant="outline"
                  disabled={index === 0}
                  disabledReason={t("common.alreadyFirst")}
                  onClick={() => move(index, "up", source)}
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  aria-label={t("common.moveDown")}
                  size="icon-sm"
                  variant="outline"
                  disabled={index === sources.length - 1}
                  disabledReason={t("common.alreadyLast")}
                  onClick={() => move(index, "down", source)}
                >
                  <ArrowDownIcon />
                </Button>
              </div>
            </div>
            <Label>
              {t("workspaces.pdf.bundle.label")}
              <Input
                disabled={!onSourcesChange}
                value={source.label ?? ""}
                maxLength={BUNDLE_LIMITS.title}
                onChange={(event) =>
                  onSourcesChange?.(
                    sources.map((item, itemIndex) =>
                      itemIndex === index
                        ? { ...item, label: event.currentTarget.value }
                        : item,
                    ),
                  )
                }
              />
            </Label>
            <Label>
              {t("workspaces.pdf.bundle.group")}
              <Input
                disabled={!onSourcesChange}
                value={source.group ?? ""}
                maxLength={BUNDLE_LIMITS.title}
                onChange={(event) =>
                  onSourcesChange?.(
                    sources.map((item, itemIndex) =>
                      itemIndex === index
                        ? { ...item, group: event.currentTarget.value }
                        : item,
                    ),
                  )
                }
              />
            </Label>
          </li>
        ))}
      </ol>
    </>
  );
};
