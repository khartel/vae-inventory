const { randomUUID } = require("node:crypto");
const prisma = require("../src/utils/prisma");
const {
  app,
  request,
  createSuperAdminWithBusiness,
  addAndLoginTeamMember,
} = require("./helpers");

async function blockedRace(lockRow, operations) {
  let release;
  let ready;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    ready = resolve;
  });
  const blocker = prisma.$transaction(
    async (tx) => {
      await lockRow(tx);
      const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
      ready(pid);
      await gate;
    },
    { timeout: 10000 }
  );
  const pid = await Promise.race([started, blocker]);
  const pending = operations.map((operation) => operation().then((result) => result));
  try {
    const deadline = Date.now() + 3000;
    let blocked = 0;
    while (Date.now() < deadline) {
      const [row] = await prisma.$queryRaw`
        WITH RECURSIVE waiting AS (
          SELECT pid FROM pg_stat_activity WHERE pid = ${pid}
          UNION
          SELECT a.pid FROM pg_stat_activity a
          JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
          WHERE a.datname = current_database()
        )
        SELECT (COUNT(*) - 1)::int AS count FROM waiting
      `;
      blocked = row.count;
      if (blocked >= operations.length) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(blocked).toBeGreaterThanOrEqual(operations.length);
  } finally {
    release();
    await Promise.allSettled([blocker, ...pending]);
    await blocker;
  }
  return Promise.all(pending);
}

