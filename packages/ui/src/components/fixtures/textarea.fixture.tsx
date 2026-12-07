import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { Textarea } from "../textarea";
import "./textarea.fixture.css";

// A placeholder that wraps over several lines at the fixture's width, so a
// field that grows with its content is taller than its one-line floor.
const LONG_PLACEHOLDER =
  "Summarise the dispute, the parties' positions, the relief sought and every deadline the court has set so far";

const LONG_VALUE = Array.from(
  { length: 12 },
  (_, line) => `Line ${line + 1}`,
).join("\n");

const TextareaFixture = () => (
  <main className="grid w-72 gap-6 p-6">
    <Textarea aria-label="Styled" placeholder={LONG_PLACEHOLDER} />
    <Textarea
      aria-label="Counted"
      maxLength={280}
      placeholder={LONG_PLACEHOLDER}
      showCount
    />
    <Textarea
      aria-label="Capped"
      defaultValue={LONG_VALUE}
      maxLength={280}
      maxRows={4}
      showCount
    />
    <p>
      <Textarea aria-label="Inline" inline placeholder={LONG_PLACEHOLDER} />
    </p>
  </main>
);

const root = document.querySelector("#root");
if (root === null) {
  panic("Missing textarea fixture root");
}
createRoot(root).render(<TextareaFixture />);
