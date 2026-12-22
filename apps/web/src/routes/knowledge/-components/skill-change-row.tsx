import { useTranslations } from "use-intl";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import { BidiText } from "@stll/ui/bidi-text";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useFormatter } from "@/i18n/formatting-context";

import {
  SKILL_FIELD_LABEL,
  SKILL_FILE_CHANGE_LABEL,
  SKILL_FILE_CHANGE_TONE,
  type SkillChanges,
} from "./skill-publish.logic";

type SkillChangeRowProps = {
  file: Pick<
    SkillChanges["files"][number],
    "change" | "path" | "publishedPath"
  >;
};

/** One changed file of a skill's draft and what happened to it. */
export const SkillChangeRow = ({ file }: SkillChangeRowProps) => {
  const t = useTranslations();
  return (
    <span className="flex min-h-8 min-w-0 items-center gap-2">
      <ReviewStatusBadge tone={SKILL_FILE_CHANGE_TONE[file.change]}>
        {t(SKILL_FILE_CHANGE_LABEL[file.change])}
      </ReviewStatusBadge>
      <TruncatedText className="min-w-0 text-sm">
        {file.publishedPath !== null && (
          <>
            <BidiText>{file.publishedPath}</BidiText>
            {" → "}
          </>
        )}
        <BidiText>{file.path}</BidiText>
      </TruncatedText>
    </span>
  );
};

type SkillChangesProps = { changes: SkillChanges };

/** The changed details of a skill's draft, by name. */
export const SkillChangedDetails = ({ changes }: SkillChangesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  return changes.fields.length === 0 ? null : (
    <p className="text-sm">
      {t("knowledge.agentSkills.publishing.detailsChanged", {
        list: format.list(
          changes.fields.map((field) => t(SKILL_FIELD_LABEL[field])),
        ),
      })}
    </p>
  );
};

/** Everything a skill's draft changes and who changed it, without the texts. */
export const SkillChangeList = ({ changes }: SkillChangesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <>
      <SkillChangedDetails changes={changes} />
      {(changes.instructionsChanged || changes.files.length > 0) && (
        <ul className="flex flex-col">
          {changes.instructionsChanged && (
            <li>
              <SkillChangeRow
                file={{
                  change: "changed",
                  path: SKILL_FILE_NAME,
                  publishedPath: null,
                }}
              />
            </li>
          )}
          {changes.files.map((file) => (
            <li key={`${file.change}:${file.path}`}>
              <SkillChangeRow file={file} />
            </li>
          ))}
        </ul>
      )}
      {changes.editors.length > 0 && (
        <p className="text-sm">
          {t("knowledge.agentSkills.publishing.changesBy", {
            names: format.list(changes.editors.map(({ name }) => name)),
          })}
        </p>
      )}
    </>
  );
};
