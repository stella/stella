import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

/** Title, notice, provenance and text keep their positions as the document loads. */
export const GuidanceReaderShell = ({
  title,
  header,
  body,
  footer,
}: {
  title: ReactNode;
  header: ReactNode;
  body: ReactNode;
  footer: ReactNode;
}) => (
  <article className="mx-auto flex w-full max-w-[740px] flex-col gap-5 px-4 py-6 wrap-anywhere sm:px-10 sm:py-10">
    <Heading
      level={1}
      variant="display"
      dir="auto"
      style={{ fontFamily: "var(--reader-body-font, serif)" }}
    >
      {title}
    </Heading>
    <div className="text-muted-foreground text-sm">
      <PendingText barClassName="w-80 max-w-full" id="guidance.notCaseLaw" />
    </div>
    <header className="flex flex-col gap-1 border-b pb-5">{header}</header>
    <div
      className="flex flex-col gap-5 text-lg"
      style={{
        fontFamily: "var(--reader-body-font, serif)",
        lineHeight: "var(--reader-body-line-height, 1.65)",
      }}
    >
      {body}
    </div>
    <footer className="text-muted-foreground flex flex-col gap-1 border-t pt-4 text-xs">
      {footer}
    </footer>
  </article>
);

/** Placeholder paragraphs while the text loads, about a screen of them. */
const GUIDANCE_PARAGRAPH_LINES_PENDING = [
  { key: "a", width: "w-full" },
  { key: "b", width: "w-11/12" },
  { key: "c", width: "w-full" },
  { key: "d", width: "w-3/4" },
] as const;

/** The issuer line and the reference, at the header's type sizes. */
const GuidanceHeaderPending = () => (
  <>
    <div className="text-sm">
      <FaceLabelPending className="w-48" />
    </div>
    <div className="text-sm">
      <FaceLabelPending className="w-32" />
    </div>
  </>
);

/** The text's lines at the body's type size and spacing. */
const GuidanceTextPending = () => (
  <div aria-hidden="true" className="flex flex-col gap-5">
    {GUIDANCE_PARAGRAPH_LINES_PENDING.map((line) => (
      <div className="flex" key={line.key}>
        <FaceLabelPending className={line.width} />
      </div>
    ))}
  </div>
);

const GuidanceReaderPendingView = () => (
  <GuidanceReaderShell
    title={<FaceLabelPending className="w-3/4" />}
    header={<GuidanceHeaderPending />}
    body={<GuidanceTextPending />}
    footer={
      <div>
        <FaceLabelPending className="w-56" />
      </div>
    }
  />
);

export const GuidanceReaderPending = framePendingView(
  GuidanceReaderPendingView,
);
