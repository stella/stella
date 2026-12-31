import { BreadcrumbItem, BreadcrumbSeparator } from "@stll/ui/breadcrumb";
import { Button } from "@stll/ui/button";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { OpenDetail } from "@/components/breadcrumbs/detail-nav-store";
import { BreadcrumbLink } from "@/components/breadcrumbs/shared";
import type { RouterToPath } from "@/lib/types";

type DetailBreadcrumbProps = {
  /** Where the list crumb points, and the callback wired to it once open. */
  to: RouterToPath;
  label: string;
  /** The open item published by the detail view, or null on the list. */
  open: OpenDetail | null;
  listOnly?: boolean;
};

/**
 * "<label>" always names the list. When an item is open in a view-state detail
 * — not an `$id` route — append "› <name>" and turn "<label>" into a button
 * that exits to the list. The open item + name + exit callback live in the nav
 * store the detail view publishes; each section wires its own store and label.
 */
export const DetailBreadcrumb = ({
  to,
  label,
  open,
  listOnly = false,
}: DetailBreadcrumbProps) => {
  if (!open) {
    return <BreadcrumbLink to={to}>{label}</BreadcrumbLink>;
  }

  return (
    <>
      <BreadcrumbItem>
        <Button
          {...open.exitAttributes}
          onClick={open.exit}
          size="inline"
          variant="muted"
        >
          {label}
        </Button>
      </BreadcrumbItem>
      {!listOnly && (
        <>
          <BreadcrumbSeparator className="shrink-0" />
          <BreadcrumbItem
            aria-current="page"
            className="text-foreground max-w-64 min-w-0 font-medium"
            dir="auto"
          >
            <TruncatedText>{open.name}</TruncatedText>
          </BreadcrumbItem>
        </>
      )}
    </>
  );
};
