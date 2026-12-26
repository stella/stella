import type { CourtTierLabel as CourtTier } from "@stll/api-contract/case-law-court-tiers";
import { BidiText } from "@stll/ui/bidi-text";
import { DocumentIdentityBadge } from "@stll/ui/document-identity-badge";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

type CourtNameProps = {
  /**
   * The court's short form as the API derived it, or nothing where the corpus
   * states none. Never invented here: an unknown court is shown by name alone.
   */
  abbreviation?: string | null | undefined;
  court: string;
  /** Absent on a row whose surface does not carry the court's rank. */
  tier?: CourtTier | undefined;
  className?: string;
};

/**
 * A court as the public case-law surfaces write it: its abbreviation, then
 * its name. One component for all three of them, so the results table, the
 * decision header and the corpus status draw the same court the same way.
 */
export const CourtName = ({
  abbreviation,
  className,
  court,
  tier,
}: CourtNameProps) => (
  <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
    {/* A cut abbreviation names another court ("NSS" as "NS"); the name gives
        way instead. */}
    <span className="flex shrink-0">
      <DocumentIdentityBadge
        identity={{
          kind: "decision",
          courtAbbreviation: abbreviation,
          courtTier: tier,
        }}
      />
    </span>
    <TruncatedText hint={false} render={<BidiText as="span" />} title={court}>
      {court}
    </TruncatedText>
  </span>
);
