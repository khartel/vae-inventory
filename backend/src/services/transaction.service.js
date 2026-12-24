const { createHash } = require("node:crypto");
const prisma = require("../utils/prisma");
const AppError = require("../utils/AppError");
const { recordAudit } = require("../utils/auditLog");
const { roundMoney, lineTotal, packUnitPrice, costLoss, returnValue, roundReportMoney } = require("../utils/money");
const { computeCreditStats, withCreditStats } = require("../utils/creditBalance");
const {
  withTransactionCostVisibility,
  stripTransactionInternalFields,
} = require("../utils/transactionResponse");
const {
  getBusinessTimezone,
  startOfBusinessDay,
  endOfBusinessDay,
  getBusinessSummaryBounds,
} = require("../utils/businessTime");

const IDEMPOTENT_SALE_CONFLICT_MESSAGE =
  "This sale was already recorded with different details. Check recent sales before trying again.";

/**
 * Stops a sale that charges less than cost. Managers may go ahead once they
 * confirm the loss. Staff can't, unless they charge at least the set price: a
 * manager chose that price, e.g. for a clearance. The staff error never says
 * that cost is the reason, since they aren't allowed to see it.
 */
const checkBelowCost = (items, { canSellBelowCost = false, confirmBelowCost = false }) => {
  const atLoss = items
    .map((item) => ({ ...item, loss: costLoss(item) }))
    .filter((item) => item.loss > 0);

  if (canSellBelowCost) {
    if (!atLoss.length || confirmBelowCost) return;
    throw new AppError(
      "This sale is below cost price. Confirm to sell anyway.",
      422,
      atLoss.map(({ productName, loss }) => ({ path: "belowCost", message: productName, loss }))
    );
  }

  // Compared at 4 decimals, which is how the register sends unit prices.
  const refused = atLoss.filter(
    (item) => !(item.catalogPrice > 0) || Number(item.unitPrice.toFixed(4)) < Number(item.catalogPrice.toFixed(4))
  );
  if (refused.length) {
    throw new AppError(
      "This price is too low. Ask a manager.",
      422,
      refused.map(({ productName }) => ({ path: "priceTooLow", message: productName }))
    );
  }
};

