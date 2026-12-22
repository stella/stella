import { useState } from "react";

import { useTranslations } from "use-intl";

import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";

import {
  SkillTextConflict,
  TextConflictNotice,
} from "@/components/inspector/skill-history/skill-text-conflict";
import { lastColleague } from "@/components/inspector/skill-history/skill-text-conflict.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";

import { SKILL_TEXT_FIELD_LABELS } from "./skill-metadata-draft.logic";
import type { SkillTextField } from "./skill-metadata-draft.logic";
import type { SkillPageWork } from "./use-typed-skill-work";

type SkillPageConflictProps = Parameters<typeof SkillTextConflict>[0] & {
  failed: SkillPageWork["failed"];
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
  heldBack,
  isOutdated,
  onLoadField,
  onTryAgain,
  typed,
  ...file
}: SkillPageConflictProps) => {
  const t = useTranslations();
  const { id: userId } = useAuthenticatedUser();
  const [trying, setTrying] = useState(false);
  const tryAgain = async () => {
    setTrying(true);
    await onTryAgain();
    setTrying(false);
  };
  const names = [
    ...failed.fields.map((name) => t(SKILL_TEXT_FIELD_LABELS[name])),
    ...failed.files.map((path) => path.split("/").at(-1) ?? path),
  ];
  return (
    <>
      <SkillTextConflict {...file} />
      {names.length > 0 && (
        <div className="mx-auto w-full max-w-5xl px-4 pt-2" role="alert">
          <ReviewOutOfDateNotice
            actionLabel={t("common.tryAgain")}
            actionPending={trying}
            className="mb-0"
            onAction={() => detached(tryAgain(), "skill-text.try-again")}
            reasons={names.map((name) => ({
              id: name,
              label: t("knowledge.agentSkills.fileSwitcher.notSaved", { name }),
            }))}
          />
        </div>
      )}
      {isOutdated && (
        <div className="mx-auto w-full max-w-5xl px-4 pt-2" role="alert">
          <ReviewOutOfDateNotice
            className="mb-0"
            reasons={[
              { id: "outdated", label: t("errors.apiCodes.versionConflict") },
            ]}
          />
        </div>
      )}
      {heldBack !== null && (
        <TextConflictNotice
          changedBy={file.skill && lastColleague(file.skill, { userId })?.name}
          name={t(SKILL_TEXT_FIELD_LABELS[heldBack])}
          onLoad={async () => await onLoadField(heldBack)}
          typed={typed[heldBack]}
        />
      )}
    </>
  );
};
