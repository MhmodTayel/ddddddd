import {
  ColorArea,
  ColorField,
  ColorPicker,
  ColorSlider,
  ColorSwatch,
  Label,
  parseColor,
} from "@heroui/react";
import { toHex } from "../lib/color.ts";

/** Swatch button + popover (area, hue slider, hex field). Emits `#rrggbb`. */
export function ColorInput({
  label,
  value,
  onChange,
  isDisabled,
}: {
  label: string;
  value: string | undefined;
  onChange: (hex: string) => void;
  isDisabled?: boolean;
}) {
  const hex = toHex(value) ?? "#808080";
  const color = parseColor(hex).toFormat("hsb");
  return (
    <ColorPicker value={color} onChange={(c) => onChange(c.toString("hex"))}>
      <ColorPicker.Trigger
        isDisabled={isDisabled}
        aria-label={`${label}: ${hex}`}
        className="flex w-full items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-start text-sm hover:bg-default/60"
      >
        <ColorSwatch className="size-6 shrink-0 rounded-md" />
        <span className="flex-1">{label}</span>
        <span className="tnum font-mono text-xs text-muted">{hex}</span>
      </ColorPicker.Trigger>
      <ColorPicker.Popover>
        <div className="flex w-56 flex-col gap-3 p-1">
          <ColorArea
            colorSpace="hsb"
            xChannel="saturation"
            yChannel="brightness"
            className="h-36 w-full"
          >
            <ColorArea.Thumb />
          </ColorArea>
          <ColorSlider channel="hue" colorSpace="hsb">
            <ColorSlider.Track>
              <ColorSlider.Thumb />
            </ColorSlider.Track>
          </ColorSlider>
          <ColorField
            aria-label={`${label} hex`}
            onChange={(c) => c && onChange(c.toString("hex"))}
            value={parseColor(hex)}
          >
            <Label className="sr-only">{label} hex</Label>
            <ColorField.Group>
              <ColorField.Input />
            </ColorField.Group>
          </ColorField>
        </div>
      </ColorPicker.Popover>
    </ColorPicker>
  );
}
