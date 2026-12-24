/**
 * Shared credit-balance calculation used by both `transaction.service.js`
 * and `customer.service.js` so that CREDIT sales, payment recording, and
 * customer credit summaries always agree — especially when a CREDIT sale
 * has been partially or fully reduced by a `CREDIT_BALANCE` return.
 *
 * `CREDIT_BALANCE` returns are deliberately kept separate from `payments`
 * (which only record money the customer actually paid in) so `amountPaid`
 * and `balanceDue` remain distinct and accurate.
 */

const { roundMoney } = require("./money");

/**
 * Computes `amountPaid`, `creditReductionFromReturns`, `cashRefunded`,
 * `netPaid`, and `balanceDue` (each rounded to 2 decimal places to avoid
 * floating-point cent drift).
 *
 * Callers MUST load `payments` and `returns` (including `cashRefundAmount`)
 * on `transaction` before calling.
 *
 * @param {{ totalAmount: number, payments?: Array<{ amount: number }>, returns?: Array<{ refundMethod: string, refundAmount: number, cashRefundAmount?: number }> }} transaction
 * @returns {{ amountPaid: number, creditReductionFromReturns: number, cashRefunded: number, netPaid: number, balanceDue: number }}
 */
const computeCreditStats = (transaction) => {
  const amountPaid = roundMoney(
    (transaction.payments || []).reduce((sum, p) => sum + p.amount, 0)
  );
  const creditReductionFromReturns = roundMoney(
    (transaction.returns || [])
      .filter((r) => r.refundMethod === "CREDIT_BALANCE")
      .reduce((sum, r) => sum + (r.refundAmount - (r.cashRefundAmount ?? 0)), 0)
  );
  const cashRefunded = roundMoney(
    (transaction.returns || []).reduce(
      (sum, r) =>
        sum + (r.refundMethod === "CASH" ? r.refundAmount : (r.cashRefundAmount ?? 0)),
      0
    )
  );
  const netPaid = roundMoney(Math.max(0, amountPaid - cashRefunded));
  const balanceDue = roundMoney(
    transaction.totalAmount - amountPaid - creditReductionFromReturns
  );

  return {
    amountPaid,
    creditReductionFromReturns,
    cashRefunded,
    netPaid,
    balanceDue,
  };
};

/**
 * Attaches computed `amountPaid` and `balanceDue` to a transaction object.
 *
 * @template T
 * @param {T} transaction
 * @returns {T & { amountPaid: number, balanceDue: number }}
 */
const withCreditStats = (transaction) => {
  const { amountPaid, balanceDue } = computeCreditStats(transaction);
  return { ...transaction, amountPaid, balanceDue };
};

module.exports = { computeCreditStats, withCreditStats };
