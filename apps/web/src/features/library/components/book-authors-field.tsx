import { useId } from "react";

import { useTranslations } from "use-intl";

import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";

import { authorLinesOf, authorTextOf } from "@/features/library/book-authors";

type BookAuthorsFieldProps = {
  lines: readonly string[];
  onLinesChange: (lines: readonly string[]) => void;
};

/** The authors of a book, one on each line. */
export const BookAuthorsField = ({
  lines,
  onLinesChange,
}: BookAuthorsFieldProps) => {
  const t = useTranslations();
  const id = useId();
  return (
    <>
      <Label htmlFor={id}>{t("internalLibrary.authorsLabel")}</Label>
      <Textarea
        id={id}
        onChange={(event) => onLinesChange(authorLinesOf(event.target.value))}
        placeholder={t("internalLibrary.authorsPlaceholder")}
        rows={2}
        value={authorTextOf(lines)}
      />
    </>
  );
};
