import { BidiText } from "./bidi-text";
import { MatterIcon } from "./matter-icon";
import { TruncatedText } from "./truncated-text";

export type MatterOptionLabelMatter = {
  clientName?: string | null | undefined;
  color: string | null;
  id: string;
  name: string;
  reference?: string | null | undefined;
};

/**
 * How a matter reads wherever people pick one: its coloured icon, its name,
 * its client (when shown), and its reference code pinned to the trailing edge.
 * Every option that lists a matter (combobox, select, menu, command palette,
 * desktop pickers) renders this, so the colour that tells matters apart is
 * never missing from a picker. Enforced by
 * `.oxlint-plugins/require-matter-option-label.ts`.
 */
export const MatterOptionLabel = ({
  matter,
}: {
  matter: MatterOptionLabelMatter;
}) => (
  <span className="flex min-w-0 flex-1 items-center gap-2">
    <MatterIcon className="size-4 shrink-0" matter={matter} />
    <TruncatedText className="min-w-0 text-start" render={<BidiText />}>
      {matter.name}
    </TruncatedText>
    {matter.clientName === null || matter.clientName === undefined ? null : (
      <TruncatedText className="text-muted-foreground min-w-0 text-xs">
        <BidiText>{matter.clientName}</BidiText>
      </TruncatedText>
    )}
    {matter.reference === null ||
    matter.reference === undefined ||
    matter.reference === "" ? null : (
      <TruncatedText
        className="text-muted-foreground ms-auto max-w-28 shrink-0 text-xs tabular-nums"
        render={<BidiText />}
      >
        {matter.reference}
      </TruncatedText>
    )}
  </span>
);
