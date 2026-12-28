import { useQuery } from "@tanstack/react-query";
import { useNow } from "use-intl";

import {
  unusualFileProperties,
  type UnusualFileProperty,
} from "@/components/inspector/unusual-file-properties.logic";
import { documentPropertiesOptions } from "@/lib/files/queries";
import { queryView } from "@/lib/query-view.logic";
import type { EntityField } from "@/lib/types";
import {
  hiddenTextOptions,
  hiddenTextView,
} from "@/lib/workspaces/queries/hidden-text";

type UseUnusualFilePropertiesOptions = {
  entityId: string;
  fields: readonly EntityField[];
  fileFieldId: string | null;
  workspaceId: string;
};

/**
 * What is unusual about the file a panel describes. A read that failed adds
 * nothing here; the section that shows the same read says so.
 */
export const useUnusualFileProperties = ({
  entityId,
  fields,
  fileFieldId,
  workspaceId,
}: UseUnusualFilePropertiesOptions): UnusualFileProperty[] => {
  const now = useNow();
  const enabled = fileFieldId !== null;
  const fieldId = fileFieldId ?? "";
  const hiddenText = hiddenTextView(
    useQuery({
      ...hiddenTextOptions({ entityId, fieldId, workspaceId }),
      enabled,
    }),
  );
  const properties = queryView(
    useQuery({
      ...documentPropertiesOptions({ workspaceId, fieldId }),
      enabled,
    }),
  );
  const file = fields.find(({ id }) => id === fileFieldId)?.content;

  const hidden: UnusualFileProperty[] =
    hiddenText.type === "items" && hiddenText.items.status === "found"
      ? [{ type: "hidden-text", pages: hiddenText.items.findings.hidingPages }]
      : [];
  if (
    file?.type !== "file" ||
    properties.type !== "items" ||
    properties.items.status !== "available"
  ) {
    return hidden;
  }
  return [
    ...hidden,
    ...unusualFileProperties({
      fileName: file.fileName,
      now,
      properties: properties.items.properties,
    }),
  ];
};