const hashSaleRequest = ({
  performedById,
  paymentMethod,
  customerId,
  customerName,
  notes,
  amountTendered,
  items,
}) => {
  const canonical = {
    performedById,
    paymentMethod,
    customerId: customerId ?? null,
    customerName: customerName?.trim() || null,
    notes: notes?.trim() || null,
    amountTendered: amountTendered != null ? Number(amountTendered) : null,
    items: (items || [])
      .map((item) => ({
        productId: item.productId,
        quantitySold: Number(item.quantitySold),
        unitPrice: Number(item.unitPrice),
        discountPercent: item.discountPercent != null ? Number(item.discountPercent) : null,
        unitLabel: item.unitLabel?.trim() || null,
        unitQuantity: item.unitQuantity != null ? Number(item.unitQuantity) : null,
        // Only when sent, so sales recorded before it existed still match.
        ...(item.packPrice != null && { packPrice: Number(item.packPrice) }),
      }))
      .sort(
        (a, b) =>
          a.productId.localeCompare(b.productId) ||
          a.quantitySold - b.quantitySold ||
          a.unitPrice - b.unitPrice ||
          (a.discountPercent ?? -1) - (b.discountPercent ?? -1) ||
          (a.unitLabel ?? "").localeCompare(b.unitLabel ?? "") ||
          (a.unitQuantity ?? -1) - (b.unitQuantity ?? -1) ||
          (a.packPrice ?? -1) - (b.packPrice ?? -1)
      ),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
};

const shapeTransaction = (transaction, options) =>
  withTransactionCostVisibility(withCreditStats(transaction), options);

const resolveSaleReplay = (existing, requestHash, options = {}) => {
  if (existing.requestHash !== requestHash) {
    throw new AppError(IDEMPOTENT_SALE_CONFLICT_MESSAGE, 409);
  }
  options.onReplay?.();
  return shapeTransaction(existing, options);
};

// Shared include shape so every read path (create/list/get-one) returns the
// same structure, including the credit-payment history needed to compute
// amountPaid/balanceDue.
const TRANSACTION_INCLUDE = {
  items: {
    include: {
      product: {
        select: { id: true, name: true, unit: true },
      },
    },
  },
  performedBy: {
    select: { id: true, fullName: true, username: true, role: true },
  },
  warehouse: {
    select: { id: true, name: true, isPrimary: true },
  },
  payments: {
    include: {
      recordedBy: { select: { id: true, fullName: true, username: true } },
    },
    orderBy: { createdAt: "asc" },
  },
  returns: {
    include: {
      items: true,
      processedBy: { select: { id: true, fullName: true, username: true } },
    },
    orderBy: { createdAt: "asc" },
  },
};

// Every ledger mutation takes this lock before reading payments or returns.
// Scoping the lock itself avoids touching another business's sale.
const lockTransaction = async (tx, transactionId, businessId) => {
  const rows = await tx.$queryRaw`
    SELECT id FROM "Transaction"
    WHERE id = ${transactionId} AND "businessId" = ${businessId}
    FOR UPDATE
  `;
  if (!rows.length) throw new AppError("Transaction not found", 404);
};

/**
 * Create a new sale transaction. Sales are always fulfilled from the
 * business's single primary warehouse — the register doesn't let staff
 * pick a warehouse per sale. For each line item this validates the product
 * exists, stock is sufficient, and quantity/price are positive, computing
 * a subtotal and the overall total before touching the database.
 *
 * The actual write happens inside a `$transaction` that: (1) resolves who
 * the sale is attributed to — differently depending on payment method (see
 * `customerId`/`customerName` below); (2) creates the Transaction with its
 * nested TransactionItems; (3) decrements WarehouseStock for every item
 * sold. Wrapping all of this atomically guarantees a sale is never recorded
 * without its stock being deducted (or vice versa) even if something fails
 * partway through.
 *
 * Customer resolution differs by payment method:
 * - CREDIT: `customerId` must reference a real, non-deleted customer of this
 *   business (enforced here, not just by the validator, since the validator
 *   can't check the database) — credit can only ever be extended to someone
 *   already known, never an arbitrary typed name. The stored `customerName`
 *   snapshot is always derived from that customer's actual name, ignoring
 *   any client-supplied `customerName`, so a receipt can never diverge from
 *   who it's actually billed to.
 * - CASH/TRANSFER: `customerName` is free text. If it case-insensitively
 *   matches an existing customer, the sale links to them (so their
 *   purchase history/stats include it) — but no match no longer creates a
 *   new customer record (changed 2026-08-07; it used to auto-create). A
 *   blank name defaults to "Casual Customer" and is never linked.
 *
 * @param {object} params
 * @param {string} params.businessId
 * @param {string} params.performedById - Staff member making the sale.
 * @param {"CASH"|"TRANSFER"|"CREDIT"} params.paymentMethod
 * @param {string} [params.customerId] - Required for CREDIT; must be an existing customer of this business.
 * @param {string} [params.customerName] - Free-text name, CASH/TRANSFER only; blank defaults to "Casual Customer".
 * @param {Array<{productId: string, quantitySold: number, unitPrice: number, discountPercent?: number, unitLabel?: string, unitQuantity?: number, packPrice?: number}>} params.items
 *   `unitLabel`/`unitQuantity` are display-only passthroughs (e.g. "2
 *   dozen") - `quantitySold`/`unitPrice` must already be in base-unit terms.
 *   `packPrice` is the price of one pack; when given, the line total is
 *   `packPrice` x `unitQuantity`, exactly what the customer was charged.
 * @param {string} [params.notes]
 * @param {number} [params.amountTendered] - What the customer physically
 *   handed over; only meaningful (and only stored) for CASH sales. Ignored
 *   for TRANSFER/CREDIT. When given, `changeGiven` is derived from it.
 * @param {boolean} [params.confirmBelowCost] - A manager has accepted selling below cost.
 * @param {{includeCostPrice?: boolean, canSellBelowCost?: boolean}} [options] - Manager-only
 *   options; by default costs are hidden and sales below cost are refused.
 * @returns {Promise<object>} The created transaction with computed
 *   `amountPaid`/`balanceDue` (see `withCreditStats`).
 * @throws {AppError} If there's no primary warehouse, a product isn't
 *   found, stock is insufficient, quantity/price aren't positive, a price is
 *   below cost (422, see `checkBelowCost`), or (CASH
 *   only) amountTendered is less than the total.
 */
const createTransaction = async ({
  businessId,
  performedById,
  clientRequestId,
  paymentMethod,
  customerId,
  customerName,
  items,
  notes,
  amountTendered,
  confirmBelowCost,
}, options = {}) => {
  const normalizedRequestId = clientRequestId ?? null;
  const requestHash = normalizedRequestId
    ? hashSaleRequest({
        performedById,
        paymentMethod,
        customerId,
        customerName,
        notes,
        amountTendered,
        items,
      })
    : null;

  if (normalizedRequestId) {
    const existing = await prisma.transaction.findFirst({
      where: { businessId, clientRequestId: normalizedRequestId },
      include: TRANSACTION_INCLUDE,
    });
    if (existing) {
      return resolveSaleReplay(existing, requestHash, options);
    }
  }

  try {
    // Get the primary warehouse for this business
    const primaryWarehouse = await prisma.warehouse.findFirst({
      where: {
        businessId,
        isPrimary: true,
        deletedAt: null,
      },
    });

    if (!primaryWarehouse) {
      throw new AppError(
        "No primary warehouse found. Please set a primary warehouse before making sales."
      );
    }

    // Validate all items (existence, quantity/price sanity) up front.
    const itemsWithDetails = await Promise.all(
      items.map(async (item) => {
        const product = await prisma.product.findFirst({
          where: {
            id: item.productId,
            businessId,
            deletedAt: null,
          },
        });

        if (!product) {
          throw new AppError(`Product not found: ${item.productId}`, 404);
        }

        if (item.quantitySold <= 0) {
          throw new AppError(`Quantity for "${product.name}" must be greater than 0`);
        }

        if (item.unitPrice <= 0) {
          throw new AppError(`Price for "${product.name}" must be greater than 0`);
        }

        const soldByPack = item.packPrice != null;
        const unitPrice = soldByPack
          ? packUnitPrice(item.packPrice, item.unitQuantity, item.quantitySold)
          : item.unitPrice;
        if (Math.abs(unitPrice - item.unitPrice) > 0.0001) {
          throw new AppError(`Pack price for "${product.name}" doesn't match its unit price`);
        }

        return {
          productId: item.productId,
          productName: product.name,
          productUnit: product.unit,
          quantitySold: item.quantitySold,
          unitPrice,
          // Snapshotted so a later edit to the product's cost price never
          // rewrites this sale's historical profit - same reasoning as
          // productName/productUnit above. Null if the product has no cost
          // price recorded (see report.service.js's computeCostProfit, which
          // treats that as "unknown," never as a free/zero-cost item).
          costPrice: product.costPrice,
          // The set price right now, always from the database rather than the
          // client, so a price changed at the till is visible to managers.
          catalogPrice: product.price,
          subtotal: soldByPack
            ? lineTotal(item.packPrice, item.unitQuantity)
            : lineTotal(item.unitPrice, item.quantitySold),
          discountPercent: item.discountPercent ?? null,
          unitLabel: item.unitLabel ?? null,
          unitQuantity: item.unitQuantity ?? null,
        };
      })
    );

    checkBelowCost(itemsWithDetails, { canSellBelowCost: options.canSellBelowCost, confirmBelowCost });

    // Aggregate requested quantity per *product*, summing quantitySold across
    // every line item for that product first - a sale can list the same product
    // twice if it was rung up in two different pack sizes (e.g. "2 dozen" and
    // "3 pcs" of the same item, via ProductUnit).
    const totalRequestedByProduct = new Map();
    for (const item of itemsWithDetails) {
      totalRequestedByProduct.set(
        item.productId,
        (totalRequestedByProduct.get(item.productId) ?? 0) + item.quantitySold
      );
    }

    const totalAmount = roundMoney(
      itemsWithDetails.reduce((sum, item) => sum + item.subtotal, 0)
    );

    // Only CASH sales tender physical money that could warrant giving change;
    // silently ignore it for TRANSFER/CREDIT rather than rejecting it, same as
    // how customerName is silently optional outside CREDIT.
    let changeGiven = null;
    const storedAmountTendered =
      paymentMethod === "CASH" && amountTendered != null ? roundMoney(amountTendered) : null;
    if (storedAmountTendered != null) {
      if (storedAmountTendered < totalAmount) {
        throw new AppError(
          `Amount received (${storedAmountTendered}) is less than the total (${totalAmount})`
        );
      }
      changeGiven = roundMoney(storedAmountTendered - totalAmount);
    }

    const trimmedCustomerName = customerName?.trim();

    const transaction = await prisma.$transaction(async (tx) => {
      // Atomically check sufficiency and decrement stock inside the transaction
      // (sorted by productId to avoid lock-order deadlocks) so concurrent
      // checkouts across registers can never drive stock negative.
      for (const [productId, totalRequested] of [...totalRequestedByProduct.entries()].sort(([a], [b]) =>
        a.localeCompare(b)
      )) {
        const deducted = await tx.warehouseStock.updateMany({
          where: {
            warehouseId: primaryWarehouse.id,
            productId,
            quantity: { gte: totalRequested },
          },
          data: {
            quantity: { decrement: totalRequested },
          },
        });

        if (deducted.count === 0) {
          const stock = await tx.warehouseStock.findUnique({
            where: {
              warehouseId_productId: { warehouseId: primaryWarehouse.id, productId },
            },
          });
          const { productName, productUnit } = itemsWithDetails.find((i) => i.productId === productId);
          throw new AppError(
            `Insufficient stock for "${productName}". ` +
            `Available: ${stock ? stock.quantity : 0} ${productUnit}, ` +
            `Requested: ${totalRequested} ${productUnit}`
          );
        }
      }

      // Resolve who the sale is attributed to. CREDIT requires an existing,
      // real customer (never typed free-text, never auto-created) - see the
      // JSDoc above. CASH/TRANSFER link to an existing customer on an exact
      // (case-insensitive) name match, but no longer auto-create one on a miss.
      let resolvedCustomerId = null;
      let resolvedCustomerName = trimmedCustomerName || "Casual Customer";

      if (paymentMethod === "CREDIT") {
        const customer = await tx.customer.findFirst({
          where: { id: customerId, businessId, deletedAt: null },
        });
        if (!customer) {
          throw new AppError("Customer not found", 404);
        }
        resolvedCustomerId = customer.id;
        resolvedCustomerName = customer.name;
      } else if (trimmedCustomerName) {
        const existingCustomer = await tx.customer.findFirst({
          where: { businessId, deletedAt: null, name: { equals: trimmedCustomerName, mode: "insensitive" } },
        });
        resolvedCustomerId = existingCustomer?.id ?? null;
      }

      return tx.transaction.create({
        data: {
          businessId,
          warehouseId: primaryWarehouse.id,
          performedById,
          customerId: resolvedCustomerId,
          paymentMethod,
          totalAmount,
          customerName: resolvedCustomerName,
          notes,
          amountTendered: storedAmountTendered,
          changeGiven,
          ...(normalizedRequestId && {
            clientRequestId: normalizedRequestId,
            requestHash,
          }),
          items: {
            create: itemsWithDetails.map((item) => ({
              productId: item.productId,
              quantitySold: item.quantitySold,
              unitPrice: item.unitPrice,
              costPrice: item.costPrice,
              catalogPrice: item.catalogPrice,
              subtotal: item.subtotal,
              discountPercent: item.discountPercent,
              unitLabel: item.unitLabel,
              unitQuantity: item.unitQuantity,
            })),
          },
        },
        include: TRANSACTION_INCLUDE,
      });
    });

    return shapeTransaction(transaction, options);
  } catch (error) {
    if (normalizedRequestId) {
      const existing = await prisma.transaction.findFirst({
        where: { businessId, clientRequestId: normalizedRequestId },
        include: TRANSACTION_INCLUDE,
      });
      if (existing) {
        return resolveSaleReplay(existing, requestHash, options);
      }
    }
    throw error;
  }
};

/**
 * List transactions for a business, paginated, with optional filters by
 * employee, payment method, credit-settlement status, and date range. The
 * `paid` filter is only meaningful in combination with
 * `paymentMethod=CREDIT`: `"true"` returns settled credit sales
 * (`paidAt` set), `"false"` returns outstanding ones.
 *
 * @param {object} params
 * @param {string} params.businessId
 * @param {string} [params.performedById]
 * @param {string} [params.paymentMethod]
 * @param {"true"|"false"} [params.paid]
 * @param {string|Date} [params.startDate]
 * @param {string|Date} [params.endDate] - Treated as inclusive through end of that day.
 * @param {number} [params.page=1]
 * @param {number} [params.limit=20]
 * @param {{includeCostPrice?: boolean}} [options] - Manager-only response option; costs are hidden by default.
 * @returns {Promise<{transactions: object[], pagination: object}>}
 */
const getTransactions = async ({
  businessId,
  performedById,
  paymentMethod,
  paid,
  startDate,
  endDate,
  page = 1,
  limit = 20,
}, options = {}) => {
  // Build filter
  const where = { businessId };

  // Filter by employee
  if (performedById) {
    where.performedById = performedById;
  }

  // Filter by payment method
  if (paymentMethod) {
    where.paymentMethod = paymentMethod;
  }

  // Filter by credit-settlement status (only meaningful alongside paymentMethod=CREDIT)
  if (paid === "true") {
    where.paidAt = { not: null };
  } else if (paid === "false") {
    where.paidAt = null;
  }

  // Filter by date range in the business timezone
  if (startDate || endDate) {
    const timeZone = await getBusinessTimezone(businessId);
    where.createdAt = {};

    if (startDate) {
      where.createdAt.gte = startOfBusinessDay(startDate, timeZone);
    }

    if (endDate) {
      where.createdAt.lte = endOfBusinessDay(endDate, timeZone);
    }
  }

  // Count total for pagination
  const total = await prisma.transaction.count({ where });

  // Fetch transactions
  const transactions = await prisma.transaction.findMany({
    where,
    include: TRANSACTION_INCLUDE,
    orderBy: { createdAt: "desc" },
    skip: (page - 1) * limit,
    take: limit,
  });

  return {
    transactions: transactions.map((transaction) => withTransactionCostVisibility(withCreditStats(transaction), options)),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};

/**
 * Get a single transaction with its computed credit stats.
 *
 * @param {string} transactionId
 * @param {string} businessId - Scopes the lookup to this business.
 * @param {{includeCostPrice?: boolean}} [options] - Manager-only response option; costs are hidden by default.
 * @returns {Promise<object>}
 * @throws {AppError} 404 if not found in this business.
 */
const getTransactionById = async (transactionId, businessId, options = {}) => {
  const transaction = await prisma.transaction.findFirst({
    where: {
      id: transactionId,
      businessId,
    },
    include: TRANSACTION_INCLUDE,
  });

  if (!transaction) {
    throw new AppError("Transaction not found", 404);
  }

  return withTransactionCostVisibility(withCreditStats(transaction), options);
};

/**
 * Record a payment against a CREDIT sale — either the full remaining
 * balance in one go, or a partial amount if the customer is paying it off
 * over time. Once cumulative payments cover the total, the sale is marked settled (`paidAt` set).
 * Creating the CreditPayment row and updating the transaction's `paidAt`
 * happen in one `$transaction` so a payment can never be recorded without
 * the settlement status being kept consistent with it.
 *
 * @param {string} transactionId - Must be a CREDIT-payment-method sale.
 * @param {string} businessId - Scopes the lookup to this business.
 * @param {{amount: number, recordedById: string}} payment - Amount must be
 *   > 0 and not exceed the outstanding balance.
 * @param {{includeCostPrice?: boolean}} [options] - Manager-only response option; costs are hidden by default.
 * @returns {Promise<object>} The updated transaction with refreshed credit stats.
 * @throws {AppError} 404 if not found; error if not a CREDIT sale, already
 *   fully paid, amount <= 0, or amount exceeds the outstanding balance.
 */
const recordCreditPayment = async (transactionId, businessId, { amount: rawAmount, recordedById }, options = {}) => {
  const amount = roundMoney(rawAmount);
  if (amount <= 0) {
    throw new AppError("Payment amount must be greater than 0");
  }

  const updated = await prisma.$transaction(async (tx) => {
    await lockTransaction(tx, transactionId, businessId);
    const transaction = await tx.transaction.findFirst({
      where: { id: transactionId, businessId },
      include: {
        payments: true,
        returns: { select: { refundMethod: true, refundAmount: true, cashRefundAmount: true } },
      },
    });

    if (!transaction) {
      throw new AppError("Transaction not found", 404);
    }

    if (transaction.paymentMethod !== "CREDIT") {
      throw new AppError("Only credit sales can have payments recorded against them");
    }

    const { balanceDue } = computeCreditStats(transaction);

    if (balanceDue <= 0) {
      throw new AppError("This sale has already been fully paid");
    }

    if (amount > balanceDue) {
      throw new AppError(`Payment can't exceed the outstanding balance of ${balanceDue}`);
    }

    const isNowSettled = amount === balanceDue;

    await tx.creditPayment.create({
      data: { transactionId, amount, recordedById },
    });

    return tx.transaction.update({
      where: { id: transactionId },
      data: isNowSettled ? { paidAt: new Date() } : {},
      include: TRANSACTION_INCLUDE,
    });
  });

  return withTransactionCostVisibility(withCreditStats(updated), options);
};

/**
 * Undo a previously-recorded credit payment — deletes the CreditPayment row
 * outright (this is a "that was a mistake" correction, not a customer
 * refund with its own paper trail, so there's no separate voided/reversed
 * state to track) and, if the transaction had been marked settled because
 * of that payment, clears `paidAt` back to null since the balance is now
 * outstanding again. Both happen in one `$transaction` so the payment
 * record and the settlement flag can never drift apart.
 *
 * @param {string} transactionId
 * @param {string} paymentId - Must belong to transactionId.
 * @param {string} businessId - Scopes the lookup to this business.
 * @param {string} actorId - User undoing the payment (for the audit entry).
 * @param {{includeCostPrice?: boolean}} [options] - Manager-only response option; costs are hidden by default.
 * @returns {Promise<object>} The updated transaction with refreshed credit stats.
 * @throws {AppError} 404 if the transaction or payment isn't found.
 */
const undoCreditPayment = async (transactionId, paymentId, businessId, actorId, options = {}) => {
  const actor = await prisma.user.findUnique({ where: { id: actorId } });

  const updated = await prisma.$transaction(async (tx) => {
    await lockTransaction(tx, transactionId, businessId);
    const transaction = await tx.transaction.findFirst({
      where: { id: transactionId, businessId },
      include: { payments: true, returns: true },
    });
    const payment = transaction.payments.find((entry) => entry.id === paymentId);
    if (!payment) throw new AppError("Payment not found", 404);

    const remainingPayments = transaction.payments.filter((entry) => entry.id !== paymentId);
    const { amountPaid: remainingPaid, cashRefunded, balanceDue } = computeCreditStats({
      ...transaction,
      payments: remainingPayments,
    });

    if (cashRefunded > remainingPaid) {
      throw new AppError(
        `Cannot undo this payment because ${cashRefunded} has already been refunded in cash`,
        400
      );
    }

    await tx.creditPayment.delete({ where: { id: paymentId } });

    const result = await tx.transaction.update({
      where: { id: transactionId },
      data: { paidAt: balanceDue <= 0 ? (transaction.paidAt ?? new Date()) : null },
      include: TRANSACTION_INCLUDE,
    });

    await recordAudit(tx, {
      businessId,
      actorId,
      actorName: actor?.fullName ?? null,
      action: "credit_payment.undone",
      entityType: "Transaction",
      entityId: transactionId,
      metadata: { amount: payment.amount, customerName: transaction.customerName },
    });

    return result;
  });

  return withTransactionCostVisibility(withCreditStats(updated), options);
};

/**
 * Reverse some or all of a sale's items — restocks the returned quantity to
 * the warehouse it was originally sold from, and makes the customer whole
 * one of two ways:
 * - CASH: money (or a transfer) handed back — no further bookkeeping needed.
 * - CREDIT_BALANCE: reduces what's still owed on an outstanding CREDIT sale.
 *   Deliberately *not* recorded as a CreditPayment (that table is reserved
 *   for money the customer actually paid in) — instead `withCreditStats`
 *   subtracts CREDIT_BALANCE returns from balanceDue directly, so this can
 *   never be mistaken for a real payment in the "Payments recorded" history.
 *   Only allowed while the sale still has a positive balance; if the return
 *   is worth more than what's left owed, this is rejected outright rather
 *   than silently splitting it across a partial balance-reduction plus a
 *   partial cash refund — the operator should record a cash refund instead.
 *
 * A product can be returned across more than one visit (e.g. 2 of 5 today,
 * 2 more next week) — each item's returnable quantity is capped at
 * `quantitySold` minus whatever's already been returned against it,
 * computed fresh from existing ReturnItem rows rather than a stored running
 * total, so it can never drift out of sync with the return history itself.
 *
 * @param {string} transactionId
 * @param {string} businessId - Scopes the lookup to this business.
 * @param {object} params
 * @param {Array<{transactionItemId: string, quantityReturned: number}>} params.items
 * @param {"CASH"|"CREDIT_BALANCE"} params.refundMethod
 * @param {string} [params.reason]
 * @param {string} params.processedById
 * @param {{includeCostPrice?: boolean}} [options] - Manager-only response option; costs are hidden by default.
 * @returns {Promise<object>} The updated transaction with refreshed credit stats.
 * @throws {AppError} 404 if the transaction or a referenced item isn't
 *   found; error if a quantity exceeds what's returnable, or the refund
 *   method isn't valid for this transaction's current state.
 */
const createReturn = async (transactionId, businessId, { items, refundMethod, reason, processedById }, options = {}) => {
  // Reject duplicate transactionItemId entries in the same request so each
  // line's returnable-quantity cap can't be bypassed by repeating an item.
  const uniqueIds = new Set(items.map((item) => item.transactionItemId));
  if (uniqueIds.size !== items.length) {
    throw new AppError("Each item can only appear once in a return", 400);
  }

  const actor = await prisma.user.findUnique({ where: { id: processedById } });

  const updated = await prisma.$transaction(async (tx) => {
    await lockTransaction(tx, transactionId, businessId);
    const transaction = await tx.transaction.findFirst({
      where: { id: transactionId, businessId },
      include: {
        items: true,
        payments: true,
        returns: { include: { items: true } },
      },
    });

    if (!transaction) {
      throw new AppError("Transaction not found", 404);
    }

    const returnItems = items.map(({ transactionItemId, quantityReturned }) => {
      const transactionItem = transaction.items.find((i) => i.id === transactionItemId);
      if (!transactionItem) {
        throw new AppError(`Item ${transactionItemId} does not belong to this sale`, 404);
      }

      const earlierReturns = transaction.returns
        .flatMap((r) => r.items)
        .filter((ri) => ri.transactionItemId === transactionItemId);
      const alreadyReturned = earlierReturns.reduce((sum, ri) => sum + ri.quantityReturned, 0);

      const returnable = transactionItem.quantitySold - alreadyReturned;
      if (quantityReturned > returnable + 0.0001) {
        throw new AppError(
          `Can't return ${quantityReturned} of this item — only ${returnable} left to return`
        );
      }

      // Based on the item's actual subtotal (not a re-derived catalog
      // price), so a sale-time discount is inherently respected.
      const refundAmount = returnValue({
        subtotal: transactionItem.subtotal,
        quantitySold: transactionItem.quantitySold,
        alreadyReturned,
        alreadyRefunded: earlierReturns.reduce((sum, ri) => sum + ri.refundAmount, 0),
        quantityReturned,
      });

      return { transactionItem, quantityReturned, refundAmount };
    });

    const totalRefundAmount = roundMoney(returnItems.reduce((sum, ri) => sum + ri.refundAmount, 0));
    const { balanceDue, netPaid } = computeCreditStats(transaction);
    let cashRefundAmount = 0;

    if (refundMethod === "CREDIT_BALANCE") {
      if (transaction.paymentMethod !== "CREDIT") {
        throw new AppError("Only credit sales can have their balance reduced by a return");
      }
      if (balanceDue <= 0) {
        throw new AppError("This sale is already fully paid — record a cash refund instead");
      }
      cashRefundAmount = roundMoney(Math.max(0, totalRefundAmount - balanceDue));
      if (cashRefundAmount > netPaid) {
        throw new AppError(
          `Cash refund remainder (${cashRefundAmount}) cannot exceed the net amount paid (${netPaid})`
        );
      }
    } else if (refundMethod === "CASH" && transaction.paymentMethod === "CREDIT") {
      if (totalRefundAmount > netPaid) {
        throw new AppError(
          netPaid <= 0
            ? "Cannot refund cash on an unpaid credit sale — reduce the credit balance instead"
            : `Cash refund (${totalRefundAmount}) cannot exceed the net amount paid (${netPaid})`
        );
      }
    }

    const createdReturn = await tx.return.create({
      data: {
        businessId,
        transactionId,
        refundMethod,
        refundAmount: totalRefundAmount,
        cashRefundAmount,
        reason,
        processedById,
        items: {
          create: returnItems.map((ri) => ({
            transactionItemId: ri.transactionItem.id,
            quantityReturned: ri.quantityReturned,
            refundAmount: ri.refundAmount,
          })),
        },
      },
    });

    // Restock each returned line back into the sale's original warehouse -
    // not gated on the product's deletedAt, since a since-discontinued
    // product must still be returnable.
    for (const ri of returnItems) {
      await tx.warehouseStock.upsert({
        where: {
          warehouseId_productId: {
            warehouseId: transaction.warehouseId,
            productId: ri.transactionItem.productId,
          },
        },
        create: {
          warehouseId: transaction.warehouseId,
          productId: ri.transactionItem.productId,
          quantity: ri.quantityReturned,
        },
        update: {
          quantity: { increment: ri.quantityReturned },
        },
      });

      await tx.stockMovement.create({
        data: {
          businessId,
          fromWarehouseId: null,
          toWarehouseId: transaction.warehouseId,
          productId: ri.transactionItem.productId,
          quantity: ri.quantityReturned,
          type: "RETURN",
          status: "COMPLETED",
          movedById: processedById,
          notes: reason,
          returnId: createdReturn.id,
          batchId: createdReturn.id,
        },
      });
    }

    // A CREDIT_BALANCE return that brings the balance to 0 settles the
    // sale, same threshold/reasoning as recordCreditPayment.
    const balanceReduction =
      refundMethod === "CREDIT_BALANCE"
        ? roundMoney(totalRefundAmount - cashRefundAmount)
        : 0;
    const isNowSettled =
      refundMethod === "CREDIT_BALANCE" &&
      !transaction.paidAt &&
      balanceReduction >= balanceDue;

    const result = await tx.transaction.update({
      where: { id: transactionId },
      data: isNowSettled ? { paidAt: new Date() } : {},
      include: TRANSACTION_INCLUDE,
    });

    await recordAudit(tx, {
      businessId,
      actorId: processedById,
      actorName: actor?.fullName ?? null,
      action: "transaction.returned",
      entityType: "Return",
      entityId: createdReturn.id,
      metadata: {
        transactionId,
        refundAmount: totalRefundAmount,
        cashRefundAmount,
        refundMethod,
        itemCount: returnItems.length,
      },
    });

    return result;
  });

  return withTransactionCostVisibility(withCreditStats(updated), options);
};

/**
 * Build the dashboard summary: today's transactions in full (with a
 * cash/transfer split and per-employee/per-product breakdowns computed in
 * memory), plus lightweight aggregate totals (via Prisma `aggregate`, not
 * full row fetches, since only sums/counts are needed) for the current
 * week and current month. Week starts Monday-based; both week and month
 * boundaries are computed relative to the server's local time.
 *
 * @param {string} businessId
 * @returns {Promise<object>} `{ today, byEmployee, topProducts, weekly, monthly }`.
 */
const getTransactionSummary = async (businessId, now = new Date(Date.now())) => {
  const timeZone = await getBusinessTimezone(businessId);
  const {
    todayStart: today,
    todayEnd: endOfToday,
    weekStart,
    monthStart,
  } = getBusinessSummaryBounds(now, timeZone);

  // Todays transactions
  const rawTodayTransactions = await prisma.transaction.findMany({
    where: {
      businessId,
      createdAt: {
        gte: today,
        lte: endOfToday,
      },
    },
    include: {
      items: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              unit: true,
            },
          },
        },
      },
      performedBy: {
        select: {
          id: true,
          fullName: true,
          username: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  const todayTransactions = rawTodayTransactions.map(stripTransactionInternalFields);

  // Weekly total
  const weeklyTotal = await prisma.transaction.aggregate({
    where: {
      businessId,
      createdAt: { gte: weekStart, lte: endOfToday },
    },
    _sum: { totalAmount: true },
    _count: true,
  });

  // Monthly total
  const monthlyTotal = await prisma.transaction.aggregate({
    where: {
      businessId,
      createdAt: { gte: monthStart, lte: endOfToday },
    },
    _sum: { totalAmount: true },
    _count: true,
  });

  // Today totals
  const todayTotal = todayTransactions.reduce(
    (sum, t) => sum + t.totalAmount,
    0
  );

  // Today totals by payment method
  const cashTotal = todayTransactions
    .filter((t) => t.paymentMethod === "CASH")
    .reduce((sum, t) => sum + t.totalAmount, 0);

  const transferTotal = todayTransactions
    .filter((t) => t.paymentMethod === "TRANSFER")
    .reduce((sum, t) => sum + t.totalAmount, 0);

  // Today sales by employee
  const employeeSales = {};
  todayTransactions.forEach((t) => {
    const key = t.performedById;
    if (!employeeSales[key]) {
      employeeSales[key] = {
        employee: t.performedBy,
        totalAmount: 0,
        transactionCount: 0,
        transactions: [],
      };
    }
    employeeSales[key].totalAmount += t.totalAmount;
    employeeSales[key].transactionCount += 1;
    employeeSales[key].transactions.push(t);
  });

  // Top selling products today
  const productSales = {};
  todayTransactions.forEach((t) => {
    t.items.forEach((item) => {
      const key = item.productId;
      if (!productSales[key]) {
        productSales[key] = {
          product: item.product,
          totalQuantity: 0,
          totalRevenue: 0,
        };
      }
      productSales[key].totalQuantity += item.quantitySold;
      productSales[key].totalRevenue += item.subtotal;
    });
  });

  return roundReportMoney({
    today: {
      totalAmount: todayTotal,
      transactionCount: todayTransactions.length,
      cashTotal,
      transferTotal,
      transactions: todayTransactions,
    },
    byEmployee: Object.values(employeeSales),
    topProducts: Object.values(productSales).sort(
      (a, b) => b.totalRevenue - a.totalRevenue
    ),
    weekly: {
      totalAmount: Number(weeklyTotal._sum.totalAmount ?? 0),
      transactionCount: weeklyTotal._count,
    },
    monthly: {
      totalAmount: Number(monthlyTotal._sum.totalAmount ?? 0),
      transactionCount: monthlyTotal._count,
    },
  });
};

module.exports = {
  createTransaction,
  getTransactions,
  getTransactionById,
  getTransactionSummary,
  recordCreditPayment,
  undoCreditPayment,
  createReturn,
};
