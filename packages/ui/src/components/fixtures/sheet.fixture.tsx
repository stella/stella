import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { useDialogNoticeTarget } from "../dialog-context";
import { ScrollArea } from "../scroll-area";
import {
  Sheet,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
  SheetTrigger,
} from "../sheet";
import "./sheet.fixture.css";

/** The page's notice, which the page renders into whatever stands on top. */
const PageNotice = () => {
  const target = useDialogNoticeTarget();
  return (
    target &&
    createPortal(
      <div className="p-3" data-testid="page-notice">
        <p>Another organization is now open in this browser</p>
        <button type="button">Switch back</button>
      </div>,
      target,
    )
  );
};

const LongContent = () => (
  <div className="h-[2000px]" data-testid="long-content">
    Content
  </div>
);

type NoticeSheetProps = {
  name: string;
  side: "inline-start" | "inline-end" | "block-end";
  className?: string;
  children: ReactNode;
};

const NoticeSheet = ({ name, side, className, children }: NoticeSheetProps) => (
  <Sheet>
    <SheetTrigger>{name}</SheetTrigger>
    <SheetPopup className={className} showCloseButton={false} side={side}>
      {children}
    </SheetPopup>
  </Sheet>
);

/** The ways a sheet is composed in the apps, each with more than it can show. */
const NoticeSheets = () => (
  <>
    <NoticeSheet
      className="h-dvh w-full max-w-none"
      name="Document panel"
      side="inline-end"
    >
      <SheetHeader className="sr-only">
        <SheetTitle>Document panel</SheetTitle>
      </SheetHeader>
      <div className="flex h-full">
        <ScrollArea className="flex-1">
          <LongContent />
        </ScrollArea>
      </div>
    </NoticeSheet>
    <NoticeSheet name="Navigation" side="inline-start">
      <SheetHeader className="sr-only">
        <SheetTitle>Navigation</SheetTitle>
      </SheetHeader>
      <div className="flex h-full w-full flex-col">
        <ScrollArea className="min-h-0 flex-1">
          <LongContent />
        </ScrollArea>
      </div>
    </NoticeSheet>
    <NoticeSheet name="Invoice" side="block-end">
      <SheetHeader>
        <SheetTitle>Invoice</SheetTitle>
      </SheetHeader>
      <ScrollArea className="min-h-0 flex-1">
        <LongContent />
      </ScrollArea>
    </NoticeSheet>
    <NoticeSheet name="History" side="inline-end">
      <SheetHeader>
        <SheetTitle>History</SheetTitle>
      </SheetHeader>
      <SheetPanel>
        <LongContent />
      </SheetPanel>
    </NoticeSheet>
    <NoticeSheet name="Contact form" side="inline-end">
      <SheetHeader>
        <SheetTitle>Contact form</SheetTitle>
      </SheetHeader>
      <SheetPanel>
        <LongContent />
      </SheetPanel>
      <SheetFooter>
        <button type="button">Save</button>
      </SheetFooter>
    </NoticeSheet>
  </>
);

const SheetFixture = () => (
  <main>
    <PageNotice />
    <NoticeSheets />
    <Sheet>
      <SheetTrigger>Full-width inspector</SheetTrigger>
      <SheetPopup
        className="h-dvh w-full max-w-none border-0"
        closeLabel="Close"
        side="inline-end"
      >
        <SheetTitle>Full-width inspector</SheetTitle>
        <div data-testid="inspector-content">Inspector content</div>
      </SheetPopup>
    </Sheet>
    <Sheet>
      <SheetTrigger>Normal-width sheet</SheetTrigger>
      <SheetPopup closeLabel="Close">
        <SheetTitle>Normal-width sheet</SheetTitle>
        <div data-testid="normal-content">Sheet content</div>
      </SheetPopup>
    </Sheet>
  </main>
);

const root = document.querySelector("#root");
if (root === null) {
  panic("Missing sheet fixture root");
}
createRoot(root).render(<SheetFixture />);
