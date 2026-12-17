import { useTranslations } from "use-intl";

import { UserText } from "@stll/ui/bidi-text";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { ScrollArea } from "@stll/ui/scroll-area";

import type { TranslationKey } from "@/i18n/types";

import type { SkillProposalDetail } from "./skill-history.logic";

type Changes = Pick<SkillProposalDetail, "fields" | "files">;
type Fields = NonNullable<Changes["fields"]>;

const LABELS = {
  name: "common.name",
  description: "common.description",
  slug: "common.urlIdentifier",
  version: "common.version",
  command: "knowledge.skills.commandLabel",
  license: "publicTools.contribute.form.licenseLabel",
  compatibility: "knowledge.agentSkills.reviewCompatibility",
  metadata: "common.metadata",
} as const satisfies Record<keyof Fields, TranslationKey>;

const isField = (field: string): field is keyof Fields =>
  Object.hasOwn(LABELS, field);

const ProposalFields = ({ fields }: { fields: Fields }) => {
  const t = useTranslations();
  const values = {
    ...fields,
    metadata: fields.metadata && JSON.stringify(fields.metadata, null, 2),
  };
  return (
    <DetailsGrid orientation="vertical" variant="list">
      {Object.entries(values).map(([field, value]) => {
        if (value === undefined || !isField(field)) {
          return null;
        }
        return (
          <DetailsItem key={field} label={t(LABELS[field])}>
            <UserText className="wrap-anywhere whitespace-pre-wrap">
              {value ?? t("common.none")}
            </UserText>
          </DetailsItem>
        );
      })}
    </DetailsGrid>
  );
};

export const ProposalChanges = ({ fields, files }: Changes) => {
  const t = useTranslations();
  if (!fields && !files) {
    return null;
  }
  return (
    <ScrollArea className="max-h-72 shrink-0">
      <div className="flex flex-col gap-2 border-b p-3 text-sm wrap-anywhere">
        {fields && <ProposalFields fields={fields} />}
        {files?.moves.map(({ oldPath, newPath }) => (
          <p key={oldPath}>
            {t("common.rename")} <UserText>{oldPath}</UserText> →{" "}
            <UserText>{newPath}</UserText>
          </p>
        ))}
        {files?.deletePaths.map((path) => (
          <p key={path}>
            {t("common.delete")}{" "}
            <UserText className="line-through">{path}</UserText>
          </p>
        ))}
        {files?.resources.map(({ path, content, original }) => (
          <div key={path}>
            <UserText className="font-medium">{path}</UserText>
            {original && (
              <UserText as="p" className="text-muted-foreground text-xs">
                {original.mediaType} · {original.sha256}
              </UserText>
            )}
            <UserText as="p" className="whitespace-pre-wrap">
              {content}
            </UserText>
          </div>
        ))}
      </div>
    </ScrollArea>
  );
};
