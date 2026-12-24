// Money arithmetic for screens that work out amounts before the server does.
// Must round exactly like backend/src/utils/money.js, so the total shown is
// always the total recorded.

/**
 * Rounds half-up to 2 decimals. Going through 15 significant digits first
 * removes float residue: 1.005 x 100 is really 100.49999999999999.
 */
export function roundMoney(value: number): number {
  const hundredths = Math.round(Number((Math.abs(value) * 100).toPrecision(15)))
  return hundredths === 0 ? 0 : (Math.sign(value) * hundredths) / 100
}

/** Price x quantity, rounded to money. */
export const lineTotal = (price: number, quantity: number) => roundMoney(price * quantity)

/** Total for a register ticket: the sum of its rounded lines. */
export const cartTotal = (cart: Array<{ quantity: number; unitPrice: number }>) =>
  roundMoney(cart.reduce((sum, line) => sum + lineTotal(line.unitPrice, line.quantity), 0))

/**
 * What returning part of a sale line is worth. The return that finishes the
 * line refunds whatever is left, so stages add up to the full line.
 */
export function returnValue({ subtotal, quantitySold, alreadyReturned, alreadyRefunded, quantityReturned }: {
  subtotal: number
  quantitySold: number
  alreadyReturned: number
  alreadyRefunded: number
  quantityReturned: number
}): number {
  const left = Math.max(0, roundMoney(subtotal - alreadyRefunded))
  if (alreadyReturned + quantityReturned >= quantitySold - 0.0001) return left
  return Math.min(left, roundMoney((subtotal * quantityReturned) / quantitySold))
}
