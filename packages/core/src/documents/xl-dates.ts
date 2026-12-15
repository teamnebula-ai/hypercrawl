/**
 * Excel serial dates -> ISO 8601, decided by the cell's number format.
 *
 * Shared by the XLSX and the legacy XLS (BIFF8) readers. A serial is days since
 * the workbook epoch plus a day fraction for the time:
 * - 1900 system (the default): day 1 = 1900-01-01, and Excel keeps Lotus 1-2-3's bug
 *   that 1900 was a leap year, so serial 60 is the phantom 1900-02-29 and every
 *   serial from 61 on is one day "late" (61 = 1900-03-01).
 * - 1904 system (`date1904`, old Mac workbooks): day 0 = 1904-01-01, no phantom day.
 */

/** Built-in number formats that show a date and/or time (ECMA-376 18.8.30 + common locale ids). */
const BUILTIN_DATE_FORMATS: Record<number, string> = {
  14: "yyyy-mm-dd", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy",
  18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "yyyy-mm-dd h:mm",
  27: "yyyy-mm-dd", 28: "yyyy-mm-dd", 29: "yyyy-mm-dd", 30: "yyyy-mm-dd", 31: "yyyy-mm-dd",
  32: "h:mm:ss", 33: "h:mm:ss", 34: "h:mm:ss", 35: "h:mm:ss", 36: "yyyy-mm-dd",
  45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss.0",
  50: "yyyy-mm-dd", 51: "yyyy-mm-dd", 52: "yyyy-mm-dd", 53: "yyyy-mm-dd", 54: "yyyy-mm-dd",
  55: "yyyy-mm-dd", 56: "yyyy-mm-dd", 57: "yyyy-mm-dd", 58: "yyyy-mm-dd",
};

export type DateKind = "date" | "time" | "datetime" | "elapsed";

/** The format code of a built-in number format id, when it is a date/time one. */
export function builtinDateFormat(id: number): string | undefined {
  return BUILTIN_DATE_FORMATS[id];
}

/**
 * What a number format shows: a date, a time of day, both, an elapsed duration
 * (`[h]:mm`), or null for a plain number. Only the first (positive) section counts;
 * quoted text, escapes, fill/pad characters and `[Red]`/`[$-409]` brackets are
 * ignored so `"$"#,##0.00` and `[Red]0.00` stay numbers.
 */
export function dateKindOfFormat(code: string | undefined): DateKind | null {
  if (!code) return null;
  const first = code.split(/(?<!\\);/)[0] ?? "";
  if (/^\s*general\s*$/i.test(first)) return null;
  const elapsed = /\[(h+|m+|s+)\]/i.test(first);
  const bare = first
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/[_*]./g, "")
    .replace(/\[[^\]]*\]/g, "");
  if (elapsed) return "elapsed";
  const hasDate = /[dy]/i.test(bare) || (/m/i.test(bare) && !/[hs]/i.test(bare));
  const hasTime = /[hs]/i.test(bare);
  if (hasDate && hasTime) return "datetime";
  if (hasDate) return "date";
  if (hasTime) return "time";
  return null;
}

const pad = (n: number, w = 2): string => String(n).padStart(w, "0");

/** Serial -> calendar date (UTC) and seconds into the day; null when out of range. */
function split(serial: number, date1904: boolean): { y: number; m: number; d: number; secs: number } | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return null; // 9999-12-31
  let days = Math.floor(serial);
  let secs = Math.round((serial - days) * 86_400);
  if (secs >= 86_400) { days += 1; secs -= 86_400; }
  if (!date1904) {
    if (days === 60) return { y: 1900, m: 2, d: 29, secs };
    if (days === 0) return { y: 1900, m: 1, d: 0, secs }; // Excel's "1900-01-00": time-only values
    // Day 1 = 1900-01-01; past the phantom 29 Feb, subtract it back out.
    const offset = days < 60 ? days : days - 1;
    const t = Date.UTC(1899, 11, 31) + offset * 86_400_000;
    const dt = new Date(t);
    return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), secs };
  }
  const dt = new Date(Date.UTC(1904, 0, 1) + days * 86_400_000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), secs };
}

/** Format a serial as ISO for the given kind; null when it cannot be a date. */
export function excelSerialToIso(serial: number, kind: DateKind, date1904 = false): string | null {
  if (kind === "elapsed") {
    if (!Number.isFinite(serial) || serial < 0) return null;
    const total = Math.round(serial * 86_400);
    return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
  }
  const p = split(serial, date1904);
  if (!p) return null;
  const time = `${pad(Math.floor(p.secs / 3600))}:${pad(Math.floor((p.secs % 3600) / 60))}:${pad(p.secs % 60)}`;
  if (kind === "time") return time;
  if (p.d === 0) return kind === "datetime" ? time : null;
  const date = `${pad(p.y, 4)}-${pad(p.m)}-${pad(p.d)}`;
  return kind === "date" ? date : `${date}T${time}`;
}

/** A cell's display string: ISO for date/time formats, else the number as written. */
export function formatExcelNumber(raw: string, formatCode: string | undefined, date1904: boolean): string {
  const kind = dateKindOfFormat(formatCode);
  if (!kind) return raw;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) return raw;
  return excelSerialToIso(n, kind, date1904) ?? raw;
}
