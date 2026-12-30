import { setDialogOpen } from "./dialog-stack";
import { dialogNotices } from "./notice-room";
import { requireDialogName } from "./require-dialog-name";

// A form may own the footer or replace it when advancing a step.
// Observe only while a notice is attached to the topmost dialog.
const mountNotice = (viewport: HTMLElement, target: HTMLElement) => {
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
    } else if (target.parentElement !== popup) {
      popup.append(target);
    }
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
  const target = {
    host,
    mount: () => mountNotice(viewport, host),
    notices: dialogNotices,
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
