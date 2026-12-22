import { useState } from "react";

import type { LibraryInspectorWork } from "@/features/library/components/library-work-inspector";
import { useSingleFlight } from "@/hooks/use-single-flight";

type EditionUploadDraft = {
  work: Pick<LibraryInspectorWork, "id" | "title">;
  editionLabel: string;
  sourceFile: File | null;
};

export type EditionUploadInput = {
  workId: string;
  trimmedLabel: string;
  file: File;
};
type StartUpload = (
  payload: EditionUploadInput,
  callbacks: { onSuccess: () => void; onSettled: () => void },
) => void;

export const useEditionUpload = () => {
  const [draft, setDraft] = useState<EditionUploadDraft | null>(null);
  const once = useSingleFlight();
  const open = ({ id, title }: EditionUploadDraft["work"]) =>
    setDraft({ work: { id, title }, editionLabel: "", sourceFile: null });
  const close = () =>
    setDraft((current) => (current?.work === draft?.work ? null : current));
  // The work object is unique to this opening, even for the same work.
  // A file picker returning after the user left must not modify a new draft.
  const edit = (change: Partial<Omit<EditionUploadDraft, "work">>) =>
    setDraft((current) =>
      current && current.work === draft?.work
        ? { ...current, ...change }
        : current,
    );
  const submit = async (start: StartUpload) => {
    const label = draft?.editionLabel.trim();
    if (!draft?.sourceFile || !label) {
      return;
    }
    const file = draft.sourceFile;
    await once.runSettled((onSettled) =>
      start(
        { workId: draft.work.id, trimmedLabel: label, file },
        {
          // A later edit owns a different object, even if its text went A → B → A.
          onSuccess: () =>
            setDraft((current) => (current === draft ? null : current)),
          onSettled,
        },
      ),
    );
  };
  return { draft, open, close, edit, submit, pending: once.pending };
};
