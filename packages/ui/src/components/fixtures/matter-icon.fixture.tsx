import { createRoot } from "react-dom/client";

import { MatterIcon } from "../matter-icon";
import "./matter-icon.fixture.css";

const theme = getComputedStyle(document.documentElement);
const swatches = [...theme].filter(
  (property) => /^--option-[a-z]+$/u.test(property) && property !== "--option-empty",
);

const root = document.querySelector("#root");
if (root) {
  createRoot(root).render(
    <div className="flex flex-wrap gap-2 p-2">
      {[...swatches, "#000000", "#FFFFFF"].map((color) => (
        <MatterIcon
          className="size-4"
          key={color}
          matter={{ id: color, color, name: "Česká smlouva" }}
        />
      ))}
    </div>,
  );
}
