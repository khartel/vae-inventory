const { generate } = require("otplib");
const prisma = require("../src/utils/prisma");
const { getTransactionSummary } = require("../src/services/transaction.service");
const { resolveBusinessTimezone } = require("../src/utils/businessTime");
const {
  app,
  request,
  createSuperAdminWithBusiness,
  addAndLoginTeamMember,
} = require("./helpers");

describe("Business timezone contract and timezone-aware reporting", () => {
  test("resolves timezone from stored override, single-zone country (including legacy .timeZones), or UTC fallback", () => {
    expect(resolveBusinessTimezone({ timezone: null, country: "Nigeria" })).toBe("Africa/Lagos");
    expect(resolveBusinessTimezone({ timezone: null, country: "Ghana" })).toBe("Africa/Accra");
    expect(resolveBusinessTimezone({ timezone: null, country: "United States" })).toBe("UTC");
    expect(
      resolveBusinessTimezone({ timezone: "America/New_York", country: "United States" })
    ).toBe("America/New_York");
    expect(resolveBusinessTimezone({ timezone: null, country: "Atlantis" })).toBe("UTC");

    // Verify legacy Intl.Locale.prototype.timeZones property fallback when getTimeZones() is absent.
    const OriginalLocale = Intl.Locale;
    Intl.Locale = function MockLocale(tag) {
      return {
        tag,
        timeZones: tag === "und-NG" ? ["Africa/Lagos"] : ["America/New_York", "America/Chicago"],
      };
    };
    try {
      expect(resolveBusinessTimezone({ timezone: null, country: "Nigeria" })).toBe("Africa/Lagos");
      expect(resolveBusinessTimezone({ timezone: null, country: "US" })).toBe("UTC");
    } finally {
      Intl.Locale = OriginalLocale;
    }
  });

  test("returns resolved non-null timezone on business CRUD and login / 2FA / me, and rejects invalid timezones with 400", async () => {
    const owner = await createSuperAdminWithBusiness();
    expect(owner.business.timezone).toBe("Africa/Lagos");

    // Multi-zone country defaults to UTC when timezone is omitted, and uses explicit timezone when given
    const usDefault = await request(app)
      .post("/api/businesses")
      .set("Cookie", owner.cookie)
      .send({
        name: "US Default Biz",
        phone: "+12025550111",
        country: "United States",
        location: "New York",
      });
    expect(usDefault.status).toBe(201);
    expect(usDefault.body.data.timezone).toBe("UTC");

    // Reject invalid timezones on create and update with 400
    for (const badTimezone of ["Mars/Olympus", "", "+01:00", "UTC+1"]) {
      const badCreate = await request(app)
        .post("/api/businesses")
        .set("Cookie", owner.cookie)
        .send({
          name: "Bad TZ Biz",
          phone: "+12025550112",
          country: "United States",
          location: "NYC",
          timezone: badTimezone,
        });
      expect(badCreate.status).toBe(400);

      const badPatch = await request(app)
        .patch(`/api/businesses/${usDefault.body.data.id}`)
        .set("Cookie", owner.cookie)
        .send({ timezone: badTimezone });
      expect(badPatch.status).toBe(400);
    }

    // PATCH valid timezone updates and returns it
    const patched = await request(app)
      .patch(`/api/businesses/${usDefault.body.data.id}`)
      .set("Cookie", owner.cookie)
      .send({ timezone: "America/New_York" });
    expect(patched.status).toBe(200);
    expect(patched.body.data.timezone).toBe("America/New_York");

    // List and detail return resolved non-null timezones
    const listRes = await request(app).get("/api/businesses").set("Cookie", owner.cookie);
    expect(listRes.status).toBe(200);
    const byId = Object.fromEntries(listRes.body.data.map((b) => [b.id, b.timezone]));
    expect(byId[owner.business.id]).toBe("Africa/Lagos");
    expect(byId[usDefault.body.data.id]).toBe("America/New_York");

    const detailRes = await request(app)
      .get(`/api/businesses/${owner.business.id}`)
      .set("Cookie", owner.cookie);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.timezone).toBe("Africa/Lagos");

    // Login and /auth/me for both owner and staff include resolved timezone
    const staff = await addAndLoginTeamMember(owner.cookie, owner.business.id, "EMPLOYEE");
    expect(staff.user.businesses[0].timezone).toBe("Africa/Lagos");

    const ownerLogin = await request(app)
      .post("/api/auth/login")
      .send({ username: owner.user.username, password: "password123" });
    expect(ownerLogin.status).toBe(200);
    expect(
      ownerLogin.body.data.user.businesses.every(
        (b) => typeof b.timezone === "string" && b.timezone.length > 0
      )
    ).toBe(true);

    const ownerMe = await request(app).get("/api/auth/me").set("Cookie", owner.cookie);
    expect(ownerMe.status).toBe(200);
    expect(
      ownerMe.body.data.businesses.find((b) => b.id === owner.business.id).timezone
    ).toBe("Africa/Lagos");

    // Enable 2FA and verify /api/auth/login/2fa also returns resolved timezones
    const setup2fa = await request(app).post("/api/auth/2fa/setup").set("Cookie", owner.cookie);
    expect(setup2fa.status).toBe(200);
    const setupCode = await generate({ secret: setup2fa.body.data.secret });
    const enable2fa = await request(app)
      .post("/api/auth/2fa/verify")
      .set("Cookie", owner.cookie)
      .send({ code: setupCode });
    expect(enable2fa.status).toBe(200);

    const step1 = await request(app)
      .post("/api/auth/login")
      .send({ username: owner.user.username, password: "password123" });
    expect(step1.body.data.requires2FA).toBe(true);
    const loginCode = await generate({ secret: setup2fa.body.data.secret });
    const step2 = await request(app)
      .post("/api/auth/login/2fa")
      .send({ tempToken: step1.body.data.tempToken, code: loginCode });
    expect(step2.status).toBe(200);
    expect(
      step2.body.data.user.businesses.find((b) => b.id === owner.business.id).timezone
    ).toBe("Africa/Lagos");
  });

  test("Lagos 00:30 sale (23:30Z previous UTC day) lands on the right day across daily, weekly, monthly, summary, transaction, and stock movement filters", async () => {
    const owner = await createSuperAdminWithBusiness({
      business: { country: "Nigeria", location: "Lagos" },
    });
    const businessId = owner.business.id;
    expect(owner.business.timezone).toBe("Africa/Lagos");

    const warehouse = await prisma.warehouse.create({
      data: { businessId, name: "Lagos Main", isPrimary: true },
    });
    const product = await prisma.product.create({
      data: { businessId, name: "Garri Bag", unit: "pcs", price: 150, costPrice: 100 },
    });

    // 2026-12-22T23:30:00.000Z is Wednesday 2026-12-23 00:30:00 in Africa/Lagos (UTC+1)
    const lagos0030 = new Date("2026-12-22T23:30:00.000Z");

    await prisma.transaction.create({
      data: {
        businessId,
        warehouseId: warehouse.id,
        performedById: owner.user.id,
        paymentMethod: "CASH",
        totalAmount: 300,
        customerName: "Night Buyer",
        createdAt: lagos0030,
        items: {
          create: [
            {
              productId: product.id,
              quantitySold: 2,
              unitPrice: 150,
              costPrice: 100,
              subtotal: 300,
            },
          ],
        },
      },
    });

    await prisma.stockMovement.create({
      data: {
        businessId,
        toWarehouseId: warehouse.id,
        productId: product.id,
        quantity: 20,
        type: "RESTOCK",
        status: "COMPLETED",
        movedById: owner.user.id,
        createdAt: lagos0030,
      },
    });

    // 1. Daily report
    const dailyPrev = await request(app)
      .get(`/api/businesses/${businessId}/reports/daily?date=2026-12-22`)
      .set("Cookie", owner.cookie);
    expect(dailyPrev.status).toBe(200);
    expect(dailyPrev.body.data.date).toBe("2026-12-22");
    expect(dailyPrev.body.data.summary.totalTransactions).toBe(0);

    const dailyLagos = await request(app)
      .get(`/api/businesses/${businessId}/reports/daily?date=2026-12-23`)
      .set("Cookie", owner.cookie);
    expect(dailyLagos.status).toBe(200);
    expect(dailyLagos.body.data.date).toBe("2026-12-23");
    expect(dailyLagos.body.data.summary.totalTransactions).toBe(1);
    expect(dailyLagos.body.data.summary.totalAmount).toBe(300);

    // 2. Weekly report (week of Mon 2026-12-21 .. Sun 2026-12-27)
    const weekly = await request(app)
      .get(`/api/businesses/${businessId}/reports/weekly?date=2026-12-23`)
      .set("Cookie", owner.cookie);
    expect(weekly.status).toBe(200);
    expect(weekly.body.data.weekStart).toBe("2026-12-21");
    expect(weekly.body.data.weekEnd).toBe("2026-12-27");
    expect(weekly.body.data.summary.totalTransactions).toBe(1);
    const tueBucket = weekly.body.data.dailyBreakdown.find((d) => d.date === "2026-12-22");
    const wedBucket = weekly.body.data.dailyBreakdown.find((d) => d.date === "2026-12-23");
    expect(tueBucket.transactionCount).toBe(0);
    expect(wedBucket.transactionCount).toBe(1);
    expect(wedBucket.dayName).toBe("Wednesday");
    expect(wedBucket.totalAmount).toBe(300);

    // 3. Monthly report (year & month passed as query strings)
    const monthly = await request(app)
      .get(`/api/businesses/${businessId}/reports/monthly?year=2026&month=12`)
      .set("Cookie", owner.cookie);
    expect(monthly.status).toBe(200);
    expect(monthly.body.data.month).toBe("December 2026");
    expect(monthly.body.data.monthStart).toBe("2026-12-01");
    expect(monthly.body.data.monthEnd).toBe("2026-12-31");
    const monthlyTue = monthly.body.data.dailyBreakdown.find((d) => d.date === "2026-12-22");
    const monthlyWed = monthly.body.data.dailyBreakdown.find((d) => d.date === "2026-12-23");
    expect(monthlyTue.transactionCount).toBe(0);
    expect(monthlyWed.transactionCount).toBe(1);
    expect(monthlyWed.dayName).toBe("Wed");

    // 4. Employee and Product reports
    const empReport = await request(app)
      .get(`/api/businesses/${businessId}/reports/employees?startDate=2026-12-23&endDate=2026-12-23`)
      .set("Cookie", owner.cookie);
    expect(empReport.status).toBe(200);
    expect(empReport.body.data.startDate).toBe("2026-12-23");
    expect(empReport.body.data.endDate).toBe("2026-12-23");
    expect(empReport.body.data.employees[0].summary.transactionCount).toBe(1);

    const prodReport = await request(app)
      .get(`/api/businesses/${businessId}/reports/products?startDate=2026-12-23&endDate=2026-12-23`)
      .set("Cookie", owner.cookie);
    expect(prodReport.status).toBe(200);
    expect(prodReport.body.data.startDate).toBe("2026-12-23");
    expect(prodReport.body.data.totalProducts).toBe(1);

    // 5. Dashboard summary (evaluated at 2026-12-22T23:45:00.000Z -> 00:45 Lagos on Dec 23,
    // and defaults for "today" / current month when Date.now is 23:45Z)
    const summaryOnDec23Lagos = await getTransactionSummary(
      businessId,
      new Date("2026-12-22T23:45:00.000Z")
    );
    expect(summaryOnDec23Lagos.today.transactionCount).toBe(1);
    expect(summaryOnDec23Lagos.today.totalAmount).toBe(300);

    const summaryOnDec22Lagos = await getTransactionSummary(
      businessId,
      new Date("2026-12-22T22:30:00.000Z")
    );
    expect(summaryOnDec22Lagos.today.transactionCount).toBe(0);

    const nowSpy = jest
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-12-22T23:45:00.000Z"));
    try {
      const defaultDaily = await request(app)
        .get(`/api/businesses/${businessId}/reports/daily`)
        .set("Cookie", owner.cookie);
      expect(defaultDaily.status).toBe(200);
      expect(defaultDaily.body.data.date).toBe("2026-12-23");
      expect(defaultDaily.body.data.summary.totalTransactions).toBe(1);

      const defaultSummary = await request(app)
        .get(`/api/businesses/${businessId}/transactions/summary`)
        .set("Cookie", owner.cookie);
      expect(defaultSummary.status).toBe(200);
      expect(defaultSummary.body.data.today.transactionCount).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }

    // 6. Transaction and stock-movement date filters
    const txPrevDay = await request(app)
      .get(`/api/businesses/${businessId}/transactions?startDate=2026-12-22&endDate=2026-12-22`)
      .set("Cookie", owner.cookie);
    expect(txPrevDay.status).toBe(200);
    expect(txPrevDay.body.data.transactions).toHaveLength(0);

    const txLagosDay = await request(app)
      .get(`/api/businesses/${businessId}/transactions?startDate=2026-12-23&endDate=2026-12-23`)
      .set("Cookie", owner.cookie);
    expect(txLagosDay.status).toBe(200);
    expect(txLagosDay.body.data.transactions).toHaveLength(1);

    const movPrevDay = await request(app)
      .get(`/api/businesses/${businessId}/stock/movements?startDate=2026-12-22&endDate=2026-12-22`)
      .set("Cookie", owner.cookie);
    expect(movPrevDay.status).toBe(200);
    expect(movPrevDay.body.data).toHaveLength(0);

    const movLagosDay = await request(app)
      .get(`/api/businesses/${businessId}/stock/movements?startDate=2026-12-23&endDate=2026-12-23`)
      .set("Cookie", owner.cookie);
    expect(movLagosDay.status).toBe(200);
    expect(movLagosDay.body.data).toHaveLength(1);
  });

  test("handles DST day boundaries accurately in America/New_York across spring-forward", async () => {
    const owner = await createSuperAdminWithBusiness({
      business: {
        country: "United States",
        location: "New York",
        timezone: "America/New_York",
      },
    });
    const businessId = owner.business.id;
    expect(owner.business.timezone).toBe("America/New_York");

    const warehouse = await prisma.warehouse.create({
      data: { businessId, name: "NYC Main", isPrimary: true },
    });
    const product = await prisma.product.create({
      data: { businessId, name: "Coffee", unit: "pcs", price: 10 },
    });

    // America/New_York springs forward on Sunday 2026-03-08 (EST UTC-5 -> EDT UTC-4):
    // - 2026-03-08T04:30:00Z = Sat 2026-03-07 23:30 EST (10)
    // - 2026-03-08T05:30:00Z = Sun 2026-03-08 00:30 EST (20)
    // - 2026-03-09T03:30:00Z = Sun 2026-03-08 23:30 EDT (40)
    // - 2026-03-09T04:30:00Z = Mon 2026-03-09 00:30 EDT (80)
    const fixtures = [
      { instant: "2026-03-08T04:30:00.000Z", qty: 1, amount: 10 },
      { instant: "2026-03-08T05:30:00.000Z", qty: 2, amount: 20 },
      { instant: "2026-03-09T03:30:00.000Z", qty: 4, amount: 40 },
      { instant: "2026-03-09T04:30:00.000Z", qty: 8, amount: 80 },
    ];

    for (const f of fixtures) {
      await prisma.transaction.create({
        data: {
          businessId,
          warehouseId: warehouse.id,
          performedById: owner.user.id,
          paymentMethod: "CASH",
          totalAmount: f.amount,
          createdAt: new Date(f.instant),
          items: {
            create: [
              {
                productId: product.id,
                quantitySold: f.qty,
                unitPrice: 10,
                subtotal: f.amount,
              },
            ],
          },
        },
      });
    }

    const mar7 = await request(app)
      .get(`/api/businesses/${businessId}/reports/daily?date=2026-03-07`)
      .set("Cookie", owner.cookie);
    expect(mar7.body.data.summary.totalAmount).toBe(10);

    const mar8 = await request(app)
      .get(`/api/businesses/${businessId}/reports/daily?date=2026-03-08`)
      .set("Cookie", owner.cookie);
    expect(mar8.body.data.summary.totalAmount).toBe(60);
    expect(mar8.body.data.summary.totalTransactions).toBe(2);

    const mar9 = await request(app)
      .get(`/api/businesses/${businessId}/reports/daily?date=2026-03-09`)
      .set("Cookie", owner.cookie);
    expect(mar9.body.data.summary.totalAmount).toBe(80);

    const monthly = await request(app)
      .get(`/api/businesses/${businessId}/reports/monthly?year=2026&month=3`)
      .set("Cookie", owner.cookie);
    expect(monthly.status).toBe(200);
    expect(monthly.body.data.dailyBreakdown).toHaveLength(31);
    const byDate = Object.fromEntries(
      monthly.body.data.dailyBreakdown.map((d) => [d.date, d.totalAmount])
    );
    expect(byDate["2026-03-07"]).toBe(10);
    expect(byDate["2026-03-08"]).toBe(60);
    expect(byDate["2026-03-09"]).toBe(80);
  });
});
