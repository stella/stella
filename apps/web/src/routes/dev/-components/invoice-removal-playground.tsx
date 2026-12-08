import type { ComponentProps } from "react";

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

export const InvoiceRemovalPlayground = () => (
  <div className="flex flex-wrap items-center gap-2">
    {fixtures.map((fixture) => (
      <InvoiceRemovalAction key={fixture.invoice.id} {...fixture} />
    ))}
  </div>
);
