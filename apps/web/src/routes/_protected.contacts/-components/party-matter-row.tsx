import { useTranslations } from "use-intl";

import { MatterRef } from "@/components/matter-ref";
import {
  PARTY_ROLE_LABEL_KEYS,
  toPartyRole,
} from "@/lib/workspaces/party-roles";
import type { PartyMatter } from "@/routes/_protected.contacts/-components/types";

export const PartyMatterRow = ({ matter }: { matter: PartyMatter }) => {
  const t = useTranslations();

  return (
    <div className="hover:bg-muted flex items-center gap-2 rounded-md px-3 py-2">
      <MatterRef className="flex-1 text-sm font-medium" matter={matter} />
      <div className="ms-auto flex flex-wrap justify-end gap-1">
        {matter.roles.map((role) => {
          const parsedRole = toPartyRole(role);
          const roleKey = parsedRole
            ? PARTY_ROLE_LABEL_KEYS[parsedRole]
            : PARTY_ROLE_LABEL_KEYS.other;

          return (
            <span
              className="bg-muted text-muted-foreground rounded-md px-2 py-0.5 text-xs"
              key={role}
            >
              {t(roleKey)}
            </span>
          );
        })}
      </div>
    </div>
  );
};
