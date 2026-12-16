import type { OriginalCalendar, OriginalVevent } from "../../src/types/calendar.js";

export function originalCalendar(vevent: OriginalVevent = {}): OriginalCalendar {
  return { vevent, vcalendar: {}, vtimezones: [] };
}
