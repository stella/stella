import { useTranslations } from "use-intl";

export const AttachmentFilingNotice = ({
  expected,
  linked,
}: {
  expected: number | undefined;
  linked: number;
}) => {
  const t = useTranslations();
  if (expected === undefined || linked === expected) {
    return null;
  }
  return (
    <p
      className="bg-warning/10 text-warning-foreground rounded-lg px-4 py-2 text-sm"
      role="status"
    >
      {t("correspondence.attachmentCountMismatch", { expected, linked })}
    </p>
  );
};
