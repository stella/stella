import type { ReactNode } from "react";

import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { ListItemDescription } from "@stll/ui/list";
import { MatterIcon } from "@stll/ui/matter-icon";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  SearchMissGroup,
  SearchMissRow,
} from "@/components/search-miss-elsewhere";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { QueryView } from "@/lib/query-view.logic";
import type { Workspace } from "@/lib/workspaces/types";

type MattersOtherStatusGroupProps = {
  title: TranslationKey;
  /** The other status view's matters, read only for a search miss. */
  view: QueryView<unknown, unknown>;
  matters: readonly Workspace[];
};

/** Matters the search matches in the status view the page is not showing. */
export const MattersOtherStatusGroup = ({
  title,
  view,
  matters,
}: MattersOtherStatusGroupProps): ReactNode => {
  const t = useTranslations();
  const navigate = useNavigate();
  if (view.type === "error") {
    return <QueryViewFeedback view={view} />;
  }
  if (matters.length === 0) {
    return null;
  }
  return (
    <SearchMissGroup id="other-status" title={title}>
      {matters.map((matter) => (
        <SearchMissRow
          description={
            matter.client ? (
              <ListItemDescription>
                <BidiText>{matter.client.displayName}</BidiText>
              </ListItemDescription>
            ) : null
          }
          key={matter.id}
          media={<MatterIcon className="size-5" matter={matter} />}
          meta={null}
          onOpen={() =>
            detached(
              navigate({
                to: "/workspaces/$workspaceId",
                params: { workspaceId: matter.id },
              }).catch((error: unknown) => {
                notifyUserError(error, t("common.somethingWentWrong"));
              }),
              "search-miss.open-matter",
            )
          }
          title={matter.name}
        />
      ))}
    </SearchMissGroup>
  );
};
