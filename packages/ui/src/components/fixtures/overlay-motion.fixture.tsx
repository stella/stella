import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../alert-dialog";
import { Dialog, DialogPopup, DialogTitle, DialogTrigger } from "../dialog";
import { Sheet, SheetPopup, SheetTitle, SheetTrigger } from "../sheet";
import { ToastProvider, stellaToast } from "../toast";
import "./overlay-motion.fixture.css";

const OverlayMotionFixture = () => (
  <ToastProvider closeLabel="Close notification" position="bottom-right">
    <main>
      <Dialog>
        <DialogTrigger>Open dialog</DialogTrigger>
        <DialogPopup>
          <DialogTitle>Dialog</DialogTitle>
        </DialogPopup>
      </Dialog>
      <AlertDialog>
        <AlertDialogTrigger>Open alert dialog</AlertDialogTrigger>
        <AlertDialogPopup>
          <AlertDialogTitle>Alert dialog</AlertDialogTitle>
        </AlertDialogPopup>
      </AlertDialog>
      <Sheet>
        <SheetTrigger>Open sheet</SheetTrigger>
        <SheetPopup closeLabel="Close">
          <SheetTitle>Sheet</SheetTitle>
        </SheetPopup>
      </Sheet>
      <button
        type="button"
        onClick={() => {
          stellaToast.success("Saved", { timeout: 0 });
        }}
      >
        Show toast
      </button>
    </main>
  </ToastProvider>
);

const root = document.querySelector("#root");
if (root === null) {
  panic("Missing overlay motion fixture root");
}
createRoot(root).render(<OverlayMotionFixture />);
