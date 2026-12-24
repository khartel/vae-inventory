const prisma = require("../utils/prisma");
const { getThresholdSettings, resolveLowStockThreshold } = require("../utils/lowStockThreshold");
const { costLoss, roundReportMoney } = require("../utils/money");
const { stripTransactionInternalFields } = require("../utils/transactionResponse");
const {
  getBusinessTimezone,
  getBusinessDayBounds,
  getBusinessDateRange,
  getBusinessWeekBounds,
  getBusinessMonthBounds,
} = require("../utils/businessTime");

/**
 * Sums cost and profit for a flat array of TransactionItems. An item with no
 * `costPrice` snapshot (the product had no cost price recorded at sale time)
 * is excluded from *both* the revenue and cost sums here, not just the cost
 * sum - `totalProfit` must only ever be revenue-minus-cost over the exact
 * same subset of items, or it would silently count an uncosted item's full
 * revenue as pure profit (overstating it) the moment any sale in the set
 * lacks cost data. `hasIncompleteCostData` flags when that happened, so the
 * frontend can show a caveat instead of a misleadingly precise number - it
 * does NOT mean "some revenue is missing," only "some cost is unknown."
 *
 * @param {Array<{subtotal: number, costPrice: number|null, quantitySold: number}>} items
 * @returns {{totalCost: number, totalProfit: number, hasIncompleteCostData: boolean}}
 */
const computeCostProfit = (items) => {
  let costKnownRevenue = 0;
  let totalCost = 0;
  let hasIncompleteCostData = false;

  for (const item of items) {
    if (item.costPrice != null) {
      costKnownRevenue += item.subtotal;
      totalCost += item.costPrice * item.quantitySold;
    } else {
      hasIncompleteCostData = true;
    }
  }

  return {
    totalCost,
    totalProfit: costKnownRevenue - totalCost,
    hasIncompleteCostData,
  };
};

/**
 * Daily Report — full breakdown of a single day's sales: overall totals,
 * a cash-vs-transfer split, and per-employee and per-product breakdowns
 * (each built by grouping the day's transactions in memory with a map
 * keyed by employee/product ID, since a single day's volume is small
 * enough not to need per-group queries).
 *
 * @param {string} businessId
 * @param {string|Date} [date] - Defaults to today if omitted.
 * @returns {Promise<object>} `{ date, summary, transactions, byEmployee, byProduct }`.
 */
