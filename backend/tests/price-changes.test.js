const prisma = require("../src/utils/prisma");
const { app, request, createSuperAdminWithBusiness, addAndLoginTeamMember } = require("./helpers");

async function priceFixture(productData = {}) {
  const owner = await createSuperAdminWithBusiness();
  const businessId = owner.business.id;
  const staff = await addAndLoginTeamMember(owner.cookie, businessId);
  const warehouse = await prisma.warehouse.create({
    data: { businessId, name: "Main", isPrimary: true },
  });
  const product = await prisma.product.create({
    data: { businessId, name: "Rice", unit: "pcs", price: 100, costPrice: 60, ...productData },
  });
  await prisma.warehouseStock.create({
    data: { warehouseId: warehouse.id, productId: product.id, quantity: 500 },
  });

  const sell = async (item, cookie = staff.cookie) => {
    const res = await request(app)
      .post(`/api/businesses/${businessId}/transactions`)
      .set("Cookie", cookie)
      .send({ paymentMethod: "CASH", items: [{ productId: product.id, quantitySold: 1, ...item }] });
    expect(res.status).toBe(201);
    return res.body.data;
  };
  const getReport = (query = {}, cookie = owner.cookie) =>
    request(app).get(`/api/businesses/${businessId}/reports/price-changes`).query(query).set("Cookie", cookie);

  return { owner, staff, businessId, product, sell, getReport };
}

const NO_CHANGES = { belowCount: 0, belowAmount: 0, aboveCount: 0, aboveAmount: 0 };

describe("Price change report", () => {
  test("lists only sales charged above or below the set price, with totals per employee", async () => {
    const f = await priceFixture();
    await f.sell({ unitPrice: 100 });
    const below = await f.sell({ quantitySold: 3, unitPrice: 80, discountPercent: 20 });
    const above = await f.sell({ quantitySold: 2, unitPrice: 110 }, f.owner.cookie);

    const res = await f.getReport();

    expect(res.status).toBe(200);
    const { summary, byEmployee, changes } = res.body.data;
    expect(summary).toEqual({ belowCount: 1, belowAmount: 60, aboveCount: 1, aboveAmount: 20 });
    expect(changes.map((change) => change.transactionId)).toEqual([above.id, below.id]);
    expect(changes[1]).toMatchObject({
      id: below.items[0].id,
      employee: { id: f.staff.user.id },
      product: { name: "Rice" },
      quantity: 3,
      unit: "pcs",
      setPrice: 100,
      chargedPrice: 80,
      difference: -60,
    });
    expect(byEmployee).toHaveLength(2);
    expect(byEmployee[0]).toMatchObject({ employee: { id: f.staff.user.id }, belowCount: 1, belowAmount: 60, aboveCount: 0 });
    expect(byEmployee[1]).toMatchObject({ employee: { id: f.owner.user.id }, belowCount: 0, aboveCount: 1, aboveAmount: 20 });
    expect(JSON.stringify(res.body)).not.toMatch(/costPrice|requestHash/);
  });

  test("uses the database price at the time of sale, not the client's or a later price", async () => {
    const f = await priceFixture();
    await f.sell({ unitPrice: 50, catalogPrice: 50 });
    await prisma.product.update({ where: { id: f.product.id }, data: { price: 50 } });
    await f.sell({ unitPrice: 50 });

    const { changes } = (await f.getReport()).body.data;

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ setPrice: 100, chargedPrice: 50, difference: -50 });
  });

  test("ignores pack-price rounding but shows a real pack discount in pack terms", async () => {
    const f = await priceFixture({ price: 1000 / 12 });
    const pack = { unitLabel: "dozen" };
    await f.sell({ ...pack, quantitySold: 240, unitQuantity: 20, unitPrice: 83.3333 });
    await f.sell({ ...pack, quantitySold: 24, unitQuantity: 2, unitPrice: 75 });

    const { changes, summary } = (await f.getReport()).body.data;

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ quantity: 2, unit: "dozen", setPrice: 1000, chargedPrice: 900, difference: -200 });
    expect(summary).toEqual({ ...NO_CHANGES, belowCount: 1, belowAmount: 200 });
  });

  test("leaves out older sales with no saved set price, and respects the date range", async () => {
    const f = await priceFixture();
    const legacy = await f.sell({ unitPrice: 10 });
    await prisma.transactionItem.updateMany({ where: { transactionId: legacy.id }, data: { catalogPrice: null } });
    const dated = await f.sell({ unitPrice: 90 });
    // 00:30 on 10 March in Lagos, still 9 March in UTC.
    await prisma.transaction.update({ where: { id: dated.id }, data: { createdAt: new Date("2026-03-09T23:30:00Z") } });

    const onDay = (day) => f.getReport({ startDate: day, endDate: day });

    expect((await onDay("2026-03-10")).body.data.changes.map((c) => c.transactionId)).toEqual([dated.id]);
    expect((await onDay("2026-03-09")).body.data).toMatchObject({ summary: NO_CHANGES, byEmployee: [], changes: [] });
    expect((await f.getReport()).body.data.changes).toEqual([]);
  });

  test("leaves out products that never had a price set", async () => {
    const f = await priceFixture({ price: 0 });
    await f.sell({ unitPrice: 40 });

    expect((await f.getReport()).body.data.changes).toEqual([]);
  });

  test("is closed to employees and to other businesses' owners", async () => {
    const f = await priceFixture();
    const other = await createSuperAdminWithBusiness();

    expect((await f.getReport({}, f.staff.cookie)).status).toBe(403);
    expect((await f.getReport({}, other.cookie)).status).toBe(403);
  });
});
