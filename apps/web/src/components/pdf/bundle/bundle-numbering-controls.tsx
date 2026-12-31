import { useTranslations } from "use-intl";

import {
  BUNDLE_FONTS,
  BUNDLE_LIMITS,
  BUNDLE_POSITIONS,
} from "@stll/api-contract/pdf-bundle";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { NumberInput } from "@stll/ui/number-input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import type { BundleNumbering } from "@/lib/pdf/bundle/bundle-protocol";

type BundleNumberingControlsProps = {
  mode: "bates" | "bundle";
  numbering: BundleNumbering;
  onChange: (update: (current: BundleNumbering) => BundleNumbering) => void;
};

const POSITION_LABELS = {
  "top-left": "topLeft",
  "top-center": "topCenter",
  "top-right": "topRight",
  "bottom-left": "bottomLeft",
  "bottom-center": "bottomCenter",
  "bottom-right": "bottomRight",
} as const satisfies Record<BundleNumbering["position"], string>;

const isFont = (value: string): value is (typeof BUNDLE_FONTS)[number] =>
  BUNDLE_FONTS.some((font) => font === value);

const isPosition = (
  value: string,
): value is (typeof BUNDLE_POSITIONS)[number] =>
  BUNDLE_POSITIONS.some((position) => position === value);

export const BundleNumberingControls = ({
  mode,
  numbering,
  onChange,
}: BundleNumberingControlsProps) => {
  const t = useTranslations();
  return (
    <div className="grid grid-cols-2 items-end gap-3">
      {mode === "bundle" && (
        <Select
          value={numbering.type}
          onValueChange={(type) => {
            if (type === "bates") {
              onChange((current) => ({
                type: "bates",
                prefix: "",
                start: current.start,
                digits: 6,
                position: current.position,
                font: current.font,
                size: current.size,
                margin: current.margin,
              }));
            }
            if (type === "pages") {
              onChange((current) => ({
                type: "pages",
                start: current.start,
                position: current.position,
                font: current.font,
                size: current.size,
                margin: current.margin,
              }));
            }
          }}
        >
          <SelectTrigger aria-label={t("workspaces.pdf.bundle.numbering")}>
            <SelectValue>
              {(value) =>
                value === "pages"
                  ? t("workspaces.pdf.bundle.pageNumbers")
                  : t("workspaces.pdf.bundle.batesNumbering")
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="pages">
              {t("workspaces.pdf.bundle.pageNumbers")}
            </SelectItem>
            <SelectItem value="bates">
              {t("workspaces.pdf.bundle.batesNumbering")}
            </SelectItem>
          </SelectPopup>
        </Select>
      )}
      {numbering.type === "bates" && (
        <Label>
          {t("workspaces.pdf.bundle.prefix")}
          <Input
            maxLength={BUNDLE_LIMITS.prefix}
            value={numbering.prefix}
            onChange={(event) => {
              const prefix = event.currentTarget.value;
              onChange((current) =>
                current.type === "bates" ? { ...current, prefix } : current,
              );
            }}
          />
        </Label>
      )}
      <Label>
        {t("workspaces.pdf.bundle.start")}
        <NumberInput
          max={BUNDLE_LIMITS.start}
          min={0}
          value={numbering.start}
          onValueChange={(start) => {
            if (start !== null) {
              onChange((current) => ({ ...current, start }));
            }
          }}
        />
      </Label>
      {numbering.type === "bates" && (
        <Label>
          {t("workspaces.pdf.bundle.digits")}
          <NumberInput
            max={BUNDLE_LIMITS.digits}
            min={1}
            value={numbering.digits}
            onValueChange={(digits) => {
              if (digits !== null) {
                onChange((current) =>
                  current.type === "bates" ? { ...current, digits } : current,
                );
              }
            }}
          />
        </Label>
      )}
      <Select
        value={numbering.position}
        onValueChange={(position) => {
          if (position && isPosition(position)) {
            onChange((current) => ({ ...current, position }));
          }
        }}
      >
        <SelectTrigger aria-label={t("workspaces.pdf.bundle.position")}>
          <SelectValue>
            {() =>
              t(`workspaces.pdf.bundle.${POSITION_LABELS[numbering.position]}`)
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {BUNDLE_POSITIONS.map((position) => (
            <SelectItem key={position} value={position}>
              {t(`workspaces.pdf.bundle.${POSITION_LABELS[position]}`)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Select
        value={numbering.font}
        onValueChange={(font) => {
          if (font && isFont(font)) {
            onChange((current) => ({ ...current, font }));
          }
        }}
      >
        <SelectTrigger aria-label={t("workspaces.pdf.bundle.font")}>
          <SelectValue>{() => numbering.font}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {BUNDLE_FONTS.map((font) => (
            <SelectItem key={font} value={font}>
              {font}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Label>
        {t("workspaces.pdf.bundle.size")}
        <NumberInput
          max={BUNDLE_LIMITS.maxSize}
          min={BUNDLE_LIMITS.minSize}
          value={numbering.size}
          onValueChange={(size) => {
            if (size !== null) {
              onChange((current) => ({ ...current, size }));
            }
          }}
        />
      </Label>
      <Label>
        {t("workspaces.pdf.bundle.margin")}
        <NumberInput
          max={BUNDLE_LIMITS.maxMargin}
          min={BUNDLE_LIMITS.minMargin}
          value={numbering.margin}
          onValueChange={(margin) => {
            if (margin !== null) {
              onChange((current) => ({ ...current, margin }));
            }
          }}
        />
      </Label>
    </div>
  );
};
