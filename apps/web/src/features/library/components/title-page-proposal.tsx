import { useTranslations } from "use-intl";

import { libraryContributorDisplayName } from "@stll/api-contract/library-contributors";
import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { AiActionIcon } from "@stll/ui/icons";

import { CONTRIBUTOR_ROLE_NAMES } from "@/features/library/components/contributors-field";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { useResourceMutation } from "@/lib/workspace-realtime";

export type TitlePageDetails = {
  contributors: LibraryContributor[];
  publicationPlace: string | null;
};

/** What the first pages state, before the person takes it over. */
export const TitlePageDetailsCard = ({
  details,
  onDismiss,
  onUse,
}: {
  details: TitlePageDetails;
  onDismiss: () => void;
  onUse: () => void;
}) => {
  const t = useTranslations();
  const { contributors, publicationPlace } = details;
  if (contributors.length === 0 && publicationPlace === null) {
    return (
      <p className="text-muted-foreground text-xs" role="status">
        {t("internalLibrary.contributors.titlePageNothing")}
      </p>
    );
  }
  return (
    <div
      className="flex flex-col gap-2 rounded-md border px-3 py-2 text-sm"
      role="status"
    >
      <span className="text-muted-foreground text-xs">
        {t("internalLibrary.contributors.titlePageFound")}
      </span>
      <ul className="flex flex-col gap-1">
        {contributors.map(({ name, role }) => (
          <li
            className="flex flex-wrap gap-x-2"
            key={`${role}:${libraryContributorDisplayName(name)}`}
          >
            <bdi>{libraryContributorDisplayName(name)}</bdi>
            <span className="text-muted-foreground">
              {t(CONTRIBUTOR_ROLE_NAMES[role])}
            </span>
          </li>
        ))}
        {publicationPlace === null ? null : (
          <li className="flex flex-wrap gap-x-2">
            <bdi>{publicationPlace}</bdi>
            <span className="text-muted-foreground">
              {t("internalLibrary.placeLabel")}
            </span>
          </li>
        )}
      </ul>
      <DecisionBar
        cancel={
          <Button onClick={onDismiss} size="xs" variant="ghost">
            {t("common.notNow")}
          </Button>
        }
        main={
          <Button onClick={onUse} size="xs" variant="outline">
            {t("internalLibrary.contributors.useProposal")}
          </Button>
        }
      />
    </div>
  );
};

/** Reads the people and the place from a file's first pages, when asked. */
export const TitlePageProposal = ({
  file,
  onUse,
}: {
  file: File;
  onUse: (details: TitlePageDetails) => void;
}) => {
  const t = useTranslations();
  const reading = useResourceMutation({
    resource: {
      type: "none",
      reason: "Proposes details from a file and stores nothing.",
    },
    mutationFn: async (source: File) =>
      invokeAppOnlyWrite("library.title-pages.extract", async () =>
        unwrapApiResponse(
          await api.library["title-pages"].extract.post({ file: source }),
        ),
      ),
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  if (reading.data !== undefined) {
    const details = reading.data;
    return (
      <TitlePageDetailsCard
        details={details}
        onDismiss={reading.reset}
        onUse={() => {
          onUse(details);
          reading.reset();
        }}
      />
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <CapabilityAction
        action={{ capability: "ai", actionKind: "library.read-title-page" }}
        surface="control"
      >
        {(unavailable) => (
          <Button
            loading={reading.isPending}
            onClick={() => reading.mutate(file)}
            size="xs"
            variant="outline"
            {...unavailable}
          >
            <AiActionIcon />
            {t("internalLibrary.contributors.readTitlePage")}
          </Button>
        )}
      </CapabilityAction>
      <span className="text-muted-foreground text-xs">
        {reading.isPending
          ? t("internalLibrary.contributors.titlePageReading")
          : t("internalLibrary.contributors.readTitlePageHint")}
      </span>
    </div>
  );
};
