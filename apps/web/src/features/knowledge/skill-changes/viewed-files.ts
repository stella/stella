import { useState } from "react";

import * as v from "valibot";

import type { ReviewColumns } from "@/components/skill-changes/review-rows";
import type { ViewedFiles } from "@/components/skill-changes/skill-changes-review";
import type { ReviewedFile } from "@/components/skill-changes/skill-changes.logic";
import { SKILL_REVIEW_STORAGE_PREFIX } from "@/lib/account/storage-keys";
import { userStorageKey } from "@/lib/account/user-scoped-storage";
import { getAnalytics } from "@/lib/analytics/provider";
import {
  definePersistedState,
  keepInAnyScope,
  readPersistedState,
  writePersistedState,
} from "@/lib/persisted-state/registry";

type SkillScope = { skillId: string };

/** The version of each file the user ticked, by the file. */
const viewedState = definePersistedState({
  key: ({ skillId }: SkillScope) =>
    userStorageKey(`${SKILL_REVIEW_STORAGE_PREFIX}viewed:${skillId}`),
  area: "local",
  version: 1,
  schema: v.record(v.string(), v.string()),
  maxBytes: 256 * 1024,
  defaultValue: () => ({}),
  scopeCheck: keepInAnyScope,
  restoredUi: false,
});

const columnsState = definePersistedState({
  key: (_scope: object) =>
    userStorageKey(`${SKILL_REVIEW_STORAGE_PREFIX}columns`),
  area: "local",
  version: 1,
  schema: v.picklist(["one", "two"]),
  maxBytes: 64,
  defaultValue: (): ReviewColumns => "one",
  scopeCheck: keepInAnyScope,
  restoredUi: false,
});

/** A tick that is not kept costs a second look, nothing else. */
const reportUnsaved = (written: ReturnType<typeof writePersistedState>) => {
  if (written.isErr()) {
    getAnalytics().captureError(written.error, {
      fingerprintKey: "skillReview:write",
      scope: { type: "handler", handlerId: "skillReview:write" },
    });
  }
};

/** Files the user has been through. A tick ends when its file changes. */
export const useViewedFiles = (
  skillId: string,
  files: readonly ReviewedFile[],
): ViewedFiles => {
  const [viewed, setViewed] = useState(() =>
    readPersistedState(viewedState, { skillId }),
  );
  return {
    isViewed: ({ key, version }) => viewed[key] === version,
    onViewed: (file, isViewed) => {
      // Only files still under review: old ones would pile up.
      const next = Object.fromEntries(
        files.flatMap(({ key, version }) => {
          const keep = key === file.key ? isViewed : viewed[key] === version;
          return keep ? [[key, version]] : [];
        }),
      );
      setViewed(next);
      reportUnsaved(writePersistedState(viewedState, { skillId }, next));
    },
  };
};

/** One column or two, as the user last chose. */
export const useReviewColumns = () => {
  const [columns, setColumns] = useState(() =>
    readPersistedState(columnsState, {}),
  );
  return {
    columns,
    onColumns: (next: ReviewColumns) => {
      setColumns(next);
      reportUnsaved(writePersistedState(columnsState, {}, next));
    },
  };
};
