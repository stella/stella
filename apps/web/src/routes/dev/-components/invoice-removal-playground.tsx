import { useState } from "react";
import type { ComponentProps } from "react";

import { QueryClientProvider } from "@tanstack/react-query";

import { useHasMounted, useMountEffect } from "@stll/ui/effects";

import { roleOptions } from "@/lib/auth-queries";
import { createAppQueryClient } from "@/lib/react-query";
import { InvoiceRemovalAction } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-removal-action";

type RemovalFixture = ComponentProps<typeof InvoiceRemovalAction>;

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000701";

// Each button opens its dialog; nothing is sent until a dialog confirms.
const fixtures = [
  {
    workspaceId: WORKSPACE_ID,
    invoice: {
      id: "00000000-0000-4000-8000-000000000702",
      invoiceNumber: "2026-014",
      removal: {
        type: "deletable-unsent",
        invoiceNumber: "2026-014",
        numberRelease: "next_reuses",
      },
    },
  },
  {
    workspaceId: WORKSPACE_ID,
    invoice: {
      id: "00000000-0000-4000-8000-000000000703",
      invoiceNumber: "2026-009",
      removal: {
        type: "deletable-sent-non-vat",
        invoiceNumber: "2026-009",
        numberRelease: "gap",
      },
    },
  },
  {
    workspaceId: WORKSPACE_ID,
    invoice: {
      id: "00000000-0000-4000-8000-000000000704",
      invoiceNumber: "2026-011",
      removal: { type: "correct-only" },
    },
  },
] as const satisfies readonly RemovalFixture[];

export const InvoiceRemovalPlayground = () => {
  const [client] = useState(() => {
    const queryClient = createAppQueryClient();
    queryClient.setDefaultOptions({
      queries: { enabled: false, retry: false, gcTime: Infinity },
    });
    return queryClient;
  });
  // False until the role is seeded: the actions show only to a member who
  // may delete or create invoices.
  const ready = useHasMounted();

  useMountEffect(() => {
    client.setQueryData(roleOptions.queryKey, "owner");
    return () => {
      client.clear();
    };
  });

  return (
    <QueryClientProvider client={client}>
      <div className="flex flex-wrap items-center gap-2 p-4">
        {ready &&
          fixtures.map((fixture) => (
            <InvoiceRemovalAction key={fixture.invoice.id} {...fixture} />
          ))}
      </div>
    </QueryClientProvider>
  );
};
