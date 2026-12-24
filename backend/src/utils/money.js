/**
 * Exact money arithmetic. Amounts are rounded half-up to 2 decimals using
 * Prisma's decimal type, because plain JS numbers get cases like 1.005 wrong.
 * The register rounds the same way (frontend/src/lib/money.ts), so the total
 * on screen is always the total recorded.
 */
const { Prisma } = require(".prisma/client");

const { Decimal } = Prisma;

/** @param {number|Decimal} value @returns {number} */
const roundMoney = (value) =>
  new Decimal(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

/** Exact price x quantity, rounded to money. */
const lineTotal = (price, quantity) => roundMoney(new Decimal(price).mul(quantity));

/** Per-base-unit price of something sold by the pack, to the 6 decimals stored. */
const packUnitPrice = (packPrice, packQuantity, baseQuantity) =>
  new Decimal(packPrice).mul(packQuantity).div(baseQuantity).toDecimalPlaces(6).toNumber();

/** How much less than cost a sale line was charged; 0 when it wasn't, or the cost is unknown. */
const costLoss = ({ costPrice, quantitySold, subtotal }) =>
  costPrice == null ? 0 : Math.max(0, roundMoney(new Decimal(costPrice).mul(quantitySold).sub(subtotal)));

/**
 * What returning part of a sale line is worth: its share of the line, never
 * more than is left to refund. The return that finishes the line refunds
 * exactly the remainder, so returning it in stages still adds up to the full
 * line (333.33 + 333.33 + 333.34, not 999.99).
 */
const returnValue = ({ subtotal, quantitySold, alreadyReturned, alreadyRefunded, quantityReturned }) => {
  const left = Math.max(0, roundMoney(subtotal - alreadyRefunded));
  if (alreadyReturned + quantityReturned >= quantitySold - 0.0001) return left;
  return Math.min(left, roundMoney(new Decimal(subtotal).mul(quantityReturned).div(quantitySold)));
};

const REPORT_MONEY_FIELDS = new Set([
  "totalAmount", "cashTotal", "transferTotal", "cashAmount", "transferAmount",
  "totalRevenue", "totalCost", "totalProfit", "avgDailySales", "avgUnitPrice",
]);

/** Rounds every money total in a report in place, clearing float residue from summing. */
const roundReportMoney = (node) => {
  if (Array.isArray(node)) {
    node.forEach(roundReportMoney);
  } else if (node && typeof node === "object" && !(node instanceof Date)) {
    for (const [key, value] of Object.entries(node)) {
      if (typeof value !== "number") roundReportMoney(value);
      else if (REPORT_MONEY_FIELDS.has(key) && roundMoney(value) !== value) node[key] = roundMoney(value);
    }
  }
  return node;
};

module.exports = { roundMoney, lineTotal, packUnitPrice, costLoss, returnValue, roundReportMoney };
