import {useState} from "react";
import {createRoot} from "react-dom/client";

import {ReviewDecisionActions} from "../../review/review-decision-actions";
import {AlertDialogFooter} from "../alert-dialog";
import {Button} from "../button";
import {DecisionBar} from "../decision-bar";
import {DestructiveConfirm, DestructiveConfirmDialog} from "../destructive-confirm-dialog";
import {Dialog, DialogFooter, DialogPopup, DialogTitle} from "../dialog";
import {DialogProvider} from "../dialog-context";
import {Input} from "../input";
import {Menu, MenuItem, MenuPopup, MenuTrigger} from "../menu";
import {Popover, PopoverTrigger, PopoverPopup} from "../popover";
import {SheetFooter} from "../sheet";
import {TooltipProvider} from "../tooltip";
import "./decision-bar.fixture.css";

const rtl=new URLSearchParams(location.search).has("rtl");
document.documentElement.dir=rtl?"rtl":"ltr";
document.documentElement.lang=rtl?"ar":"en";

const Confirmation = () => {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState("Unchanged");
  const controlled = new URLSearchParams(location.search).has("controlled");
  const action = (label: string) => async () => {
    setResult(label);
    return await Promise.resolve("done" as const);
  };
  return (
    <TooltipProvider>
      {controlled && (
        <>
          <Input aria-label="Name" />
          <Button>Other</Button>
          <Button onClick={() => setOpen(true)}>Remove</Button>
          <Menu>
            <MenuTrigger render={<Button />}>More</MenuTrigger>
            <MenuPopup>
              <MenuItem onClick={() => setOpen(true)}>Remove item</MenuItem>
            </MenuPopup>
          </Menu>
        </>
      )}
      <DestructiveConfirm
        {...(controlled
          ? { open, onOpenChange: setOpen }
          : { trigger: <Button>Remove</Button> })}
        alternative={{ label: "Archive", onConfirm: action("Archived") }}
        cancelLabel="Cancel"
        confirmLabel="Delete"
        describeFailure={() => "Could not delete"}
        description="This cannot be undone."
        onConfirm={action("Deleted")}
        title="Delete item?"
      />
      <output>{result}</output>
    </TooltipProvider>
  );
};

/** Confirmations with more to read than a screen holds. */
const LongConfirmations = () => {
  const common = {
    cancelLabel: "Cancel",
    confirmLabel: "Delete",
    describeFailure: () => "Could not delete",
    description: Array.from({ length: 40 }, (_, line) => (
      <span className="block" key={`line-${line}`}>
        {`Line ${line + 1}`}
      </span>
    )),
    onConfirm: async () =>
      await Promise.resolve({
        type: "failed" as const,
        message: "Could not delete",
      }),
  };
  const [open, setOpen] = useState<"simple" | "typed" | null>(null);
  const close = () => setOpen(null);
  return (
    <TooltipProvider>
      <Button onClick={() => setOpen("simple")}>Simple</Button>
      <Button onClick={() => setOpen("typed")}>Typed</Button>
      <DestructiveConfirm
        {...common}
        onOpenChange={close}
        open={open === "simple"}
        title="Delete item?"
      />
      <DestructiveConfirmDialog
        {...common}
        confirmation="Lease"
        inputLabel="Type the name"
        loading={false}
        onOpenChange={close}
        phrase="in-title"
        open={open === "typed"}
        title="Delete “Lease”?"
      />
    </TooltipProvider>
  );
};

/**
 * A list far down the page that drops an item only on `drop-item`. With `single`
 * it has one item, without it three. With `at-once` the question, and the dialog an item is
 * edited in, leave with the item in one commit after the awaited write.
 */
const DeletableItems = () => {
  const params = new URLSearchParams(location.search);
  const atOnce = params.has("at-once");
  const [items, setItems] = useState(
    params.has("single") ? ["First"] : ["First", "Second", "Third"],
  );
  const [asked, setAsked] = useState<string | null>(null);
  const [edited, setEdited] = useState<string | null>(null);
  const dropped = async () => {
    await new Promise((resolve) => {
      window.addEventListener("drop-item", resolve, { once: true });
    });
    setItems((current) => current.filter((item) => item !== asked));
    setEdited(null);
  };
  return (
    <DialogProvider
      labels={{ close: "Close", unsavedChanges: "", unsavedChangesClose: "" }}
    >
      <main>
        <div style={{ height: 1200 }} />
        <h2>Items</h2>
        <ul>
          {items.map((item) => (
            <li className="flex gap-2" key={item}>
              <Input aria-label={`Note ${item}`} />
              <Button onClick={() => setAsked(item)}>{`Delete ${item}`}</Button>
              {atOnce && (
                <Button onClick={() => setEdited(item)}>{`Edit ${item}`}</Button>
              )}
              <Menu>
                <MenuTrigger render={<Button />}>{`More ${item}`}</MenuTrigger>
                <MenuPopup>
                  <MenuItem onClick={() => setAsked(item)}>Delete</MenuItem>
                </MenuPopup>
              </Menu>
            </li>
          ))}
        </ul>
        <div style={{ height: 1200 }} />
      </main>
      {edited !== null && (
        <Dialog onOpenChange={() => setEdited(null)} open>
          <DialogPopup>
            <DialogTitle>{edited}</DialogTitle>
            <Button onClick={() => setAsked(edited)}>Delete this</Button>
          </DialogPopup>
        </Dialog>
      )}
      {(!atOnce || asked !== null) && (
        <DestructiveConfirm
          cancelLabel="Cancel"
          confirmLabel="Delete item"
          describeFailure={() => "Could not delete"}
          onConfirm={async () => {
            const gone = dropped();
            if (atOnce) {
              await gone;
            }
            return "done" as const;
          }}
          onOpenChange={() => setAsked(null)}
          open={asked !== null}
          title="Delete item?"
        />
      )}
    </DialogProvider>
  );
};

