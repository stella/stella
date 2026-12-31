import type { QueryClient } from "@tanstack/react-query";

import type { HourlyRateInput } from "@/components/billing/missing-rate-notice";
import type { MatterOption } from "@/components/workspaces/matter-combobox";
import { clientKeyedState } from "@/lib/account/query-client-state";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

import type { TimeTimer } from "./timer.logic";

type Draft = {
  source: TimeTimer["matterId"];
  description?: string;
  matter?: MatterOption | null;
  billable?: boolean;
  rate?: { key: string; value: HourlyRateInput } | undefined;
};

// The sidebar, header and timesheet can open the same timer. Keep edits only
// in this window and only for the lifetime of its signed-in client.
const drafts = clientKeyedState(() => new Map<TimeTimer["id"] | null, Draft>());
export const timerDraft = (
  client: QueryClient,
  user: AuthenticatedUser,
  id: TimeTimer["id"] | null,
  source: TimeTimer["matterId"] = null,
) => {
  const entries = drafts(client, [user.activeOrganizationId, user.id]);
  const read = () => {
    const saved = entries.get(id);
    return saved && saved.source !== source
      ? { ...saved, matter: null, rate: undefined }
      : saved;
  };
  const edit = (patch: Partial<Draft>) => {
    const current = read();
    entries.set(id, { ...current, ...patch, source });
  };
  return {
    read,
    edit,
    changeMatter: (
      previous: MatterOption | null,
      matter: MatterOption | null,
    ) => {
      if (previous?.id !== matter?.id) {
        edit({ matter, rate: undefined });
      }
    },
    clear: () => {
      entries.delete(id);
    },
    rateMemory: {
      read: (target: string) => {
        const rate = read()?.rate;
        return rate?.key === target ? rate.value : undefined;
      },
      write: (target: string, value: HourlyRateInput) =>
        edit({ rate: { key: target, value } }),
    },
  };
};
