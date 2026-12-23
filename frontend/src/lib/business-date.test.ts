import { describe, expect, test } from "vitest"
import { currentMonthIso, firstOfMonthIso, todayIso } from "./business-date"

describe("business-date helpers", () => {
  test("resolves todayIso across UTC+1 (Africa/Lagos) and US zones at 23:30Z", () => {
    const lateUtc = new Date("2026-07-15T23:30:00.000Z")

    expect(todayIso("Africa/Lagos", lateUtc)).toBe("2026-07-16")
    expect(todayIso("America/New_York", lateUtc)).toBe("2026-07-15")
    expect(todayIso("America/Los_Angeles", lateUtc)).toBe("2026-07-15")
  })

  test("resolves firstOfMonthIso and currentMonthIso across month boundaries in Africa/Lagos and a US zone", () => {
    const monthRolloverLagos = new Date("2026-07-31T23:30:00.000Z")
    expect(todayIso("Africa/Lagos", monthRolloverLagos)).toBe("2026-08-01")
    expect(firstOfMonthIso("Africa/Lagos", monthRolloverLagos)).toBe("2026-08-01")
    expect(currentMonthIso("Africa/Lagos", monthRolloverLagos)).toBe("2026-08")

    expect(todayIso("America/New_York", monthRolloverLagos)).toBe("2026-07-31")
    expect(firstOfMonthIso("America/New_York", monthRolloverLagos)).toBe("2026-07-01")
    expect(currentMonthIso("America/New_York", monthRolloverLagos)).toBe("2026-07")

    const earlyFirstUtc = new Date("2026-08-01T01:30:00.000Z")
    expect(firstOfMonthIso("Africa/Lagos", earlyFirstUtc)).toBe("2026-08-01")
    expect(currentMonthIso("Africa/Lagos", earlyFirstUtc)).toBe("2026-08")
    expect(firstOfMonthIso("America/New_York", earlyFirstUtc)).toBe("2026-07-01")
    expect(currentMonthIso("America/New_York", earlyFirstUtc)).toBe("2026-07")
  })

  test("falls back to UTC if given an invalid time zone", () => {
    const now = new Date("2026-07-15T23:30:00.000Z")
    expect(todayIso("Not/A_Zone", now)).toBe("2026-07-15")
  })
})
