import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Badge } from "@stll/ui/badge";
import { LibraryIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  libraryDecisionBacklinksOptions,
  libraryProvisionBacklinksOptions,
} from "@/features/library/library-queries";
import { useFormatter } from "@/i18n/formatting-context";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";

type BacklinkItem = {
  editionId: string;
  editionLabel: string | null;
  matchKind: string;
  occurrenceCount: number;
  sectionId: string;
  sectionTitle: string;
  workId: string;
  workTitle: string;
};

const LibraryBacklinksList = ({
  items,
}: {
  items: readonly BacklinkItem[];
}) => {
  const t = useTranslations();
  const format = useFormatter();

  if (items.length === 0) {
    return null;
  }

  return (
    <section className="flex flex-col gap-2 pt-3">
      <div className="flex items-center gap-1.5">
        <LibraryIcon className="text-muted-foreground size-3.5 shrink-0" />
        <h3 className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
          {t("internalLibrary.inYourLibrary")}
          <span className="ms-2 tabular-nums">
            {format.number(items.length)}
          </span>
        </h3>
      </div>
      <ul className="flex flex-col gap-1">
        {items.map((item) => (
          <li key={`${item.editionId}:${item.sectionId}`}>
            <Link
              className="hover:bg-muted/60 flex flex-col gap-0.5 rounded-md border px-2.5 py-2 text-xs"
              params={{ editionId: item.editionId, workId: item.workId }}
              search={{ section: item.sectionId }}
              to="/knowledge/library/$workId/$editionId"
            >
              <div className="flex items-center justify-between gap-2">
                <TruncatedText className="text-foreground font-medium">
                  {item.workTitle}
                </TruncatedText>
                {item.matchKind === "editorial_coverage" ||
                item.matchKind === "heading_commentary" ? (
                  <Badge>{t("internalLibrary.backlinkMatchCommentary")}</Badge>
                ) : null}
              </div>
              <TruncatedText className="text-muted-foreground">
                {item.sectionTitle}
              </TruncatedText>
              {item.editionLabel ? (
                <TruncatedText className="text-muted-foreground">
                  {item.editionLabel}
                </TruncatedText>
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
};

const AuthenticatedProvisionBacklinks = ({
  anchor,
  eli,
  jurisdiction,
  organizationId,
}: {
  anchor: string;
  eli: string;
  jurisdiction: string;
  organizationId: string;
}) => {
  const backlinksQuery = useQuery(
    libraryProvisionBacklinksOptions({
      organizationId,
      jurisdiction,
      eli,
      anchor,
    }),
  );
  const view = queryView(backlinksQuery);
  if (view.type !== "items") {
    return null;
  }
  return <LibraryBacklinksList items={view.items.items} />;
};

export const LibraryProvisionBacklinksSection = ({
  anchor,
  eli,
  jurisdiction,
}: {
  anchor: string;
  eli: string;
  jurisdiction: string;
}) => {
  const user = useMaybeAuthenticatedUser();
  const organizationId = user?.activeOrganizationId ?? null;
  if (organizationId === null) {
    return null;
  }
  return (
    <AuthenticatedProvisionBacklinks
      anchor={anchor}
      eli={eli}
      jurisdiction={jurisdiction}
      organizationId={organizationId}
    />
  );
};

const AuthenticatedDecisionBacklinks = ({
  decisionId,
  organizationId,
}: {
  decisionId: string;
  organizationId: string;
}) => {
  const backlinksQuery = useQuery(
    libraryDecisionBacklinksOptions({
      organizationId,
      decisionId,
    }),
  );
  const view = queryView(backlinksQuery);
  if (view.type !== "items") {
    return null;
  }
  return <LibraryBacklinksList items={view.items.items} />;
};

export const LibraryDecisionBacklinksSection = ({
  decisionId,
}: {
  decisionId: string;
}) => {
  const user = useMaybeAuthenticatedUser();
  const organizationId = user?.activeOrganizationId ?? null;
  if (organizationId === null) {
    return null;
  }
  return (
    <AuthenticatedDecisionBacklinks
      decisionId={decisionId}
      organizationId={organizationId}
    />
  );
};
