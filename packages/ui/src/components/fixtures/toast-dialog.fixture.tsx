import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import {
  AlertDialog,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../alert-dialog";
import { Button } from "../button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../dialog";
import {
  Sheet,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
  SheetTrigger,
} from "../sheet";
import { ToastProvider, stellaToast } from "../toast";

const LONG_TEXT = "The clause was not saved. ".repeat(60);

const saveOnce = () => {
  stellaToast.error("Not saved", { description: LONG_TEXT, timeout: 0 });
  stellaToast.info("Try again", { timeout: 0 });
};

const saveAll = () => {
  for (const clause of ["First", "Second", "Third"]) {
    stellaToast.error(`${clause} clause not saved`, {
      description: LONG_TEXT,
      timeout: 0,
    });
  }
};

const Actions = ({ onSave = saveOnce }: { onSave?: () => void }) => (
  <>
    <Button variant="outline">Cancel</Button>
    <Button onClick={onSave}>Save</Button>
  </>
);

const TallContent = () => <p>{LONG_TEXT.repeat(4)}</p>;

const ToastDialogFixture = () => (
  <ToastProvider closeLabel="Close notification">
    <main>
      <Dialog>
        <DialogTrigger>short dialog</DialogTrigger>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Rename</DialogTitle>
          </DialogHeader>
          <DialogFooter>
            <Actions />
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <Dialog>
        <DialogTrigger>tall dialog</DialogTrigger>
        <DialogPopup size="xl">
          <DialogHeader>
            <DialogTitle>Edit clause</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <TallContent />
          </DialogPanel>
          <DialogFooter>
            <Actions />
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <Dialog>
        <DialogTrigger>dialog of many clauses</DialogTrigger>
        <DialogPopup size="xl">
          <DialogHeader>
            <DialogTitle>Edit clauses</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <TallContent />
          </DialogPanel>
          <DialogFooter>
            <Actions onSave={saveAll} />
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <Dialog>
        <DialogTrigger>fullscreen dialog</DialogTrigger>
        <DialogPopup mobileLayout="fullscreen">
          <DialogHeader>
            <DialogTitle>Find clause</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <TallContent />
          </DialogPanel>
          <DialogFooter>
            <Actions />
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <AlertDialog>
        <AlertDialogTrigger>alert dialog</AlertDialogTrigger>
        <AlertDialogPopup>
          <AlertDialogTitle>Delete clause?</AlertDialogTitle>
          <AlertDialogFooter>
            <Actions />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <Sheet>
        <SheetTrigger>sheet</SheetTrigger>
        <SheetPopup closeLabel="Close">
          <SheetHeader>
            <SheetTitle>Details</SheetTitle>
          </SheetHeader>
          <SheetPanel>
            <TallContent />
          </SheetPanel>
          <SheetFooter>
            <Actions />
          </SheetFooter>
        </SheetPopup>
      </Sheet>
      <AlertDialog>
        <AlertDialogTrigger>alert dialog of many clauses</AlertDialogTrigger>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete clauses?</AlertDialogTitle>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Actions onSave={saveAll} />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <Sheet>
        <SheetTrigger>sheet of many clauses</SheetTrigger>
        <SheetPopup closeLabel="Close">
          <SheetHeader>
            <SheetTitle>Clauses</SheetTitle>
          </SheetHeader>
          <SheetPanel>
            <TallContent />
          </SheetPanel>
          <SheetFooter>
            <Actions onSave={saveAll} />
          </SheetFooter>
        </SheetPopup>
      </Sheet>
    </main>
  </ToastProvider>
);

const root = document.querySelector("#root");
if (root === null) {
  panic("Missing toast dialog fixture root");
}
createRoot(root).render(<ToastDialogFixture />);
