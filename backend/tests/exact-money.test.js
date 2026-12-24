const prisma = require("../src/utils/prisma");
const { roundMoney, lineTotal } = require("../src/utils/money");
const { app, request, createSuperAdminWithBusiness } = require("./helpers");

async function fixture() {
  const owner = await createSuperAdminWithBusiness();
  const businessId = owner.business.id;
  const warehouse = await prisma.warehouse.create({ data: { businessId, name: "Main", isPrimary: true } });
  const product = await prisma.product.create({
    data: { businessId, name: "Soap", unit: "pcs", price: 1000 / 12, costPrice: 50.1 },
  });
  await prisma.warehouseStock.create({ data: { warehouseId: warehouse.id, productId: product.id, quantity: 1000 } });
  const customer = await prisma.customer.create({ data: { businessId, name: "Ada", phone: "+2348012345678", address: "Lagos" } });
  const call = (method, path, body) =>
    request(app)[method](`/api/businesses/${businessId}${path}`).set("Cookie", owner.cookie).send(body);
  const sell = (item, sale = {}) =>
    call("post", "/transactions", { paymentMethod: "CASH", ...sale, items: [].concat(item).map((i) => ({ productId: product.id, ...i })) });
  return { businessId, product, customer, call, sell };
}

const dozens = (count, extra = {}) => ({
  quantitySold: 12 * count, unitPrice: 83.3333, unitLabel: "dozen", unitQuantity: count, packPrice: 1000, ...extra,
});

describe("Exact sale money", () => {
  test("rounds half up like the register", () => {
    expect(roundMoney(1.005)).toBe(1.01);
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
    expect(roundMoney(-1.005)).toBe(-1.01);
    expect(lineTotal(1.005, 3)).toBe(3.02);
  });

  test("records packs at the price charged, as numbers, and stores exact decimals", async () => {
    const f = await fixture();
    const res = await f.sell(dozens(20), { amountTendered: 20000.5 });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ totalAmount: 20000, amountTendered: 20000.5, changeGiven: 0.5 });
    expect(res.body.data.items[0]).toMatchObject({ subtotal: 20000, unitPrice: 83.333333, catalogPrice: 83.333333, costPrice: 50.1 });
    const [row] = await prisma.$queryRaw`SELECT "totalAmount"::text AS total FROM "Transaction" WHERE id = ${res.body.data.id}`;
    expect(row.total).toBe("20000.00");
    // Sold at the set price, so it is not reported as a price change.
    expect((await f.call("get", "/reports/price-changes")).body.data.changes).toEqual([]);
  });

  test("refuses a pack price that disagrees with the unit price, or has no pack quantity", async () => {
    const f = await fixture();
    expect((await f.sell(dozens(1, { packPrice: 10 }))).status).toBe(400);
    expect((await f.sell(dozens(1, { unitQuantity: undefined }))).status).toBe(400);
    expect(await prisma.transaction.count({ where: { businessId: f.businessId } })).toBe(0);
  });

  test("still accepts older registers that send no pack price", async () => {
    const f = await fixture();
    const res = await f.sell(dozens(1, { packPrice: undefined }));
    expect(res.body.data.totalAmount).toBe(1000);
  });

  test("returning a credit sale piece by piece clears the debt exactly", async () => {
    const f = await fixture();
    const sale = (await f.sell({ quantitySold: 3, unitPrice: 333.3333, unitLabel: "set", unitQuantity: 1, packPrice: 1000 }, { paymentMethod: "CREDIT", customerId: f.customer.id })).body.data;
    const refunds = [];
    let last;
    for (let i = 0; i < 3; i++) {
      last = (await f.call("post", `/transactions/${sale.id}/returns`, {
        refundMethod: "CREDIT_BALANCE", items: [{ transactionItemId: sale.items[0].id, quantityReturned: 1 }],
      })).body.data;
      refunds.push(last.returns.at(-1).refundAmount);
    }
    expect(refunds).toEqual([333.33, 333.33, 333.34]);
    expect(last.balanceDue).toBe(0);
    expect(last.paidAt).not.toBeNull();
  });

  test("credit is settled only when the last kobo is paid, and never overpaid", async () => {
    const f = await fixture();
    const sale = (await f.sell(dozens(1), { paymentMethod: "CREDIT", customerId: f.customer.id })).body.data;
    const pay = (amount) => f.call("post", `/transactions/${sale.id}/payments`, { amount });

    expect((await pay(1000.01)).status).toBe(400);
    expect((await pay(0.001)).status).toBe(400);
    expect((await pay(999.99)).body.data).toMatchObject({ balanceDue: 0.01, paidAt: null });
    const settled = (await pay(0.01)).body.data;
    expect(settled.balanceDue).toBe(0);
    expect(settled.paidAt).not.toBeNull();
  });

  test("totals built from many sales carry no float residue", async () => {
    const f = await fixture();
    for (const unitPrice of [0.1, 0.2, 1.1]) expect((await f.sell({ quantitySold: 1, unitPrice }, { customerName: "Ada", confirmBelowCost: true })).status).toBe(201);

    const daily = (await f.call("get", "/reports/daily")).body.data;
    expect(daily.summary).toMatchObject({ totalAmount: 1.4, cashTotal: 1.4, totalCost: 150.3, totalProfit: -148.9 });
    expect(daily.byProduct[0].totalRevenue).toBe(1.4);
    const summary = (await f.call("get", "/transactions/summary")).body.data;
    expect([summary.today.totalAmount, summary.weekly.totalAmount, summary.monthly.totalAmount]).toEqual([1.4, 1.4, 1.4]);
    expect((await f.call("get", "/customers")).body.data[0].totalSpent).toBe(1.4);
  });
});
