// Calendar-date helpers that resolve "today" in a business's own IANA time zone
// (never the browser's, and never via toISOString, which is always UTC).

function zonedParts(timeZone: string | undefined, now: Date) {
  const build = (tz: string | undefined) =>
    new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now)
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = build(timeZone || "UTC")
  } catch {
    // Unknown zone string - fall back to UTC rather than crashing the page.
    parts = build("UTC")
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ""
  return { year: get("year"), month: get("month"), day: get("day") }
}

/** Today's date as YYYY-MM-DD in the given time zone. */
export function todayIso(timeZone?: string, now: Date = new Date()) {
  const { year, month, day } = zonedParts(timeZone, now)
  return `${year}-${month}-${day}`
}

/** The first day of the current month as YYYY-MM-DD in the given time zone. */
export function firstOfMonthIso(timeZone?: string, now: Date = new Date()) {
  const { year, month } = zonedParts(timeZone, now)
  return `${year}-${month}-01`
}

/** The current month as YYYY-MM in the given time zone. */
export function currentMonthIso(timeZone?: string, now: Date = new Date()) {
  const { year, month } = zonedParts(timeZone, now)
  return `${year}-${month}`
}

/** The browser's IANA time zone, or "UTC" if it can't be determined. */
export function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

/** Sorted IANA zone names for a picker; always includes `current` and "UTC". */
export function timeZoneOptions(current?: string) {
  let zones: string[] = []
  try {
    zones = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? []
  } catch {
    zones = []
  }
  const all = new Set(zones)
  all.add("UTC")
  if (current) all.add(current)
  return [...all].sort((a, b) => a.localeCompare(b))
}
