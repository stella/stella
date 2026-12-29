import { useState } from "react";
import type { ComponentProps } from "react";

import { QueryClientProvider } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useHasMounted, useMountEffect } from "@stll/ui/effects";

import {
  InvoiceRemovalDialogs,
  useInvoiceRemovalStep,
} from "@/features/billing/invoice-removal-action";
import { roleOptions } from "@/lib/auth-queries";
import { createAppQueryClient } from "@/lib/react-query";

type RemovalFixture = Pick<
  ComponentProps<typeof InvoiceRemovalDialogs>,
  "invoice" | "workspaceId"
>;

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
      workOnRemoval: {
        type: "freed_when_credited",
        invoiceId: "00000000-0000-4000-8000-000000000704",
        invoiceNumber: "2026-011",
        creditNoteId: "00000000-0000-4000-8000-000000000705",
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
      workOnRemoval: { type: "freed" },
    },
  },
  {
    workspaceId: WORKSPACE_ID,
    invoice: {
      id: "00000000-0000-4000-8000-000000000704",
      invoiceNumber: "2026-011",
      removal: { type: "correct-only" },
      workOnRemoval: { type: "freed" },
    },
  },
  {
    workspaceId: WORKSPACE_ID,
    invoice: {
      id: "00000000-0000-4000-8000-000000000706",
      invoiceNumber: "2026-007",
      removal: {
        type: "deletable-unsent",
        invoiceNumber: "2026-007",
        numberRelease: "later_reuses",
      },
      workOnRemoval: { type: "freed" },
    },
  },
  {
    workspaceId: WORKSPACE_ID,
    invoice: {
      id: "00000000-0000-4000-8000-000000000707",
      invoiceNumber: "2026-005",
      removal: {
        type: "deletable-unsent",
        invoiceNumber: "2026-005",
        numberRelease: "still_used",
      },
      workOnRemoval: { type: "freed" },
    },
  },
] as const satisfies readonly RemovalFixture[];

const STEP_LABELS = {
  delete: "billing.invoices.removal.deleteInvoice",
  correct: "billing.invoices.removal.correctInvoice",
} as const;

const RemovalFixtureButton = ({ invoice, workspaceId }: RemovalFixture) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const step = useInvoiceRemovalStep(invoice.removal);
  return (
    step !== null && (
      <>
        <Button onClick={() => setOpen(true)} size="sm" variant="outline">
          {t(STEP_LABELS[step])}
        </Button>
        <InvoiceRemovalDialogs
          invoice={invoice}
          onClose={() => setOpen(false)}
          open={open ? step : null}
          workspaceId={workspaceId}
        />
      </>
    )
  );
};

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
            <RemovalFixtureButton key={fixture.invoice.id} {...fixture} />
          ))}
      </div>
    </QueryClientProvider>
  );
};
