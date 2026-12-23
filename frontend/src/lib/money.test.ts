import { expect, test } from "vitest"
import { cartTotal, lineTotal, returnValue, roundMoney } from "./money"

test("rounds half a kobo up, where plain float maths gets it wrong", () => {
  expect(roundMoney(1.005)).toBe(1.01)
  expect(roundMoney(0.1 + 0.2)).toBe(0.3)
  expect(roundMoney(-1.005)).toBe(-1.01)
  expect(roundMoney(1e-9)).toBe(0)
  expect(lineTotal(1.005, 3)).toBe(3.02)
  expect(lineTotal((1000 / 12) * 12, 20)).toBe(20000)
})

test("a ticket totals its rounded lines", () => {
  expect(cartTotal([{ unitPrice: 1000, quantity: 1 }, { unitPrice: 0.125, quantity: 1 }, { unitPrice: 0.125, quantity: 1 }])).toBe(1000.26)
})

test("returns in stages add up to the whole line", () => {
  let alreadyRefunded = 0
  const parts = [0, 1, 2].map((alreadyReturned) => {
    const value = returnValue({ subtotal: 1000, quantitySold: 3, alreadyReturned, alreadyRefunded, quantityReturned: 1 })
    alreadyRefunded += value
    return value
  })
  expect(parts).toEqual([333.33, 333.33, 333.34])
})