const Fixture=()=>{
 const saveLabel=rtl?"حفظ":"Save";
 const [busy,setBusy]=useState(false);
 const [extra,setExtra]=useState(false);
 const [saved,setSaved]=useState(false);
 return <TooltipProvider><main data-testid="panel" className="flex flex-col gap-5">
 {new URLSearchParams(location.search).has("optional")&&<section data-testid="optional">
 <DialogFooter><DecisionBar footer cancel={<Button variant="outline" onClick={()=>setExtra(value=>!value)}>Cancel</Button>} main={extra&&<Button>Save</Button>}/></DialogFooter>
 </section>}
 {new URLSearchParams(location.search).has("back")&&<section data-testid="choices">
 <DialogFooter><Button>Done</Button></DialogFooter>
 <DialogFooter><DecisionBar footer start={<Button>Undo</Button>} cancel={<Button>Cancel</Button>} others={[<Button key="all">Apply all</Button>]} main={<Button>Apply</Button>}/></DialogFooter>
 <DialogFooter><DecisionBar footer cancel={<Button>Back</Button>} others={[<Button key="alt">Download</Button>]} main={<Button>Save</Button>}/></DialogFooter>
 </section>}
 {new URLSearchParams(location.search).has("popup")&&<DialogFooter>
 <DecisionBar footer start={<Button variant="outline">Reset</Button>} main={<Button>Apply</Button>} others={[<Popover key="preview"><PopoverTrigger render={<Button variant="outline"/>}>Preview</PopoverTrigger><PopoverPopup><Button variant="ghost">Inside</Button></PopoverPopup></Popover>]}/>
 </DialogFooter>}
 {new URLSearchParams(location.search).has("five")&&<DialogFooter>
 <Button variant="destructive">Delete</Button><Button variant="outline">Reset</Button><Button variant="outline">Copy</Button><Button variant="outline">Cancel</Button><Button>Save</Button>
 </DialogFooter>}
 <form onSubmit={event=>{event.preventDefault();setSaved(true)}}>
 <DecisionBar destructive={<Button type="button" variant="destructive-ghost">{rtl?"حذف":"Delete"}</Button>}
 others={[<Button key="cancel" type="button" variant="outline">{rtl?"إلغاء":"Cancel"}</Button>,extra&&<Button key="later" type="button" variant="ghost">Later</Button>]}
 main={<Button type="submit">{busy?"Saving all changes to this document…":saveLabel}</Button>}/>
 {saved&&<output>Saved</output>}
 </form>
 <DialogFooter>{extra&&<Button variant="outline">Reload</Button>}<Button variant="ghost">{rtl?"إلغاء":"Cancel"}</Button><Button>{saveLabel}</Button>{busy&&<Button>Publish</Button>}</DialogFooter>
 <AlertDialogFooter><Button variant="outline">{rtl?"إلغاء":"Cancel"}</Button><Button variant="destructive">{rtl?"حذف":"Delete"}</Button></AlertDialogFooter>
 <SheetFooter><Button variant="outline">{rtl?"رجوع":"Back"}</Button><Button>{rtl?"متابعة":"Continue"}</Button></SheetFooter>
 <ReviewDecisionActions state="pending" emphasis="primary" acceptLabel={rtl?"قبول":"Accept"} rejectLabel={rtl?"تراجع":"Undo"} onAccept={()=>setSaved(true)} onReject={()=>setSaved(false)}/>
 <label><input type="checkbox" checked={busy} onChange={()=>setBusy(!busy)}/>Busy</label>
 <label><input type="checkbox" checked={extra} onChange={()=>setExtra(!extra)}/>Extra</label>
 </main></TooltipProvider>;
};
const Shown = () => {
  const params = new URLSearchParams(location.search);
  if (params.has("long")) {
    return <LongConfirmations />;
  }
  if (params.has("items")) {
    return <DeletableItems />;
  }
  return params.has("confirm") ? <Confirmation /> : <Fixture/>;
};
const root=document.querySelector("#root");
if(root){createRoot(root).render(<Shown />);}
