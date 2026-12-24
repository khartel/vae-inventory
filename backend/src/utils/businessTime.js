const { TZDate } = require("@date-fns/tz");
const {
  startOfDay,
  endOfDay,
  startOfWeek,
  endOfWeek,
  startOfMonth,
  endOfMonth,
  eachDayOfInterval,
  format,
} = require("date-fns");
const prisma = require("./prisma");
const { getIsoForCountry } = require("./currencies");

/**
 * Checks whether `value` is a valid IANA timezone identifier (e.g.
 * "Africa/Lagos", "America/New_York", "UTC"). Rejects empty values and raw
 * numeric offsets such as "+01:00" or "-05:00".
 *
 * @param {unknown} value
 * @returns {boolean}
 */
const isValidTimezone = (value) => {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || /^[+-]/.test(trimmed)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return !Number.isNaN(new TZDate(0, trimmed).getTime());
  } catch {
    return false;
  }
};

/**
 * Resolves a business's effective IANA timezone at read time:
 *  1. Valid explicit `timezone` stored on the business.
 *  2. Country's timezone when `Intl.Locale("und-<ISO>")` reports a single zone
 *     (supporting both `getTimeZones()` and the older `.timeZones` accessor).
 *  3. `"UTC"` fallback (e.g. multi-zone countries without an explicit choice).
 *
 * @param {{ timezone?: string | null, country?: string | null }} [business]
 * @returns {string}
 */
const resolveBusinessTimezone = ({ timezone, country } = {}) => {
  if (isValidTimezone(timezone)) {
    return timezone.trim();
  }

  const iso = getIsoForCountry(country);
  if (iso) {
    try {
      const locale = new Intl.Locale(`und-${iso}`);
      const zones =
        typeof locale.getTimeZones === "function"
          ? locale.getTimeZones()
          : locale.timeZones;
      if (Array.isArray(zones) && zones.length === 1 && isValidTimezone(zones[0])) {
        return zones[0];
      }
    } catch {
      // Fall back to UTC below.
    }
  }

  return "UTC";
};

/**
 * Returns a shallow copy of `business` with `timezone` resolved to a non-null
 * valid IANA string.
 *
 * @template {object} T
 * @param {T} business
 * @returns {T & { timezone: string }}
 */
const withResolvedTimezone = (business) => ({
  ...business,
  timezone: resolveBusinessTimezone(business),
});

/**
 * Loads a business's `{ timezone, country }` and resolves its effective IANA
 * timezone.
 *
 * @param {string} businessId
 * @returns {Promise<string>}
 */
const getBusinessTimezone = async (businessId) => {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { timezone: true, country: true },
  });
  return resolveBusinessTimezone(business || {});
};

/**
 * Converts a `TZDate` (or `Date`) to a plain native `Date` preserving the
 * exact epoch millisecond instant — required before passing values to Prisma.
 *
 * @param {Date} date
 * @returns {Date}
 */
const toPlainDate = (date) => new Date(date.getTime());

/**
 * Interprets a date input in `timeZone`:
 * - Omitted / empty: current time (`Date.now()`) in `timeZone`.
 * - `"YYYY-MM-DD"`: that calendar date at local midnight in `timeZone`.
 * - `Date` / ISO timestamp / epoch ms: that instant viewed in `timeZone`.
 *
 * @param {string | number | Date | null | undefined} value
 * @param {string} timeZone
 * @returns {TZDate}
 */
const toZonedDate = (value, timeZone) => {
  if (value == null || value === "") {
    return new TZDate(Date.now(), timeZone);
  }
  if (value instanceof Date) {
    return new TZDate(value.getTime(), timeZone);
  }
  if (typeof value === "number") {
    return new TZDate(value, timeZone);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) {
      return new TZDate(
        Number(match[1]),
        Number(match[2]) - 1,
        Number(match[3]),
        timeZone
      );
    }
    return new TZDate(new Date(trimmed).getTime(), timeZone);
  }
  return new TZDate(new Date(value).getTime(), timeZone);
};

