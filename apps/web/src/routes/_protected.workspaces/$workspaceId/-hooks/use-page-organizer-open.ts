import { useState } from "react";

type UsePageOrganizerOpenOptions = {
  fieldId: string;
  isAskedFor: boolean;
  isCurrentVersion: boolean;
};

/**
 * Pages are arranged in the current version only. Once open on a file, the
 * organizer stays there when someone else saves: what was arranged is kept
 * nowhere else.
 */
export const usePageOrganizerOpen = ({
  fieldId,
  isAskedFor,
  isCurrentVersion,
}: UsePageOrganizerOpenOptions): boolean => {
  const [openedFieldId, setOpenedFieldId] = useState<string | null>(null);
  const isOpen = isAskedFor && (isCurrentVersion || openedFieldId === fieldId);
  const nextFieldId = isOpen ? fieldId : null;
  if (nextFieldId !== openedFieldId) {
    setOpenedFieldId(nextFieldId);
  }
  return isOpen;
};
