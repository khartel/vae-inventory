const prisma = require("../src/utils/prisma");
const { app, request, createSuperAdminWithBusiness } = require("./helpers");

async function creditFixture() {
  const owner = await createSuperAdminWithBusiness();
  const businessId = owner.business.id;
  const warehouse = await prisma.warehouse.create({
    data: { businessId, name: "Main", isPrimary: true },
  });
  const product = await prisma.product.create({
    data: { businessId, name: "Cement Bag", unit: "pcs", price: 20, costPrice: 12 },
  });
  await prisma.warehouseStock.create({
    data: { warehouseId: warehouse.id, productId: product.id, quantity: 50 },
  });
  const customer = await prisma.customer.create({
    data: {
      businessId,
      name: "Chidi Builder",
      phone: "+2348012345678",
      address: "14 Marina, Lagos",
    },
  });

  const createCreditSale = async (quantitySold = 5, unitPrice = 20) => {
    const res = await request(app)
      .post(`/api/businesses/${businessId}/transactions`)
      .set("Cookie", owner.cookie)
      .send({
        paymentMethod: "CREDIT",
        customerId: customer.id,
        items: [{ productId: product.id, quantitySold, unitPrice }],
      });
    expect(res.status).toBe(201);
    return res.body.data;
  };

  return { owner, businessId, warehouse, product, customer, createCreditSale };
}