const getDailyReport = async (businessId, date) => {
  const timeZone = await getBusinessTimezone(businessId);
  const { gte, lte, date: reportDate } = getBusinessDayBounds(date, timeZone);

  // Get all transactions for the day
  const rawTransactions = await prisma.transaction.findMany({
    where: {
      businessId,
      createdAt: { gte, lte },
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
          role: true,
        },
      },
      warehouse: {
        select: {
          id: true,
          name: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  const transactions = rawTransactions.map(stripTransactionInternalFields);

  // Total summary
  const totalAmount = transactions.reduce((sum, t) => sum + t.totalAmount, 0);
  const totalTransactions = transactions.length;

  // By payment method
  const cashTransactions = transactions.filter((t) => t.paymentMethod === "CASH");
  const transferTransactions = transactions.filter((t) => t.paymentMethod === "TRANSFER");

  const cashTotal = cashTransactions.reduce((sum, t) => sum + t.totalAmount, 0);
  const transferTotal = transferTransactions.reduce((sum, t) => sum + t.totalAmount, 0);

  // By employee
  const employeeMap = {};
  transactions.forEach((t) => {
    const key = t.performedById;
    if (!employeeMap[key]) {
      employeeMap[key] = {
        employee: t.performedBy,
        totalAmount: 0,
        transactionCount: 0,
        cashAmount: 0,
        transferAmount: 0,
        transactions: [],
      };
    }
    employeeMap[key].totalAmount += t.totalAmount;
    employeeMap[key].transactionCount += 1;
    employeeMap[key].transactions.push(t);

    if (t.paymentMethod === "CASH") {
      employeeMap[key].cashAmount += t.totalAmount;
    } else if (t.paymentMethod === "TRANSFER") {
      employeeMap[key].transferAmount += t.totalAmount;
    }
  });

  // By product
  const productMap = {};
  transactions.forEach((t) => {
    t.items.forEach((item) => {
      const key = item.productId;
      if (!productMap[key]) {
        productMap[key] = {
          product: item.product,
          totalQuantity: 0,
          totalRevenue: 0,
          totalCost: 0,
          totalProfit: 0,
          hasIncompleteCostData: false,
          timesSold: 0,
        };
      }
      productMap[key].totalQuantity += item.quantitySold;
      productMap[key].totalRevenue += item.subtotal;
      if (item.costPrice != null) {
        const cost = item.costPrice * item.quantitySold;
        productMap[key].totalCost += cost;
        productMap[key].totalProfit += item.subtotal - cost;
      } else {
        productMap[key].hasIncompleteCostData = true;
      }
      productMap[key].timesSold += 1;
    });
  });

  const allItems = transactions.flatMap((t) => t.items);
  const dayCostProfit = computeCostProfit(allItems);

  return roundReportMoney({
    date: reportDate,
    summary: {
      totalAmount,
      totalTransactions,
      cashTotal,
      cashTransactions: cashTransactions.length,
      transferTotal,
      transferTransactions: transferTransactions.length,
      ...dayCostProfit,
    },
    transactions,
    byEmployee: Object.values(employeeMap)
      .map((entry) => ({
        ...entry,
        ...computeCostProfit(entry.transactions.flatMap((t) => t.items)),
      }))
      .sort((a, b) => b.totalAmount - a.totalAmount),
    byProduct: Object.values(productMap).sort(
      (a, b) => b.totalRevenue - a.totalRevenue
    ),
  });
};

/**
 * Weekly Report — breaks a week's sales down by day (Monday-start weeks),
 * plus overall totals, the best-performing day, and per-employee/product
 * breakdowns for the whole week.
 *
 * @param {string} businessId
 * @param {string|Date} [date] - Any date within the target week; defaults to today.
 * @returns {Promise<object>} `{ weekStart, weekEnd, summary, dailyBreakdown, byEmployee, byProduct }`.
 */
const getWeeklyReport = async (businessId, date) => {
  const timeZone = await getBusinessTimezone(businessId);
  const { gte, lte, weekStart, weekEnd, days } = getBusinessWeekBounds(date, timeZone);

  // Get all transactions for the week
  const rawTransactions = await prisma.transaction.findMany({
    where: {
      businessId,
      createdAt: {
        gte,
        lte,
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
    orderBy: { createdAt: "asc" },
  });
  const transactions = rawTransactions.map(stripTransactionInternalFields);

  // Group by day in the business timezone
  const dailyBreakdown = days.map((day) => {
    const startMs = day.gte.getTime();
    const endMs = day.lte.getTime();
    const dayTransactions = transactions.filter((t) => {
      const transMs = new Date(t.createdAt).getTime();
      return transMs >= startMs && transMs <= endMs;
    });

    return {
      date: day.date,
      dayName: day.dayName,
      totalAmount: dayTransactions.reduce((sum, t) => sum + t.totalAmount, 0),
      transactionCount: dayTransactions.length,
      cashTotal: dayTransactions
        .filter((t) => t.paymentMethod === "CASH")
        .reduce((sum, t) => sum + t.totalAmount, 0),
      transferTotal: dayTransactions
        .filter((t) => t.paymentMethod === "TRANSFER")
        .reduce((sum, t) => sum + t.totalAmount, 0),
      ...computeCostProfit(dayTransactions.flatMap((t) => t.items)),
    };
  });

  // Overall week totals
  const totalAmount = transactions.reduce((sum, t) => sum + t.totalAmount, 0);
  const totalTransactions = transactions.length;

  // Best day of the week
  const bestDay = dailyBreakdown.reduce(
    (best, day) => (day.totalAmount > best.totalAmount ? day : best),
    dailyBreakdown[0]
  );

  // By employee for the week
  const employeeMap = {};
  transactions.forEach((t) => {
    const key = t.performedById;
    if (!employeeMap[key]) {
      employeeMap[key] = {
        employee: t.performedBy,
        totalAmount: 0,
        transactionCount: 0,
        items: [],
      };
    }
    employeeMap[key].totalAmount += t.totalAmount;
    employeeMap[key].transactionCount += 1;
    employeeMap[key].items.push(...t.items);
  });

  // By product for the week
  const productMap = {};
  transactions.forEach((t) => {
    t.items.forEach((item) => {
      const key = item.productId;
      if (!productMap[key]) {
        productMap[key] = {
          product: item.product,
          totalQuantity: 0,
          totalRevenue: 0,
          totalCost: 0,
          totalProfit: 0,
          hasIncompleteCostData: false,
        };
      }
      productMap[key].totalQuantity += item.quantitySold;
      productMap[key].totalRevenue += item.subtotal;
      if (item.costPrice != null) {
        const cost = item.costPrice * item.quantitySold;
        productMap[key].totalCost += cost;
        productMap[key].totalProfit += item.subtotal - cost;
      } else {
        productMap[key].hasIncompleteCostData = true;
      }
    });
  });

  return roundReportMoney({
    weekStart,
    weekEnd,
    summary: {
      totalAmount,
      totalTransactions,
      cashTotal: transactions
        .filter((t) => t.paymentMethod === "CASH")
        .reduce((sum, t) => sum + t.totalAmount, 0),
      transferTotal: transactions
        .filter((t) => t.paymentMethod === "TRANSFER")
        .reduce((sum, t) => sum + t.totalAmount, 0),
      bestDay,
      ...computeCostProfit(transactions.flatMap((t) => t.items)),
    },
    dailyBreakdown,
    byEmployee: Object.values(employeeMap)
      .map(({ items, ...entry }) => ({ ...entry, ...computeCostProfit(items) }))
      .sort((a, b) => b.totalAmount - a.totalAmount),
    byProduct: Object.values(productMap).sort(
      (a, b) => b.totalRevenue - a.totalRevenue
    ),
  });
};

/**
 * Monthly Report — breaks a month's sales down by day, plus overall
 * totals, average daily sales, the best day, and per-employee/product
 * breakdowns for the whole month.
 *
 * @param {string} businessId
 * @param {number} [year] - Defaults to the current year.
 * @param {number} [month] - 1-indexed month (1 = January); defaults to current month.
 * @returns {Promise<object>} `{ month, monthStart, monthEnd, summary, dailyBreakdown, byEmployee, byProduct }`.
 */
const getMonthlyReport = async (businessId, year, month) => {
  const timeZone = await getBusinessTimezone(businessId);
  const { gte, lte, month: monthLabel, monthStart, monthEnd, days } =
    getBusinessMonthBounds(year, month, timeZone);

  // Get all transactions for the month
  const rawTransactions = await prisma.transaction.findMany({
    where: {
      businessId,
      createdAt: {
        gte,
        lte,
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
    orderBy: { createdAt: "asc" },
  });
  const transactions = rawTransactions.map(stripTransactionInternalFields);

  // Group by day for the whole month in the business timezone
  const dailyBreakdown = days.map((day) => {
    const startMs = day.gte.getTime();
    const endMs = day.lte.getTime();
    const dayTransactions = transactions.filter((t) => {
      const transMs = new Date(t.createdAt).getTime();
      return transMs >= startMs && transMs <= endMs;
    });

    return {
      date: day.date,
      dayName: day.dayName,
      totalAmount: dayTransactions.reduce((sum, t) => sum + t.totalAmount, 0),
      transactionCount: dayTransactions.length,
      ...computeCostProfit(dayTransactions.flatMap((t) => t.items)),
    };
  });

  // Overall month totals
  const totalAmount = transactions.reduce((sum, t) => sum + t.totalAmount, 0);
  const totalTransactions = transactions.length;

  // Average daily sales
  const avgDailySales = totalAmount / days.length;

  // Best day of the month
  const bestDay = dailyBreakdown.reduce(
    (best, day) => (day.totalAmount > best.totalAmount ? day : best),
    dailyBreakdown[0]
  );

  // By employee for the month
  const employeeMap = {};
  transactions.forEach((t) => {
    const key = t.performedById;
    if (!employeeMap[key]) {
      employeeMap[key] = {
        employee: t.performedBy,
        totalAmount: 0,
        transactionCount: 0,
        cashAmount: 0,
        transferAmount: 0,
        items: [],
      };
    }
    employeeMap[key].totalAmount += t.totalAmount;
    employeeMap[key].transactionCount += 1;
    employeeMap[key].items.push(...t.items);

    if (t.paymentMethod === "CASH") {
      employeeMap[key].cashAmount += t.totalAmount;
    } else if (t.paymentMethod === "TRANSFER") {
      employeeMap[key].transferAmount += t.totalAmount;
    }
  });

  // By product for the month
  const productMap = {};
  transactions.forEach((t) => {
    t.items.forEach((item) => {
      const key = item.productId;
      if (!productMap[key]) {
        productMap[key] = {
          product: item.product,
          totalQuantity: 0,
          totalRevenue: 0,
          totalCost: 0,
          totalProfit: 0,
          hasIncompleteCostData: false,
          timesSold: 0,
        };
      }
      productMap[key].totalQuantity += item.quantitySold;
      productMap[key].totalRevenue += item.subtotal;
      if (item.costPrice != null) {
        const cost = item.costPrice * item.quantitySold;
        productMap[key].totalCost += cost;
        productMap[key].totalProfit += item.subtotal - cost;
      } else {
        productMap[key].hasIncompleteCostData = true;
      }
      productMap[key].timesSold += 1;
    });
  });

  return roundReportMoney({
    month: monthLabel,
    monthStart,
    monthEnd,
    summary: {
      totalAmount,
      totalTransactions,
      avgDailySales,
      cashTotal: transactions
        .filter((t) => t.paymentMethod === "CASH")
        .reduce((sum, t) => sum + t.totalAmount, 0),
      transferTotal: transactions
        .filter((t) => t.paymentMethod === "TRANSFER")
        .reduce((sum, t) => sum + t.totalAmount, 0),
      bestDay,
      ...computeCostProfit(transactions.flatMap((t) => t.items)),
    },
    dailyBreakdown,
    byEmployee: Object.values(employeeMap)
      .map(({ items, ...entry }) => ({ ...entry, ...computeCostProfit(items) }))
      .sort((a, b) => b.totalAmount - a.totalAmount),
    byProduct: Object.values(productMap).sort(
      (a, b) => b.totalRevenue - a.totalRevenue
    ),
  });
};

/**
 * Employee Report — sales performance per team member over a date range:
 * total revenue, cash/transfer split, transaction count, and top products
 * sold by each. Fetches all team members and all in-range transactions in
 * one pair of parallel queries and groups them in memory, rather than
 * running a separate query per employee — this keeps the report to a fixed
 * number of DB round-trips regardless of team size.
 *
 * @param {string} businessId
 * @param {string|Date} [startDate]
 * @param {string|Date} [endDate]
 * @returns {Promise<object>} `{ startDate, endDate, employees }`, employees
 *   sorted by total revenue descending.
 */
const getEmployeeReport = async (businessId, startDate, endDate) => {
  const timeZone = await getBusinessTimezone(businessId);
  const { gte, lte, startDate: formattedStart, endDate: formattedEnd } =
    getBusinessDateRange(startDate, endDate, timeZone);

  // Single pass: fetch team members and all in-range transactions once,
  // then group in memory instead of firing one query per employee.
  const [teamMembers, rawTransactions] = await Promise.all([
    prisma.businessUser.findMany({
      where: { businessId },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            username: true,
            role: true,
          },
        },
      },
    }),
    prisma.transaction.findMany({
      where: {
        businessId,
        createdAt: { gte, lte },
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
      },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  const transactions = rawTransactions.map(stripTransactionInternalFields);

  const transactionsByEmployee = {};
  transactions.forEach((t) => {
    if (!transactionsByEmployee[t.performedById]) {
      transactionsByEmployee[t.performedById] = [];
    }
    transactionsByEmployee[t.performedById].push(t);
  });

  const employeeReports = teamMembers.map((member) => {
    const memberTransactions = transactionsByEmployee[member.userId] || [];

    const totalAmount = memberTransactions.reduce((sum, t) => sum + t.totalAmount, 0);
    const cashTotal = memberTransactions
      .filter((t) => t.paymentMethod === "CASH")
      .reduce((sum, t) => sum + t.totalAmount, 0);
    const transferTotal = memberTransactions
      .filter((t) => t.paymentMethod === "TRANSFER")
      .reduce((sum, t) => sum + t.totalAmount, 0);

    // Products sold by this employee
    const productMap = {};
    memberTransactions.forEach((t) => {
      t.items.forEach((item) => {
        const key = item.productId;
        if (!productMap[key]) {
          productMap[key] = {
            product: item.product,
            totalQuantity: 0,
            totalRevenue: 0,
            totalCost: 0,
            totalProfit: 0,
            hasIncompleteCostData: false,
          };
        }
        productMap[key].totalQuantity += item.quantitySold;
        productMap[key].totalRevenue += item.subtotal;
        if (item.costPrice != null) {
          const cost = item.costPrice * item.quantitySold;
          productMap[key].totalCost += cost;
          productMap[key].totalProfit += item.subtotal - cost;
        } else {
          productMap[key].hasIncompleteCostData = true;
        }
      });
    });

    return {
      employee: member.user,
      businessRole: member.role,
      summary: {
        totalAmount,
        transactionCount: memberTransactions.length,
        cashTotal,
        transferTotal,
        ...computeCostProfit(memberTransactions.flatMap((t) => t.items)),
      },
      topProducts: Object.values(productMap).sort(
        (a, b) => b.totalRevenue - a.totalRevenue
      ),
      transactions: memberTransactions,
    };
  });

  return roundReportMoney({
    startDate: formattedStart,
    endDate: formattedEnd,
    employees: employeeReports.sort(
      (a, b) => b.summary.totalAmount - a.summary.totalAmount
    ),
  });
};

/**
 * Product Report — ranks products by revenue and by quantity sold over a
 * date range, with each product's average unit price (averaged across all
 * its sale line items, since price can vary per sale) and current stock
 * levels. Current stock for every product involved is fetched in a single
 * batched query (`productId: { in: [...] }`) rather than one query per
 * product, to keep this report cheap even with many distinct products sold.
 *
 * @param {string} businessId
 * @param {string|Date} [startDate]
 * @param {string|Date} [endDate]
 * @returns {Promise<object>} `{ startDate, endDate, totalProducts, bestSelling, mostQuantitySold }`.
 */
const getProductReport = async (businessId, startDate, endDate) => {
  const timeZone = await getBusinessTimezone(businessId);
  const { gte, lte, startDate: formattedStart, endDate: formattedEnd } =
    getBusinessDateRange(startDate, endDate, timeZone);

  const transactionItems = await prisma.transactionItem.findMany({
    where: {
      transaction: {
        businessId,
        createdAt: { gte, lte },
      },
    },
    include: {
      product: {
        select: {
          id: true,
          name: true,
          unit: true,
          description: true,
        },
      },
      transaction: {
        select: {
          createdAt: true,
          paymentMethod: true,
        },
      },
    },
  });

  // Group by product
  const productMap = {};
  transactionItems.forEach((item) => {
    const key = item.productId;
    if (!productMap[key]) {
      productMap[key] = {
        product: item.product,
        totalQuantity: 0,
        totalRevenue: 0,
        totalCost: 0,
        totalProfit: 0,
        hasIncompleteCostData: false,
        timesSold: 0,
        avgUnitPrice: 0,
        prices: [],
      };
    }
    productMap[key].totalQuantity += item.quantitySold;
    productMap[key].totalRevenue += item.subtotal;
    if (item.costPrice != null) {
      const cost = item.costPrice * item.quantitySold;
      productMap[key].totalCost += cost;
      productMap[key].totalProfit += item.subtotal - cost;
    } else {
      productMap[key].hasIncompleteCostData = true;
    }
    productMap[key].timesSold += 1;
    productMap[key].prices.push(item.unitPrice);
  });

  // Calculate average price for each product
  const products = Object.values(productMap).map((p) => ({
    ...p,
    avgUnitPrice:
      p.prices.reduce((sum, price) => sum + price, 0) / p.prices.length,
    prices: undefined, // Remove prices array from response
  }));

  // Get current stock for all products in a single query instead of one per product
  const productIds = products.map((p) => p.product.id);
  const allStock = await prisma.warehouseStock.findMany({
    where: {
      productId: { in: productIds },
      warehouse: { businessId, deletedAt: null },
    },
    include: {
      warehouse: {
        select: {
          id: true,
          name: true,
          isPrimary: true,
        },
      },
    },
  });

  const stockByProduct = {};
  allStock.forEach((s) => {
    if (!stockByProduct[s.productId]) {
      stockByProduct[s.productId] = [];
    }
    stockByProduct[s.productId].push(s);
  });

  const productsWithStock = products.map((p) => {
    const stock = stockByProduct[p.product.id] || [];
    const totalStock = stock.reduce((sum, s) => sum + s.quantity, 0);

    return {
      ...p,
      currentStock: {
        total: totalStock,
        byWarehouse: stock,
      },
    };
  });

  return roundReportMoney({
    startDate: formattedStart,
    endDate: formattedEnd,
    totalProducts: productsWithStock.length,
    bestSelling: productsWithStock.sort(
      (a, b) => b.totalRevenue - a.totalRevenue
    ),
    mostQuantitySold: [...productsWithStock].sort(
      (a, b) => b.totalQuantity - a.totalQuantity
    ),
  });
};

const roundTo = (value, decimals) => {
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
};

/**
 * Price Change Report — sale lines charged at something other than the
 * product's set price at the time of sale (discounts included), with totals
 * overall and per employee. Lines with no saved set price (sold before
 * `catalogPrice` existed) or a set price of 0 (never priced) are left out,
 * since there is nothing to compare with. Prices are compared at 4 decimals because the till rounds pack
 * prices to that when converting them to base units. Like the other sales
 * reports, this shows sales as recorded, before returns.
 *
 * @param {string} businessId
 * @param {string|Date} [startDate]
 * @param {string|Date} [endDate]
 * @returns {Promise<object>} `{ startDate, endDate, summary, byEmployee, changes }`,
 *   changes newest first, prices and quantity in the unit actually rung up.
 *   `costLoss` is how far the whole line was below cost, 0 if it wasn't.
 */
const getPriceChangeReport = async (businessId, startDate, endDate) => {
  const timeZone = await getBusinessTimezone(businessId);
  const { gte, lte, startDate: formattedStart, endDate: formattedEnd } =
    getBusinessDateRange(startDate, endDate, timeZone);

  const items = await prisma.transactionItem.findMany({
    where: {
      catalogPrice: { gt: 0 },
      transaction: { businessId, createdAt: { gte, lte } },
    },
    select: {
      id: true,
      quantitySold: true,
      unitPrice: true,
      catalogPrice: true,
      costPrice: true,
      subtotal: true,
      unitLabel: true,
      unitQuantity: true,
      product: { select: { id: true, name: true, unit: true } },
      transaction: {
        select: {
          id: true,
          createdAt: true,
          customerName: true,
          performedBy: { select: { id: true, fullName: true, username: true } },
        },
      },
    },
    orderBy: [{ transaction: { createdAt: "desc" } }, { id: "asc" }],
  });

  const newTotals = () => ({ belowCount: 0, belowAmount: 0, aboveCount: 0, aboveAmount: 0 });
  const addTo = (totals, difference) => {
    const side = difference < 0 ? "below" : "above";
    totals[`${side}Count`] += 1;
    totals[`${side}Amount`] = roundTo(totals[`${side}Amount`] + Math.abs(difference), 2);
  };

  const summary = newTotals();
  const employeeMap = {};
  const changes = [];
  items.forEach((item) => {
    const difference = roundTo(item.subtotal - item.catalogPrice * item.quantitySold, 2);
    if (roundTo(item.unitPrice, 4) === roundTo(item.catalogPrice, 4) || difference === 0) return;

    const { performedBy: employee, ...sale } = item.transaction;
    const soldInPack = item.unitLabel && item.unitQuantity;
    const quantity = soldInPack ? item.unitQuantity : item.quantitySold;

    addTo(summary, difference);
    employeeMap[employee.id] ??= { employee, ...newTotals() };
    addTo(employeeMap[employee.id], difference);

    changes.push({
      id: item.id,
      transactionId: sale.id,
      createdAt: sale.createdAt,
      customerName: sale.customerName,
      employee,
      product: item.product,
      quantity,
      unit: soldInPack ? item.unitLabel : item.product.unit,
      setPrice: roundTo((item.catalogPrice * item.quantitySold) / quantity, 2),
      chargedPrice: roundTo(item.subtotal / quantity, 2),
      difference,
      costLoss: costLoss(item),
    });
  });

  return {
    startDate: formattedStart,
    endDate: formattedEnd,
    summary,
    byEmployee: Object.values(employeeMap).sort(
      (a, b) =>
        b.belowAmount - a.belowAmount || a.employee.fullName.localeCompare(b.employee.fullName)
    ),
    changes,
  };
};

/**
 * Stock Alert Report — buckets every stock line across all of a business's
 * warehouses into out-of-stock (quantity 0), low-stock (quantity > 0 but at
 * or below that line's effective threshold), and healthy, so reordering
 * decisions can be made at a glance. Each line's threshold is its own
 * explicit override if it has one, otherwise the business's configured
 * per-unit/default low-stock rule (Settings > Stock alerts) - see
 * `resolveLowStockThreshold`.
 *
 * @param {string} businessId
 * @returns {Promise<object>} `{ summary, outOfStock, lowStock, healthyStock }`.
 */
const getStockAlertReport = async (businessId) => {
  const [rawStock, thresholdSettings] = await Promise.all([
    prisma.warehouseStock.findMany({
      where: {
        warehouse: { businessId, deletedAt: null },
        product: { deletedAt: null },
      },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            unit: true,
          },
        },
        warehouse: {
          select: {
            id: true,
            name: true,
            isPrimary: true,
          },
        },
      },
      orderBy: { quantity: "asc" },
    }),
    getThresholdSettings(businessId),
  ]);

  const stock = rawStock.map((s) => ({
    ...s,
    lowStockThreshold: resolveLowStockThreshold(s.lowStockThreshold, s.product.unit, thresholdSettings),
  }));

  const outOfStock = stock.filter((s) => s.quantity === 0);
  const lowStock = stock.filter(
    (s) => s.quantity > 0 && s.quantity <= s.lowStockThreshold
  );
  const healthyStock = stock.filter(
    (s) => s.quantity > s.lowStockThreshold
  );

  return {
    summary: {
      totalItems: stock.length,
      outOfStockCount: outOfStock.length,
      lowStockCount: lowStock.length,
      healthyCount: healthyStock.length,
    },
    outOfStock,
    lowStock,
    healthyStock,
  };
};

module.exports = {
  getDailyReport,
  getWeeklyReport,
  getMonthlyReport,
  getEmployeeReport,
  getProductReport,
  getPriceChangeReport,
  getStockAlertReport,
};