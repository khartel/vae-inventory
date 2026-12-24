const prisma = require("../src/utils/prisma");
const { app, request, createSuperAdminWithBusiness, addAndLoginTeamMember } = require("./helpers");

async function costFixture(productData = {}) {
  const owner = await createSuperAdminWithBusiness();
  const businessId = owner.business.id;
  const staff = await addAndLoginTeamMember(owner.cookie, businessId);
  const warehouse = await prisma.warehouse.create({ data: { businessId, name: "Main", isPrimary: true } });
  const product = await prisma.product.create({
    data: { businessId, name: "Rice", unit: "pcs", price: 100, costPrice: 60, ...productData },
  });
  await prisma.warehouseStock.create({ data: { warehouseId: warehouse.id, productId: product.id, quantity: 500 } });

  const sell = (who, item, sale = {}) =>
    request(app)
      .post(`/api/businesses/${businessId}/transactions`)
      .set("Cookie", who.cookie)
      .send({ paymentMethod: "CASH", items: [{ productId: product.id, quantitySold: 1, ...item }], ...sale });
  const stock = async () => (await prisma.warehouseStock.findFirst({ where: { productId: product.id } })).quantity;
  const saleCount = () => prisma.transaction.count({ where: { businessId } });
  return { owner, staff, businessId, product, sell, stock, saleCount };
}

describe("Selling below cost price", () => {
  test("staff are refused, even with the confirm flag, and never told about cost", async () => {
    const f = await costFixture();

    for (const sale of [{}, { confirmBelowCost: true }]) {
      const res = await f.sell(f.staff, { unitPrice: 59.99 }, sale);
      expect(res.status).toBe(422);
      expect(res.body.errors).toEqual([{ path: "priceTooLow", message: "Rice" }]);
      expect(JSON.stringify(res.body)).not.toMatch(/cost|loss|60/i);
    }
    expect(await f.saleCount()).toBe(0);
    expect(await f.stock()).toBe(500);

    expect((await f.sell(f.staff, { unitPrice: 60 })).status).toBe(201);
  });

  test("owners and admins are warned with the loss, then may confirm the same ticket", async () => {
    const f = await costFixture();
    const admin = await addAndLoginTeamMember(f.owner.cookie, f.businessId, "ADMIN");

    for (const [who, id] of [[f.owner, "7b0f2c1e-3c52-4a53-9a55-0d6b6f0c1a01"], [admin, "7b0f2c1e-3c52-4a53-9a55-0d6b6f0c1a02"]]) {
      const item = { quantitySold: 3, unitPrice: 50 };
      const warned = await f.sell(who, item, { clientRequestId: id });
      expect(warned.status).toBe(422);
      expect(warned.body.errors).toEqual([{ path: "belowCost", message: "Rice", loss: 30 }]);

      const sold = await f.sell(who, item, { clientRequestId: id, confirmBelowCost: true });
      expect(sold.status).toBe(201);
      const replay = await f.sell(who, item, { clientRequestId: id });
      expect(replay.status).toBe(200);
      expect(replay.body.data.id).toBe(sold.body.data.id);
    }
    expect(await f.saleCount()).toBe(2);
    expect(await f.stock()).toBe(494);
  });

  test("staff may charge a set price that is below cost, but nothing lower", async () => {
    const f = await costFixture({ price: 40 });
    expect((await f.sell(f.staff, { unitPrice: 40 })).status).toBe(201);
    expect((await f.sell(f.staff, { unitPrice: 39 })).status).toBe(422);
    expect((await f.sell(f.owner, { unitPrice: 40 })).status).toBe(422);

    const unpriced = await costFixture({ price: 0 });
    expect((await unpriced.sell(unpriced.staff, { unitPrice: 59 })).status).toBe(422);
  });

  test("pack prices are compared whole, so rounding per piece is not a loss", async () => {
    const f = await costFixture({ price: 1000 / 12, costPrice: 1000 / 12 });
    const dozen = (packPrice) => ({ quantitySold: 12, unitPrice: packPrice / 12, unitLabel: "dozen", unitQuantity: 1, packPrice });
    expect((await f.sell(f.owner, dozen(1000))).status).toBe(201);
    expect((await f.sell(f.owner, dozen(990))).body.errors[0].loss).toBe(10);
    // Below cost only through the register's 4-decimal unit price.
    expect((await f.sell(f.staff, { quantitySold: 400, unitPrice: 83.3333 })).status).toBe(201);
  });

  test("one bad line stops the whole sale, and products without a cost are never checked", async () => {
    const f = await costFixture();
    const other = await prisma.product.create({ data: { businessId: f.businessId, name: "Salt", unit: "pcs", price: 10 } });
    const items = [
      { productId: other.id, quantitySold: 1, unitPrice: 1 },
      { productId: f.product.id, quantitySold: 1, unitPrice: 6 },
    ];
    const res = await f.sell(f.staff, {}, { items });
    expect(res.status).toBe(422);
    expect(res.body.errors.map((error) => error.message)).toEqual(["Rice"]);
    expect(await f.saleCount()).toBe(0);

    await prisma.product.update({ where: { id: f.product.id }, data: { costPrice: null } });
    expect((await f.sell(f.staff, { unitPrice: 6 })).status).toBe(201);
  });

  test("the price change report marks how far each line was below cost", async () => {
    const f = await costFixture();
    await f.sell(f.owner, { quantitySold: 2, unitPrice: 50 }, { confirmBelowCost: true });
    await f.sell(f.staff, { unitPrice: 80 });

    const res = await request(app).get(`/api/businesses/${f.businessId}/reports/price-changes`).set("Cookie", f.owner.cookie);
    expect(res.body.data.changes.map((change) => change.costLoss)).toEqual([0, 20]);
  });
});