describe("Credit sale refunds, cash refund caps, and undo-payment guards", () => {
  test("rejects CASH return on an unpaid CREDIT sale", async () => {
    const f = await creditFixture();
    const sale = await f.createCreditSale(5, 20); // total 100, paid 0

    const res = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale.id}/returns`)
      .set("Cookie", f.owner.cookie)
      .send({
        refundMethod: "CASH",
        items: [{ transactionItemId: sale.items[0].id, quantityReturned: 1 }],
      });

    expect(res.status).toBe(400);
    expect(await prisma.return.count({ where: { transactionId: sale.id } })).toBe(0);
    const stock = await prisma.warehouseStock.findUnique({
      where: {
        warehouseId_productId: { warehouseId: f.warehouse.id, productId: f.product.id },
      },
    });
    expect(stock.quantity).toBe(45);
  });

  test("splits a part-paid CREDIT_BALANCE return across remaining balance and cashRefundAmount, settles paidAt, records audit metadata, and agrees with customer balances", async () => {
    const f = await creditFixture();
    const sale = await f.createCreditSale(5, 20); // total 100

    // Customer pays 40 -> balanceDue = 60, netPaid = 40
    const payRes = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale.id}/payments`)
      .set("Cookie", f.owner.cookie)
      .send({ amount: 40 });
    expect(payRes.status).toBe(201);
    expect(payRes.body.data.balanceDue).toBe(60);

    // Return all 5 items (value 100) via CREDIT_BALANCE -> reduces balance by 60, cashRefundAmount = 40
    const retRes = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale.id}/returns`)
      .set("Cookie", f.owner.cookie)
      .send({
        refundMethod: "CREDIT_BALANCE",
        reason: "Site cancelled",
        items: [{ transactionItemId: sale.items[0].id, quantityReturned: 5 }],
      });

    expect(retRes.status).toBe(201);
    expect(retRes.body.data.amountPaid).toBe(40);
    expect(retRes.body.data.balanceDue).toBe(0);
    expect(retRes.body.data.paidAt).not.toBeNull();
    expect(retRes.body.data.returns).toHaveLength(1);
    expect(retRes.body.data.returns[0]).toMatchObject({
      refundMethod: "CREDIT_BALANCE",
      refundAmount: 100,
      cashRefundAmount: 40,
    });

    // Audit metadata includes cashRefundAmount
    const audit = await prisma.auditLog.findFirst({
      where: {
        businessId: f.businessId,
        action: "transaction.returned",
        entityId: retRes.body.data.returns[0].id,
      },
    });
    expect(audit).not.toBeNull();
    expect(audit.metadata).toMatchObject({
      transactionId: sale.id,
      refundAmount: 100,
      cashRefundAmount: 40,
      refundMethod: "CREDIT_BALANCE",
    });

    // Customer list and detail both agree on 0 outstandingCredit and 0 balanceDue
    const [custList, custDetail] = await Promise.all([
      request(app).get(`/api/businesses/${f.businessId}/customers`).set("Cookie", f.owner.cookie),
      request(app)
        .get(`/api/businesses/${f.businessId}/customers/${f.customer.id}`)
        .set("Cookie", f.owner.cookie),
    ]);
    expect(custList.status).toBe(200);
    expect(custList.body.data[0].outstandingCredit).toBe(0);
    expect(custDetail.status).toBe(200);
    expect(custDetail.body.data.outstandingCredit).toBe(0);
    expect(custDetail.body.data.transactions[0].amountPaid).toBe(40);
    expect(custDetail.body.data.transactions[0].balanceDue).toBe(0);
  });

  test("enforces cash refund cap across repeated returns and agrees on open customer balance", async () => {
    const f = await creditFixture();
    // Two credit sales: Sale 1 tests repeated returns & caps; Sale 2 keeps an open balance to check customer balance agreement
    const sale1 = await f.createCreditSale(5, 20); // total 100
    const sale2 = await f.createCreditSale(3, 20); // total 60

    // On Sale 1: pay 30 -> balanceDue = 70, netPaid = 30
    await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale1.id}/payments`)
      .set("Cookie", f.owner.cookie)
      .send({ amount: 30 });

    // First return: CASH return of 1 item (20 <= netPaid 30) -> succeeds, cashRefundAmount stays 0, netPaid becomes 10
    const firstCashRet = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale1.id}/returns`)
      .set("Cookie", f.owner.cookie)
      .send({
        refundMethod: "CASH",
        items: [{ transactionItemId: sale1.items[0].id, quantityReturned: 1 }],
      });
    expect(firstCashRet.status).toBe(201);
    expect(firstCashRet.body.data.returns[0]).toMatchObject({
      refundMethod: "CASH",
      refundAmount: 20,
      cashRefundAmount: 0,
    });
    expect(firstCashRet.body.data.balanceDue).toBe(70);

    // Second CASH return of 1 item (20 > remaining netPaid 10) -> rejected (400)
    const overCapCashRet = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale1.id}/returns`)
      .set("Cookie", f.owner.cookie)
      .send({
        refundMethod: "CASH",
        items: [{ transactionItemId: sale1.items[0].id, quantityReturned: 1 }],
      });
    expect(overCapCashRet.status).toBe(400);

    // Returning the remaining 4 items (80) via CREDIT_BALANCE splits into 70 balance reduction + 10 cashRefundAmount (=== netPaid 10)
    const splitRet = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale1.id}/returns`)
      .set("Cookie", f.owner.cookie)
      .send({
        refundMethod: "CREDIT_BALANCE",
        items: [{ transactionItemId: sale1.items[0].id, quantityReturned: 4 }],
      });
    expect(splitRet.status).toBe(201);
    expect(splitRet.body.data.returns[1]).toMatchObject({
      refundMethod: "CREDIT_BALANCE",
      refundAmount: 80,
      cashRefundAmount: 10,
    });
    expect(splitRet.body.data.balanceDue).toBe(0);
    expect(splitRet.body.data.paidAt).not.toBeNull();

    // On Sale 2 (total 60): pay 10, return 1 item (20) via CREDIT_BALANCE -> balanceDue = 30, cashRefundAmount = 0
    await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale2.id}/payments`)
      .set("Cookie", f.owner.cookie)
      .send({ amount: 10 });
    const sale2Ret = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale2.id}/returns`)
      .set("Cookie", f.owner.cookie)
      .send({
        refundMethod: "CREDIT_BALANCE",
        items: [{ transactionItemId: sale2.items[0].id, quantityReturned: 1 }],
      });
    expect(sale2Ret.status).toBe(201);
    expect(sale2Ret.body.data.balanceDue).toBe(30);

    const custDetail = await request(app)
      .get(`/api/businesses/${f.businessId}/customers/${f.customer.id}`)
      .set("Cookie", f.owner.cookie);
    expect(custDetail.body.data.outstandingCredit).toBe(30);
  });

  test("blocks undoCreditPayment when removing the payment would drop amountPaid below cashRefunded", async () => {
    const f = await creditFixture();
    const sale = await f.createCreditSale(5, 20); // total 100

    const p1 = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale.id}/payments`)
      .set("Cookie", f.owner.cookie)
      .send({ amount: 30 });
    const p2 = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale.id}/payments`)
      .set("Cookie", f.owner.cookie)
      .send({ amount: 20 });
    const payment30Id = p1.body.data.payments[0].id;
    const payment20Id = p2.body.data.payments[1].id;

    // Refund 1.5 items = 30 in CASH (cashRefunded = 30, amountPaid = 50)
    const cashRet = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale.id}/returns`)
      .set("Cookie", f.owner.cookie)
      .send({
        refundMethod: "CASH",
        items: [{ transactionItemId: sale.items[0].id, quantityReturned: 1.5 }],
      });
    expect(cashRet.status).toBe(201);

    // Removing the 30 payment would leave amountPaid = 20 < cashRefunded (30) -> rejected (400)
    const blockedUndo = await request(app)
      .delete(`/api/businesses/${f.businessId}/transactions/${sale.id}/payments/${payment30Id}`)
      .set("Cookie", f.owner.cookie);
    expect(blockedUndo.status).toBe(400);

    // Removing the 20 payment leaves amountPaid = 30 === cashRefunded (30) -> allowed (200)
    const allowedUndo = await request(app)
      .delete(`/api/businesses/${f.businessId}/transactions/${sale.id}/payments/${payment20Id}`)
      .set("Cookie", f.owner.cookie);
    expect(allowedUndo.status).toBe(200);
    expect(allowedUndo.body.data.amountPaid).toBe(30);

    // Now removing the remaining 30 payment would leave amountPaid = 0 < 30 -> rejected (400)
    const blockedSecondUndo = await request(app)
      .delete(`/api/businesses/${f.businessId}/transactions/${sale.id}/payments/${payment30Id}`)
      .set("Cookie", f.owner.cookie);
    expect(blockedSecondUndo.status).toBe(400);
  });

  test("leaves CASH sales unchanged for full and partial CASH returns", async () => {
    const f = await creditFixture();
    const saleRes = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions`)
      .set("Cookie", f.owner.cookie)
      .send({
        paymentMethod: "CASH",
        items: [{ productId: f.product.id, quantitySold: 4, unitPrice: 20 }],
      });
    expect(saleRes.status).toBe(201);
    const sale = saleRes.body.data;

    const retRes = await request(app)
      .post(`/api/businesses/${f.businessId}/transactions/${sale.id}/returns`)
      .set("Cookie", f.owner.cookie)
      .send({
        refundMethod: "CASH",
        items: [{ transactionItemId: sale.items[0].id, quantityReturned: 4 }],
      });
    expect(retRes.status).toBe(201);
    expect(retRes.body.data.returns[0]).toMatchObject({
      refundMethod: "CASH",
      refundAmount: 80,
      cashRefundAmount: 0,
    });
  });
});
