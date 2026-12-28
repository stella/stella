import { ENTITY_VIEW_GROUP } from "@stll/api-contract/entity-views";

import type { TranslationKey } from "@/i18n/types";

export const kanbanNullBucketLabelKey = (
  propertyId: string,
): TranslationKey => {
  switch (propertyId) {
    case ENTITY_VIEW_GROUP.ASSIGNEE:
      return "common.unassigned";
    case ENTITY_VIEW_GROUP.KIND:
      return "common.noKind";
    case ENTITY_VIEW_GROUP.TYPE:
      return "common.noType";
    case ENTITY_VIEW_GROUP.AUTHOR:
      return "common.noAuthor";
    case ENTITY_VIEW_GROUP.STATUS:
      return "common.noStatus";
    case ENTITY_VIEW_GROUP.MATTER:
      return "inspector.matterPicker.noMatter";
    default:
      return "common.uncategorized";
  }
};
