import type { PropsWithChildren, ReactNode } from "react";

import { Link } from "@tanstack/react-router";

import { BreadcrumbItem } from "@stll/ui/breadcrumb";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { RouterToPath } from "@/lib/types";

type BreadcrumbLinkProps = {
  to: RouterToPath;
  onClick?: () => void;
  /**
   * The route's page is open only without search params: a view its search
   * opens follows as a deeper crumb, so this one links back.
   */
  activeWithoutSearch?: boolean;
  /** A crumb for what is open inside the page follows this one. */
  isParent?: boolean;
  /** Stands beside the name, in the same crumb. */
  action?: ReactNode;
  /** In a tight row it gives up its room after the crumbs above it. */
  keepsName?: boolean;
};

/** A crumb whose name the row's layout shortens last. */
export const KEPT_CRUMB = { "data-crumb-keep": "" } as const;

export const BreadcrumbLink = ({
  to,
  onClick,
  activeWithoutSearch = false,
  isParent = false,
  action,
  keepsName = false,
  children,
}: PropsWithChildren<BreadcrumbLinkProps>) => (
  <BreadcrumbItem {...(keepsName ? KEPT_CRUMB : {})}>
    <Link
      activeOptions={{ exact: true, includeSearch: activeWithoutSearch }}
      activeProps={
        isParent ? {} : { className: "text-foreground font-semibold" }
      }
      className="hover:text-foreground max-w-64 min-w-6 py-0.5"
      onClick={onClick}
      to={to}
    >
      <TruncatedText>{children}</TruncatedText>
    </Link>
    {action}
  </BreadcrumbItem>
);
