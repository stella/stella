import { useTranslations } from "use-intl";

import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";
import { cn } from "@stll/ui/utils";

import {
  SkillNotice,
  SkillSaveFailure,
  SkillTextConflict,
  TextConflictNotice,
} from "@/components/inspector/skill-history/skill-text-conflict";
import { lastColleague } from "@/components/inspector/skill-history/skill-text-conflict.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";

import { SKILL_TEXT_FIELD_LABELS } from "./skill-metadata-draft.logic";
import type { SkillTextField } from "./skill-metadata-draft.logic";
import { SKILL_EDITOR_WIDTH_CLASS } from "./skill-page-shape";
import type { SkillPageWork } from "./use-typed-skill-work";

type SkillPageConflictProps = Omit<
  Parameters<typeof SkillTextConflict>[0],
  "className"
> & {
  /** Details whose last save failed. */
  failed: SkillPageWork["failedFields"];
  /** The page is one file, as wide as it can be read. */
  filled: boolean;
  /** The field somebody else's change keeps from being saved. */
  heldBack: SkillTextField | null;
  /** The skill changed, and the page could not read it again. */
  isOutdated: boolean;
  onLoadField: (field: SkillTextField) => Promise<boolean>;
  onTryAgain: () => Promise<boolean>;
  typed: Record<SkillTextField, string>;
};

/** What keeps this page from saving, and the way on. */
export const SkillPageConflict = ({
  failed,
  filled,
  heldBack,
  isOutdated,
  onLoadField,
  onTryAgain,
  typed,
  ...file
}: SkillPageConflictProps) => {
  const t = useTranslations();
  const { id: userId } = useAuthenticatedUser();
  const column = cn(
    filled ? "max-w-5xl max-lg:px-4" : SKILL_EDITOR_WIDTH_CLASS,
  );
  // The notice waits for the answer and says when nothing could be read.
  const loadHeldBack = async () =>
    heldBack !== null && (await onLoadField(heldBack));
  return (
    <>
      <SkillTextConflict {...file} className={column} />
      <SkillSaveFailure
        className={column}
        fields={failed.map((name) => t(SKILL_TEXT_FIELD_LABELS[name]))}
        onTryAgain={onTryAgain}
        text={file.text}
      />
      {isOutdated && (
        <SkillNotice className={column}>
          <ReviewOutOfDateNotice
            className="mb-0"
            reasons={[
              { id: "outdated", label: t("errors.apiCodes.versionConflict") },
            ]}
          />
        </SkillNotice>
      )}
      {heldBack !== null && (
        <TextConflictNotice
          changedBy={file.skill && lastColleague(file.skill, { userId })?.name}
          className={column}
          name={t(SKILL_TEXT_FIELD_LABELS[heldBack])}
          onLoad={loadHeldBack}
          typed={typed[heldBack]}
        />
      )}
    </>
  );
};
