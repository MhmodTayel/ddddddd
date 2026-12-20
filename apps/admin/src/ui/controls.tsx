import {
  AlertDialog,
  Button,
  Description,
  FieldError,
  Input,
  Label,
  ListBox,
  NumberField,
  Select,
  Switch,
  TextArea,
  TextField,
} from "@heroui/react";
import type { ReactNode } from "react";
import { t } from "../i18n/index.ts";

export function TextInput({
  label,
  value,
  onChange,
  error,
  help,
  placeholder,
  dir,
  isDisabled,
  isRequired,
  type,
  className,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  error?: string | undefined;
  help?: string;
  placeholder?: string;
  dir?: "ltr" | "rtl" | "auto";
  isDisabled?: boolean;
  isRequired?: boolean;
  type?: string;
  className?: string;
}) {
  return (
    <TextField
      value={value}
      onChange={onChange}
      isInvalid={!!error}
      isDisabled={isDisabled}
      isRequired={isRequired}
      type={type}
      className={className}
      fullWidth
    >
      <Label>{label}</Label>
      <Input placeholder={placeholder} dir={dir} />
      {help ? <Description>{help}</Description> : null}
      <FieldError>{error}</FieldError>
    </TextField>
  );
}

export function TextAreaInput({
  label,
  value,
  onChange,
  error,
  help,
  rows = 3,
  dir,
  isDisabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  error?: string | undefined;
  help?: string;
  rows?: number;
  dir?: "ltr" | "rtl" | "auto";
  isDisabled?: boolean;
}) {
  return (
    <TextField
      value={value}
      onChange={onChange}
      isInvalid={!!error}
      isDisabled={isDisabled}
      fullWidth
    >
      <Label>{label}</Label>
      <TextArea rows={rows} dir={dir} />
      {help ? <Description>{help}</Description> : null}
      <FieldError>{error}</FieldError>
    </TextField>
  );
}

export function NumInput({
  label,
  value,
  onChange,
  min,
  max,
  step,
  error,
  help,
  isDisabled,
  className,
}: {
  label: string;
  value: number | null;
  onChange: (v: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  error?: string | undefined;
  help?: string;
  isDisabled?: boolean;
  className?: string;
}) {
  return (
    <NumberField
      value={value ?? Number.NaN}
      onChange={(v) => onChange(Number.isNaN(v) ? null : v)}
      minValue={min}
      maxValue={max}
      step={step}
      isInvalid={!!error}
      isDisabled={isDisabled}
      className={className}
      fullWidth
      formatOptions={{ useGrouping: false, maximumFractionDigits: 3 }}
    >
      <Label>{label}</Label>
      <NumberField.Group>
        <NumberField.DecrementButton />
        <NumberField.Input />
        <NumberField.IncrementButton />
      </NumberField.Group>
      {help ? <Description>{help}</Description> : null}
      <FieldError>{error}</FieldError>
    </NumberField>
  );
}

export function SwitchRow({
  label,
  help,
  value,
  onChange,
  isDisabled,
}: {
  label: string;
  help?: string;
  value: boolean;
  onChange: (v: boolean) => void;
  isDisabled?: boolean;
}) {
  return (
    <Switch isSelected={value} onChange={onChange} isDisabled={isDisabled}>
      <Switch.Control>
        <Switch.Thumb />
      </Switch.Control>
      <Switch.Content>
        <Label>{label}</Label>
        {help ? <Description>{help}</Description> : null}
      </Switch.Content>
    </Switch>
  );
}

export function SelectField<K extends string>({
  label,
  value,
  options,
  onChange,
  isDisabled,
  className,
  help,
  error,
}: {
  label: string;
  value: K;
  options: { id: K; label: string }[];
  onChange: (v: K) => void;
  isDisabled?: boolean;
  className?: string;
  help?: string;
  error?: string | undefined;
}) {
  return (
    <Select
      value={value}
      onChange={(k) => {
        if (k !== null) onChange(String(k) as K);
      }}
      isDisabled={isDisabled}
      isInvalid={!!error}
      className={className}
      fullWidth
      placeholder={t.common.select}
    >
      <Label>{label}</Label>
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      {help ? <Description>{help}</Description> : null}
      <FieldError>{error}</FieldError>
      <Select.Popover>
        <ListBox>
          {options.map((o) => (
            <ListBox.Item key={o.id} id={o.id} textValue={o.label}>
              {o.label}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

/** Controlled `AlertDialog` (no trigger button): the caller owns `isOpen`. */
export function ConfirmDialog({
  isOpen,
  onOpenChange,
  title,
  children,
  confirmLabel,
  onConfirm,
  status = "accent",
  isPending,
  isDisabled,
  cancelLabel,
}: {
  isOpen: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  cancelLabel?: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
  status?: "accent" | "danger" | "warning";
  isPending?: boolean;
  isDisabled?: boolean;
}) {
  return (
    <AlertDialog>
      <AlertDialog.Backdrop isOpen={isOpen} onOpenChange={onOpenChange}>
        <AlertDialog.Container>
          <AlertDialog.Dialog className="sm:max-w-lg">
            <AlertDialog.CloseTrigger />
            <AlertDialog.Header>
              <AlertDialog.Icon status={status} />
              <AlertDialog.Heading>{title}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body>{children}</AlertDialog.Body>
            <AlertDialog.Footer>
              <Button slot="close" variant="tertiary">
                {cancelLabel ?? t.common.cancel}
              </Button>
              <Button
                variant={status === "danger" ? "danger" : "primary"}
                isPending={isPending}
                isDisabled={isDisabled}
                onPress={() => void onConfirm()}
              >
                {confirmLabel}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