const startOfBusinessDay = (value, timeZone) =>
  toPlainDate(startOfDay(toZonedDate(value, timeZone)));

const endOfBusinessDay = (value, timeZone) =>
  toPlainDate(endOfDay(toZonedDate(value, timeZone)));

const formatInBusinessZone = (value, pattern, timeZone) =>
  format(toZonedDate(value, timeZone), pattern);

const getBusinessDayBounds = (value, timeZone) => {
  const zoned = toZonedDate(value, timeZone);
  const start = startOfDay(zoned);
  const end = endOfDay(zoned);
  return {
    gte: toPlainDate(start),
    lte: toPlainDate(end),
    date: format(start, "yyyy-MM-dd"),
  };
};

const getBusinessDateRange = (startDate, endDate, timeZone) => {
  const start = startOfDay(toZonedDate(startDate, timeZone));
  const end = endOfDay(toZonedDate(endDate, timeZone));
  return {
    gte: toPlainDate(start),
    lte: toPlainDate(end),
    startDate: format(start, "yyyy-MM-dd"),
    endDate: format(end, "yyyy-MM-dd"),
  };
};

const getBusinessWeekBounds = (value, timeZone) => {
  const zoned = toZonedDate(value, timeZone);
  const start = startOfWeek(zoned, { weekStartsOn: 1 });
  const end = endOfWeek(zoned, { weekStartsOn: 1 });
  const days = eachDayOfInterval({ start, end }).map((day) => ({
    date: format(day, "yyyy-MM-dd"),
    dayName: format(day, "EEEE"),
    gte: toPlainDate(startOfDay(day)),
    lte: toPlainDate(endOfDay(day)),
  }));

  return {
    gte: toPlainDate(start),
    lte: toPlainDate(end),
    weekStart: format(start, "yyyy-MM-dd"),
    weekEnd: format(end, "yyyy-MM-dd"),
    days,
  };
};

const getBusinessMonthBounds = (year, month, timeZone, now = new Date(Date.now())) => {
  const nowZoned = toZonedDate(now, timeZone);
  const resolvedYear =
    year != null && year !== "" ? Number(year) : nowZoned.getFullYear();
  const resolvedMonth =
    month != null && month !== "" ? Number(month) : nowZoned.getMonth() + 1;

  const target = new TZDate(resolvedYear, resolvedMonth - 1, 1, timeZone);
  const start = startOfMonth(target);
  const end = endOfMonth(target);
  const days = eachDayOfInterval({ start, end }).map((day) => ({
    date: format(day, "yyyy-MM-dd"),
    dayName: format(day, "EEE"),
    gte: toPlainDate(startOfDay(day)),
    lte: toPlainDate(endOfDay(day)),
  }));

  return {
    gte: toPlainDate(start),
    lte: toPlainDate(end),
    month: format(start, "MMMM yyyy"),
    monthStart: format(start, "yyyy-MM-dd"),
    monthEnd: format(end, "yyyy-MM-dd"),
    days,
  };
};

const getBusinessSummaryBounds = (now, timeZone) => {
  const zoned = toZonedDate(now, timeZone);
  return {
    todayStart: toPlainDate(startOfDay(zoned)),
    todayEnd: toPlainDate(endOfDay(zoned)),
    weekStart: toPlainDate(startOfWeek(zoned, { weekStartsOn: 1 })),
    monthStart: toPlainDate(startOfMonth(zoned)),
  };
};

module.exports = {
  isValidTimezone,
  resolveBusinessTimezone,
  withResolvedTimezone,
  getBusinessTimezone,
  toPlainDate,
  toZonedDate,
  startOfBusinessDay,
  endOfBusinessDay,
  formatInBusinessZone,
  getBusinessDayBounds,
  getBusinessDateRange,
  getBusinessWeekBounds,
  getBusinessMonthBounds,
  getBusinessSummaryBounds,
};
