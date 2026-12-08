import type { ReactNode } from "react";

/**
 * A citation chip with the punctuation that closes on it ("[22].", "(NS
 * 30 Cdo 1/2020)"), kept on one line. A chip is an atomic box, after which a
 * browser may break the line even before a full stop, stranding it at the
 * start of the next line. The chip's own label still wraps inside its box.
 */
export const CitationClosing = ({
  children,
  closing,
}: {
  children: ReactNode;
  closing: ReactNode;
}) =>
  closing === undefined || closing === null || closing === "" ? (
    children
  ) : (
    <span className="whitespace-nowrap">
      {children}
      {closing}
    </span>
  );