describe("Idempotent sales creation", () => {
  test("replays same clientRequestId + payload as 200 without second deduction, preserves cost visibility, and never exposes requestHash", async () => {
    const owner = await createSuperAdminWithBusiness();
    const businessId = owner.business.id;
    const employee = await addAndLoginTeamMember(owner.cookie, businessId, "EMPLOYEE");

    const warehouse = await prisma.warehouse.create({
      data: { businessId, name: "Main", isPrimary: true },
    });
    const product = await prisma.product.create({
      data: { businessId, name: "Soap", unit: "pcs", price: 50, costPrice: 30 },
    });
    await prisma.warehouseStock.create({
      data: { warehouseId: warehouse.id, productId: product.id, quantity: 2 },
    });
    const customer = await prisma.customer.create({
      data: {
        businessId,
        name: "Regular Buyer",
        phone: "+2348012345678",
        address: "Lagos",
      },
    });

    // Employee records a sale consuming all 2 units of stock
    const empReqId = randomUUID();
    const empPayload = {
      clientRequestId: empReqId,
      paymentMethod: "CASH",
      customerName: "Regular Buyer",
      items: [{ productId: product.id, quantitySold: 2, unitPrice: 50 }],
    };

    const firstEmp = await request(app)
      .post(`/api/businesses/${businessId}/transactions`)
      .set("Cookie", employee.cookie)
      .send(empPayload);
    expect(firstEmp.status).toBe(201);
    expect(firstEmp.body.data.items[0]).not.toHaveProperty("costPrice");
    expect(firstEmp.body.data).not.toHaveProperty("requestHash");

    // Replaying when stock is now 0 still succeeds with 200 (checked before stock validation)
    // and keeps costPrice hidden for the employee
    const replayEmp = await request(app)
      .post(`/api/businesses/${businessId}/transactions`)
      .set("Cookie", employee.cookie)
      .send(empPayload);
    expect(replayEmp.status).toBe(200);
    expect(replayEmp.body.data.id).toBe(firstEmp.body.data.id);
    expect(replayEmp.body.data.items[0]).not.toHaveProperty("costPrice");
    expect(replayEmp.body.data).not.toHaveProperty("requestHash");

    const stockAfterEmp = await prisma.warehouseStock.findUnique({
      where: { warehouseId_productId: { warehouseId: warehouse.id, productId: product.id } },
    });
    expect(stockAfterEmp.quantity).toBe(0);

    // Owner records and replays an idempotent sale: costPrice remains visible on both 201 and 200
    await prisma.warehouseStock.update({
      where: { warehouseId_productId: { warehouseId: warehouse.id, productId: product.id } },
      data: { quantity: 5 },
    });
    const ownerReqId = randomUUID();
    const ownerPayload = {
      clientRequestId: ownerReqId,
      paymentMethod: "CASH",
      items: [{ productId: product.id, quantitySold: 1, unitPrice: 50 }],
    };
    const firstOwner = await request(app)
      .post(`/api/businesses/${businessId}/transactions`)
      .set("Cookie", owner.cookie)
      .send(ownerPayload);
    expect(firstOwner.status).toBe(201);
    expect(firstOwner.body.data.items[0].costPrice).toBe(30);
    expect(firstOwner.body.data).not.toHaveProperty("requestHash");

    const replayOwner = await request(app)
      .post(`/api/businesses/${businessId}/transactions`)
      .set("Cookie", owner.cookie)
      .send(ownerPayload);
    expect(replayOwner.status).toBe(200);
    expect(replayOwner.body.data.id).toBe(firstOwner.body.data.id);
    expect(replayOwner.body.data.items[0].costPrice).toBe(30);
    expect(replayOwner.body.data).not.toHaveProperty("requestHash");

    // Verify requestHash is never exposed across list, detail, summary, daily/employee reports, or customer detail
    const [listRes, detailRes, summaryRes, dailyRes, empReportRes, custDetailRes] =
      await Promise.all([
        request(app).get(`/api/businesses/${businessId}/transactions`).set("Cookie", owner.cookie),
        request(app)
          .get(`/api/businesses/${businessId}/transactions/${firstEmp.body.data.id}`)
          .set("Cookie", owner.cookie),
        request(app)
          .get(`/api/businesses/${businessId}/transactions/summary`)
          .set("Cookie", owner.cookie),
        request(app)
          .get(`/api/businesses/${businessId}/reports/daily`)
          .set("Cookie", owner.cookie),
        request(app)
          .get(`/api/businesses/${businessId}/reports/employees`)
          .set("Cookie", owner.cookie),
        request(app)
          .get(`/api/businesses/${businessId}/customers/${customer.id}`)
          .set("Cookie", owner.cookie),
      ]);

    expect(JSON.stringify(listRes.body)).not.toContain("requestHash");
    expect(JSON.stringify(detailRes.body)).not.toContain("requestHash");
    expect(JSON.stringify(summaryRes.body)).not.toContain("requestHash");
    expect(JSON.stringify(dailyRes.body)).not.toContain("requestHash");
    expect(JSON.stringify(empReportRes.body)).not.toContain("requestHash");
    expect(JSON.stringify(custDetailRes.body)).not.toContain("requestHash");
  });

  test("handles concurrent duplicate requests cleanly, including when stock covers only one sale", async () => {
    const owner = await createSuperAdminWithBusiness();
    const businessId = owner.business.id;

    const warehouse = await prisma.warehouse.create({
      data: { businessId, name: "Main", isPrimary: true },
    });
    const product = await prisma.product.create({
      data: { businessId, name: "Rice", unit: "pcs", price: 100 },
    });
    await prisma.warehouseStock.create({
      data: { warehouseId: warehouse.id, productId: product.id, quantity: 3 },
    });

    const lockStock = (tx) => tx.$queryRaw`
      SELECT id FROM "WarehouseStock"
      WHERE "warehouseId" = ${warehouse.id} AND "productId" = ${product.id}
      FOR UPDATE
    `;

    // Case 1: Stock (3) covers ONLY ONE sale of 3; loser hits "insufficient stock" after winner commits and replays
    const singleCoverId = randomUUID();
    const singlePayload = {
      clientRequestId: singleCoverId,
      paymentMethod: "CASH",
      items: [{ productId: product.id, quantitySold: 3, unitPrice: 100 }],
    };

    const [res1, res2] = await blockedRace(lockStock, [
      () =>
        request(app)
          .post(`/api/businesses/${businessId}/transactions`)
          .set("Cookie", owner.cookie)
          .send(singlePayload),
      () =>
        request(app)
          .post(`/api/businesses/${businessId}/transactions`)
          .set("Cookie", owner.cookie)
          .send(singlePayload),
    ]);

    expect([res1.status, res2.status].sort()).toEqual([200, 201]);
    expect(res1.body.data.id).toBe(res2.body.data.id);
    expect(await prisma.transaction.count({ where: { businessId } })).toBe(1);
    expect(
      (
        await prisma.warehouseStock.findUnique({
          where: { warehouseId_productId: { warehouseId: warehouse.id, productId: product.id } },
        })
      ).quantity
    ).toBe(0);

    // Case 2: Stock (10) covers both; loser hits unique constraint and replays without second deduction
    await prisma.warehouseStock.update({
      where: { warehouseId_productId: { warehouseId: warehouse.id, productId: product.id } },
      data: { quantity: 10 },
    });
    const multiCoverId = randomUUID();
    const multiPayload = {
      clientRequestId: multiCoverId,
      paymentMethod: "CASH",
      items: [{ productId: product.id, quantitySold: 3, unitPrice: 100 }],
    };

    const [res3, res4] = await blockedRace(lockStock, [
      () =>
        request(app)
          .post(`/api/businesses/${businessId}/transactions`)
          .set("Cookie", owner.cookie)
          .send(multiPayload),
      () =>
        request(app)
          .post(`/api/businesses/${businessId}/transactions`)
          .set("Cookie", owner.cookie)
          .send(multiPayload),
    ]);

    expect([res3.status, res4.status].sort()).toEqual([200, 201]);
    expect(res3.body.data.id).toBe(res4.body.data.id);
    expect(await prisma.transaction.count({ where: { businessId } })).toBe(2);
    expect(
      (
        await prisma.warehouseStock.findUnique({
          where: { warehouseId_productId: { warehouseId: warehouse.id, productId: product.id } },
        })
      ).quantity
    ).toBe(7);
  });

  test("rejects changed payload (or different performer) with 409, allows reuse across businesses, and preserves no-id sales", async () => {
    const ownerA = await createSuperAdminWithBusiness();
    const ownerB = await createSuperAdminWithBusiness();
    const staffA = await addAndLoginTeamMember(ownerA.cookie, ownerA.business.id, "EMPLOYEE");

    const whA = await prisma.warehouse.create({
      data: { businessId: ownerA.business.id, name: "Main A", isPrimary: true },
    });
    const prodA = await prisma.product.create({
      data: { businessId: ownerA.business.id, name: "Sugar", unit: "pcs", price: 40 },
    });
    await prisma.warehouseStock.create({
      data: { warehouseId: whA.id, productId: prodA.id, quantity: 20 },
    });

    const whB = await prisma.warehouse.create({
      data: { businessId: ownerB.business.id, name: "Main B", isPrimary: true },
    });
    const prodB = await prisma.product.create({
      data: { businessId: ownerB.business.id, name: "Sugar B", unit: "pcs", price: 40 },
    });
    await prisma.warehouseStock.create({
      data: { warehouseId: whB.id, productId: prodB.id, quantity: 20 },
    });

    const sharedId = randomUUID();
    const saleA = await request(app)
      .post(`/api/businesses/${ownerA.business.id}/transactions`)
      .set("Cookie", ownerA.cookie)
      .send({
        clientRequestId: sharedId,
        paymentMethod: "CASH",
        items: [{ productId: prodA.id, quantitySold: 2, unitPrice: 40 }],
      });
    expect(saleA.status).toBe(201);

    // Same clientRequestId + different quantity -> 409 with exact contract message
    const conflictPayload = await request(app)
      .post(`/api/businesses/${ownerA.business.id}/transactions`)
      .set("Cookie", ownerA.cookie)
      .send({
        clientRequestId: sharedId,
        paymentMethod: "CASH",
        items: [{ productId: prodA.id, quantitySold: 3, unitPrice: 40 }],
      });
    expect(conflictPayload.status).toBe(409);
    expect(conflictPayload.body.message).toBe(
      "This sale was already recorded with different details. Check recent sales before trying again."
    );

    // Same clientRequestId + different performedById -> 409 with exact contract message
    const conflictPerformer = await request(app)
      .post(`/api/businesses/${ownerA.business.id}/transactions`)
      .set("Cookie", staffA.cookie)
      .send({
        clientRequestId: sharedId,
        paymentMethod: "CASH",
        items: [{ productId: prodA.id, quantitySold: 2, unitPrice: 40 }],
      });
    expect(conflictPerformer.status).toBe(409);
    expect(conflictPerformer.body.message).toBe(
      "This sale was already recorded with different details. Check recent sales before trying again."
    );

    // Another business can reuse the exact same clientRequestId independently
    const saleB = await request(app)
      .post(`/api/businesses/${ownerB.business.id}/transactions`)
      .set("Cookie", ownerB.cookie)
      .send({
        clientRequestId: sharedId,
        paymentMethod: "CASH",
        items: [{ productId: prodB.id, quantitySold: 2, unitPrice: 40 }],
      });
    expect(saleB.status).toBe(201);
    expect(saleB.body.data.id).not.toBe(saleA.body.data.id);

    // Requests without clientRequestId behave as before (two distinct 201 sales)
    const noId1 = await request(app)
      .post(`/api/businesses/${ownerA.business.id}/transactions`)
      .set("Cookie", ownerA.cookie)
      .send({
        paymentMethod: "CASH",
        items: [{ productId: prodA.id, quantitySold: 1, unitPrice: 40 }],
      });
    const noId2 = await request(app)
      .post(`/api/businesses/${ownerA.business.id}/transactions`)
      .set("Cookie", ownerA.cookie)
      .send({
        paymentMethod: "CASH",
        items: [{ productId: prodA.id, quantitySold: 1, unitPrice: 40 }],
      });
    expect(noId1.status).toBe(201);
    expect(noId2.status).toBe(201);
    expect(noId1.body.data.id).not.toBe(noId2.body.data.id);
  });
});
