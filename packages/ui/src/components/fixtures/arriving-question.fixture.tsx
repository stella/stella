import { useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { containedEventHandler } from "../../hooks/use-contained-handler";
import { focusUnlessWriting, SPEECH_TO_FIELD } from "../../lib/editable-target";
import { Button } from "../button";
import { DestructiveConfirm } from "../destructive-confirm-dialog";
import { Input } from "../input";
import { Textarea } from "../textarea";

const editor = (
  <div
    aria-label="Message"
    contentEditable
    role="textbox"
    suppressContentEditableWarning
    tabIndex={0}
  />
);

const attachField = (host: HTMLElement | null) => {
  if (host !== null && host.shadowRoot === null) {
    const field = document.createElement("input");
    field.ariaLabel = "Message";
    host.attachShadow({ mode: "open" }).append(field);
  }
};

const PLACES: Record<string, ReactNode> = {
  input: <Input aria-label="Message" />,
  textarea: <Textarea aria-label="Message" />,
  editor,
  shadow: <div ref={attachField} />,
  frame: <iframe sandbox="" srcDoc='<input aria-label="Message">' title="Page" />,
  speech: (
    <div {...SPEECH_TO_FIELD}>
      <Button>Stop</Button>
    </div>
  ),
  button: <Button>Send</Button>,
  dialog: (
    <DestructiveConfirm
      cancelLabel="Cancel"
      confirmLabel="Delete rate table"
      describeFailure={() => "Not deleted"}
      onConfirm={async () => await Promise.resolve("done" as const)}
      onOpenChange={() => undefined}
      open
      title="Delete the rate table?"
    />
  ),
};

const place = new URLSearchParams(location.search).get("place") ?? "input";

const Fixture = () => {
  const [question, setQuestion] = useState(0);
  const [allowed, setAllowed] = useState<number[]>([]);
  const [ticks, setTicks] = useState(0);
  return (
    <main>
      {PLACES[place]}
      {/* What the test sends, apart from the keys a person types. */}
      <div
        data-testid="page"
        onDragEnd={() => setTicks(ticks + 1)}
        onReset={() => setQuestion(question + 1)}
      />
      {question > 0 && !allowed.includes(question) && (
        <Button
          key={question}
          onClick={containedEventHandler(() =>
            setAllowed([...allowed, question]),
          )}
          ref={focusUnlessWriting}
        >
          Allow {question}
        </Button>
      )}
      <output>{allowed.join(",")}</output>
      <span data-testid="ticks">{ticks}</span>
    </main>
  );
};

const root = document.querySelector("#root");
if (root !== null) {
  createRoot(root).render(<Fixture />);
}
