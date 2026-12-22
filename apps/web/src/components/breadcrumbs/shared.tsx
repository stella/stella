import type { PropsWithChildren } from "react";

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
  /** A crumb for what is open inside the page always follows this one. */
  isParent?: boolean;
};

export const BreadcrumbLink = ({
  to,
  onClick,
  activeWithoutSearch = false,
  isParent = false,
  children,
}: PropsWithChildren<BreadcrumbLinkProps>) => (
  <BreadcrumbItem>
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
  </BreadcrumbItem>
);
