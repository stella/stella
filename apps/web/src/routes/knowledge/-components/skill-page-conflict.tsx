import { useTranslations } from "use-intl";

import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";

import {
  SkillTextConflict,
  TextConflictNotice,
} from "@/components/inspector/skill-history/skill-text-conflict";
import { lastColleague } from "@/components/inspector/skill-history/skill-text-conflict.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";

import type { SkillTextField } from "./skill-metadata-draft.logic";

const FIELD_LABEL = {
  command: "knowledge.skills.commandLabel",
  description: "common.description",
  name: "common.name",
} as const satisfies Record<SkillTextField, string>;

type SkillPageConflictProps = Parameters<typeof SkillTextConflict>[0] & {
  /** A field that could not be saved, or "skill" for any other write. */
  field:
    | {
        name: SkillTextField;
        onLoad: () => Promise<boolean>;
        typed: string;
      }
    | "skill"
    | null;
};

/** What somebody else's change keeps this page from saving. */
export const SkillPageConflict = ({
  field,
  ...file
}: SkillPageConflictProps) => {
  const t = useTranslations();
  const { id: userId } = useAuthenticatedUser();
  return (
    <>
      <SkillTextConflict {...file} />
      {field === "skill" && (
        <div className="mx-auto w-full max-w-5xl px-4 pt-2" role="alert">
          <ReviewOutOfDateNotice
            className="mb-0"
            reasons={[
              { id: "refused", label: t("errors.apiCodes.versionConflict") },
            ]}
          />
        </div>
      )}
      {field !== null && field !== "skill" && (
        <TextConflictNotice
          changedBy={file.skill && lastColleague(file.skill, { userId })?.name}
          name={t(FIELD_LABEL[field.name])}
          onLoad={field.onLoad}
          typed={field.typed}
        />
      )}
    </>
  );
};
