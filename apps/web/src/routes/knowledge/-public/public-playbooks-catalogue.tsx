import { useNavigate } from "@tanstack/react-router";

import { ACCOUNT_GATE_OUTCOME } from "@/components/auth/require-account.logic";
import { useRequireAccount } from "@/components/auth/use-require-account";
import type { KnowledgeSource } from "@/features/knowledge/views/knowledge-seam";
import { PlaybooksPageView } from "@/features/knowledge/views/playbooks/playbooks-page-view";
import { detached } from "@/lib/detached";
import { starterIntentHref } from "@/lib/knowledge/catalogue-intent";

const noop = () => undefined;

/**
 * The published playbooks page: the ready-made playbooks from the catalogue,
 * the same cards a library shows. Starting from one goes to the organization's
 * playbooks with the choice named, where the member's page confirms it; a
 * visitor is asked for an account on the way.
 */
export const PublicPlaybooksCatalogue = ({
  starters,
}: {
  /** The catalogue's ready-made playbooks, read by the page. */
  starters: KnowledgeSource<"playbooks">["starters"];
}) => {
  const ensureAccount = useRequireAccount();
  const navigate = useNavigate();

  return (
    <PlaybooksPageView
      actions={{
        startFrom: (starter) => {
          const { starterId } = starter;
          const outcome = ensureAccount({
            returnTo: starterIntentHref(starterId),
          });
          if (outcome === ACCOUNT_GATE_OUTCOME.allowed) {
            detached(
              navigate({
                to: "/knowledge/playbooks",
                search: { intent: "useStarter", starter: starterId },
              }),
              "public-playbooks-catalogue.confirm-starter",
            );
          }
        },
        open: noop,
      }}
      source={{ starters }}
    />
  );
};
