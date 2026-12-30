import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import {
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_ISBN_MAX_LENGTH,
  LIBRARY_PUBLICATION_PLACE_MAX_LENGTH,
  LIBRARY_PUBLISHER_MAX_LENGTH,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { stellaToast } from "@stll/ui/toast";

import { BlockingForm } from "@/components/blocking-form";
import { ContributorsField } from "@/features/library/components/contributors-field";
import {
  contributorsOfRows,
  rowsOf,
} from "@/features/library/contributors.logic";
import { readPublicationYear } from "@/features/library/entered-year";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import { useResourceMutation } from "@/lib/workspace-realtime";

export type EditedBook = {
  work: { title: string; contributors: LibraryContributor[] };
  edition: {
    id: string;
    editionLabel: string | null;
    publicationYear: number | null;
    publisher: string | null;
    publicationPlace: string | null;
    isbn: string | null;
  };
};

const draftOf = ({ edition, work }: EditedBook) => ({
  title: work.title,
  people: rowsOf(work.contributors),
  editionLabel: edition.editionLabel ?? "",
  publicationYear:
    edition.publicationYear === null ? "" : String(edition.publicationYear),
  publisher: edition.publisher ?? "",
  publicationPlace: edition.publicationPlace ?? "",
  isbn: edition.isbn ?? "",
});
type BookDraft = ReturnType<typeof draftOf>;

const statedOf = (draft: BookDraft) => {
  const text = (value: string) => value.trim() || null;
  const year = readPublicationYear(draft.publicationYear);
  return {
    title: draft.title.trim(),
    contributors: contributorsOfRows(draft.people),
    editionLabel: text(draft.editionLabel),
    publicationYear: year.type === "year" ? year.year : null,
    publisher: text(draft.publisher),
    publicationPlace: text(draft.publicationPlace),
    isbn: text(draft.isbn),
  };
};
type StatedBook = ReturnType<typeof statedOf>;

/**
 * Only what the person changed: the rest may have been corrected by someone
 * else since the dialog opened.
 */
const changedDetails = (
  before: StatedBook,
  after: StatedBook,
): Partial<StatedBook> => ({
  ...(after.title === before.title ? {} : { title: after.title }),
  ...(JSON.stringify(after.contributors) === JSON.stringify(before.contributors)
    ? {}
    : { contributors: after.contributors }),
  ...(after.editionLabel === before.editionLabel
    ? {}
    : { editionLabel: after.editionLabel }),
  ...(after.publicationYear === before.publicationYear
    ? {}
    : { publicationYear: after.publicationYear }),
  ...(after.publisher === before.publisher
    ? {}
    : { publisher: after.publisher }),
  ...(after.publicationPlace === before.publicationPlace
    ? {}
    : { publicationPlace: after.publicationPlace }),
  ...(after.isbn === before.isbn ? {} : { isbn: after.isbn }),
});

const TextField = ({
  label,
  maxLength,
  onChange,
  value,
}: {
  label: string;
  maxLength: number;
  onChange: (next: string) => void;
  value: string;
}) => {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        maxLength={maxLength}
        onChange={(event) => onChange(event.target.value)}
        value={value}
      />
    </div>
  );
};

/** The details of a book: its title, people and what identifies the edition. */
export const BookDetailsFields = ({
  draft,
  onChange,
}: {
  draft: BookDraft;
  onChange: (change: Partial<BookDraft>) => void;
}) => {
  const t = useTranslations();
  const yearId = useId();
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <TextField
        label={t("internalLibrary.titleLabel")}
        maxLength={LIBRARY_WORK_TITLE_MAX_LENGTH}
        onChange={(title) => onChange({ title })}
        value={draft.title}
      />
      <ContributorsField
        onPeopleChange={(people) => onChange({ people: [...people] })}
        people={draft.people}
      />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <TextField
          label={t("internalLibrary.publisherLabel")}
          maxLength={LIBRARY_PUBLISHER_MAX_LENGTH}
          onChange={(publisher) => onChange({ publisher })}
          value={draft.publisher}
        />
        <TextField
          label={t("internalLibrary.placeLabel")}
          maxLength={LIBRARY_PUBLICATION_PLACE_MAX_LENGTH}
          onChange={(publicationPlace) => onChange({ publicationPlace })}
          value={draft.publicationPlace}
        />
        <TextField
          label={t("internalLibrary.editionLabel")}
          maxLength={LIBRARY_EDITION_LABEL_MAX_LENGTH}
          onChange={(editionLabel) => onChange({ editionLabel })}
          value={draft.editionLabel}
        />
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor={yearId}>{t("internalLibrary.yearLabel")}</Label>
          <Input
            aria-invalid={
              readPublicationYear(draft.publicationYear).type === "invalid"
            }
            dir="ltr"
            id={yearId}
            inputMode="numeric"
            onChange={(event) =>
              onChange({ publicationYear: event.target.value })
            }
            value={draft.publicationYear}
          />
        </div>
        <TextField
          label={t("internalLibrary.isbnLabel")}
          maxLength={LIBRARY_ISBN_MAX_LENGTH}
          onChange={(isbn) => onChange({ isbn })}
          value={draft.isbn}
        />
      </div>
    </div>
  );
};

/** The draft of a book's details, and what of it was changed. */
export const useBookDraft = (book: EditedBook) => {
  const [opened] = useState(() => draftOf(book));
  const [draft, setDraft] = useState(opened);
  return {
    changes: changedDetails(statedOf(opened), statedOf(draft)),
    draft,
    change: (change: Partial<BookDraft>) =>
      setDraft((current) => ({ ...current, ...change })),
  };
};

export const EditBookDialog = ({
  book,
  onClose,
  onSaved,
}: {
  book: EditedBook;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) => {
  const t = useTranslations();
  const { change, changes, draft } = useBookDraft(book);
  const save = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Corrects an internal library book and invalidates organization-scoped libraryKeys in onSuccess.",
    },
    mutationFn: async (details: Partial<StatedBook>) =>
      invokeCapability("library.editions.update", async (request) =>
        unwrapApiResponse(
          await api.library
            .editions({
              editionId: toSafeId<"libraryEdition">(book.edition.id),
            })
            .patch(details, request),
        ),
      ),
    onSuccess: async () => {
      await onSaved();
      stellaToast.success(t("internalLibrary.detailsSaved"));
      onClose();
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const isDirty = Object.keys(changes).length > 0;
  const needsTitle = draft.title.trim() === "";
  const needsYear =
    readPublicationYear(draft.publicationYear).type === "invalid";
  const submit = async () => {
    if (!needsTitle && !needsYear && !save.isPending) {
      await save.mutateAsync(changes);
    }
  };
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("internalLibrary.editDetails")}</DialogTitle>
        </DialogHeader>
        <BlockingForm
          density="compact"
          dirty={isDirty}
          layout="stack"
          onSubmit={submit}
        >
          <DialogPanel>
            <BookDetailsFields draft={draft} onChange={change} />
          </DialogPanel>
          <DialogFooter>
            <DecisionBar
              footer
              cancel={
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
              }
              main={
                <Button
                  disabled={
                    !isDirty || needsTitle || needsYear || save.isPending
                  }
                  disabledReason={
                    needsYear
                      ? t("internalLibrary.yearLabel")
                      : t("internalLibrary.titleLabel")
                  }
                  type="submit"
                >
                  {t("common.save")}
                </Button>
              }
            />
          </DialogFooter>
        </BlockingForm>
      </DialogPopup>
    </Dialog>
  );
};
