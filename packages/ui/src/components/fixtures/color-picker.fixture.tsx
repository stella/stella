import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { ColorPicker, ColorPickerContent } from "../color-picker";

const PRESETS = [
  { color: "#ef4444", label: "Red", value: "EF4444" },
  { color: "#3b82f6", label: "Blue", value: "3B82F6" },
];

const ColorPickerFixture = () => {
  const [value, setValue] = useState("EF4444");

  const [lastValue, setLastValue] = useState<string | null>(null);
  useEffect(() => {
    document.documentElement.dataset["colorPickerReady"] = "true";
    return () => {
      delete document.documentElement.dataset["colorPickerReady"];
    };
  }, []);

  return (
    <main>
      <ColorPicker
        columns={2}
        onSelect={setValue}
        presets={PRESETS}
        trigger={<button type="button">Choose color</button>}
        value={value}
      />
      <ColorPickerContent
        presentation="inline"
        size="sm"
        custom={{
          lastValue,
          area: "Saturation and brightness",
          areaValue: ({ brightness, saturation }) =>
            `Saturation ${saturation}%, brightness ${brightness}%`,
          customHex: "Custom hex color",
          hue: "Hue",
          more: "Custom color",
        }}
        onSelect={(next) => {
          setValue(next);
          if (!PRESETS.some((preset) => preset.value === next)) {
            setLastValue(next);
          }
        }}
        presets={PRESETS}
        value={value}
      />
      <fieldset aria-label="Variable colors">
        <ColorPickerContent
          presentation="inline"
          size="sm"
          presets={[
            {
              color: "var(--color-yellow-300)",
              label: "Yellow",
              value: "yellow",
            },
          ]}
          value="yellow"
        />
      </fieldset>
      <fieldset disabled>
        <ColorPickerContent
          presentation="inline"
          size="sm"
          presets={[{ label: "Disabled", value: "112233" }]}
        />
      </fieldset>
      <output aria-label="Selected color">{value}</output>
    </main>
  );
};

const rootElement = document.querySelector("#root");
if (!rootElement) {
  panic("Missing fixture root");
}

createRoot(rootElement).render(<ColorPickerFixture />);
