import { setDialogNoticePlace, setDialogOpen } from "./dialog-stack";
import type { DialogTarget } from "./dialog-stack";
import { dialogNotices } from "./notice-room";
import { requireDialogName } from "./require-dialog-name";

// A form may own the footer or replace it when advancing a step.
// Observe only while a notice is attached to the topmost dialog.
const mountNotice = (viewport: HTMLElement, dialog: DialogTarget) => {
  const target = dialog.host;
  const place = () => {
    const popup = viewport.querySelector(
      '[role="dialog"], [role="alertdialog"]',
    );
    if (!popup) {
      return;
    }
    const footer = popup.querySelector(
      '[data-slot="dialog-footer"],[data-slot="sheet-footer"],[data-slot="alert-dialog-footer"]',
    );
    if (footer) {
      if (target.nextElementSibling !== footer) {
        footer.before(target);
      }
      setDialogNoticePlace(dialog, "end");
      return;
    }
    // Without a footer a sheet is a whole screen of its own on a phone, whose
    // keyboard covers the lower edge: the notice follows the sheet's title.
    const header = popup.querySelector(':scope > [data-slot="sheet-header"]');
    if (header) {
      if (header.nextElementSibling !== target) {
        header.after(target);
      }
    } else if (target.parentElement !== popup) {
      popup.append(target);
    }
    setDialogNoticePlace(dialog, header ? "start" : "end");
  };
  place();
  const observer = new MutationObserver(place);
  observer.observe(viewport, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    target.remove();
  };
};
/**
 * The ref of every dialog's viewport: checks the dialog's name and tells the
 * notices that a dialog is open. A closing dialog stays mounted for its exit,
 * so the open state is read from the attribute rather than from the mount.
 */
export const dialogViewportRef = (viewport: HTMLElement | null) => {
  requireDialogName(viewport);
  if (viewport === null) {
    return undefined;
  }
  const host = document.createElement("div");
  host.className = "shrink-0";
  const target: DialogTarget = {
    host,
    mount: () => mountNotice(viewport, target),
    notices: dialogNotices,
    place: "end",
  };
  const read = () => {
    setDialogOpen(target, "open" in viewport.dataset);
  };
  read();
  const observer = new MutationObserver(read);
  observer.observe(viewport, { attributeFilter: ["data-open"] });
  return () => {
    observer.disconnect();
    setDialogOpen(target, false);
  };
};
