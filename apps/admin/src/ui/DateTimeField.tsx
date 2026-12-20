import { Calendar, DateField, DatePicker, TimeField } from "@heroui/react";
import { type CalendarDate, Time, toCalendarDate, toZoned } from "@internationalized/date";
import { isoToZoned, zonedToIso } from "../lib/datetime.ts";

/**
 * A date (`DatePicker`) and a time (`TimeField`) that together edit one ISO instant, shown in the
 * room's timezone. Must be rendered inside an `I18nProvider` (en-GB: 24 h, dd/mm/yyyy).
 */
export function DateTimeField({
  label,
  value,
  tz,
  onChange,
  error,
  isDisabled,
}: {
  label: string;
  value: string | null;
  tz: string;
  onChange: (iso: string | null) => void;
  error?: string | undefined;
  isDisabled?: boolean;
}) {
  const z = isoToZoned(value, tz);
  const date: CalendarDate | null = z ? toCalendarDate(z) : null;
  const time = z ? new Time(z.hour, z.minute) : null;

  const setDate = (d: CalendarDate | null) => {
    if (!d) return onChange(null);
    const base = toZoned(d, tz);
    onChange(zonedToIso(base.set({ hour: z?.hour ?? 19, minute: z?.minute ?? 0 })));
  };
  const setTime = (tm: Time | null) => {
    if (!z || !tm) return;
    onChange(zonedToIso(z.set({ hour: tm.hour, minute: tm.minute })));
  };

  return (
    <fieldset className="flex flex-col gap-1" disabled={isDisabled}>
      <legend className="mb-1 text-sm font-medium">{label}</legend>
      <div className="flex flex-wrap items-start gap-3">
        <DatePicker
          aria-label={`${label}: date`}
          value={date}
          onChange={setDate}
          isInvalid={!!error}
          isDisabled={isDisabled}
          className="w-44"
        >
          <DateField.Group fullWidth>
            <DateField.Input>
              {(segment) => <DateField.Segment segment={segment} />}
            </DateField.Input>
            <DateField.Suffix>
              <DatePicker.Trigger>
                <DatePicker.TriggerIndicator />
              </DatePicker.Trigger>
            </DateField.Suffix>
          </DateField.Group>
          <DatePicker.Popover>
            <Calendar aria-label={`${label}: choose date`}>
              <Calendar.Header>
                <Calendar.YearPickerTrigger>
                  <Calendar.YearPickerTriggerHeading />
                  <Calendar.YearPickerTriggerIndicator />
                </Calendar.YearPickerTrigger>
                <Calendar.NavButton slot="previous" />
                <Calendar.NavButton slot="next" />
              </Calendar.Header>
              <Calendar.Grid>
                <Calendar.GridHeader>
                  {(day) => <Calendar.HeaderCell>{day}</Calendar.HeaderCell>}
                </Calendar.GridHeader>
                <Calendar.GridBody>{(d) => <Calendar.Cell date={d} />}</Calendar.GridBody>
              </Calendar.Grid>
            </Calendar>
          </DatePicker.Popover>
        </DatePicker>
        <TimeField
          aria-label={`${label}: time`}
          value={time}
          onChange={setTime}
          hourCycle={24}
          shouldForceLeadingZeros
          isDisabled={isDisabled || !z}
          isInvalid={!!error}
          className="w-28"
        >
          <TimeField.Group fullWidth>
            <TimeField.Input>
              {(segment) => <TimeField.Segment segment={segment} />}
            </TimeField.Input>
          </TimeField.Group>
        </TimeField>
        {value ? (
          <button
            type="button"
            className="mt-2 text-xs text-muted underline hover:text-foreground"
            onClick={() => onChange(null)}
          >
            Clear
          </button>
        ) : null}
      </div>
      {error ? <p className="text-xs text-danger">{error}</p> : null}
    </fieldset>
  );
}
