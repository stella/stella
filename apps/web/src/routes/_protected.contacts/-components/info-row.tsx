import { BidiText } from "@stll/ui/bidi-text";

import { DetailRow } from "@/routes/_protected.contacts/-components/detail-section.pending";

/** A row to read: a value nobody edits here, or one its reader may not. */
export const InfoRow = ({ label, value }: { label: string; value: string }) => (
  <DetailRow label={label}>
    <BidiText className="min-w-0 wrap-break-word">{value}</BidiText>
  </DetailRow>
);
