const jwt = require("jsonwebtoken");
const { generateToken, generateShortLivedToken } = require("../src/utils/jwt.utils");
const { app, request } = require("./helpers");

describe("Rate limiting (user:<id> vs IP buckets, middleware ordering, and JSON 429 contract)", () => {
  test("gives two authenticated users on one IP separate buckets (via cookie or bearer) while forged/non-session tokens share the IP bucket", async () => {
    const testApp = app.createApp({
      general: { windowMs: 60 * 1000, userMax: 3, ipMax: 2 },
    });

    const userAToken = generateToken({
      id: "11111111-1111-4111-8111-111111111111",
      role: "SUPERADMIN",
      tokenVersion: 0,
      tokenType: "session",
    });
    const userBToken = generateToken({
      id: "22222222-2222-4222-8222-222222222222",
      role: "SUPERADMIN",
      tokenVersion: 0,
      tokenType: "session",
    });

    const sharedIp = "203.0.113.42";

    // User A (cookie auth) gets 3 allowed requests, 4th is 429 JSON
    for (let i = 0; i < 3; i += 1) {
      const res = await request(testApp)
        .get("/api/health")
        .set("X-Forwarded-For", sharedIp)
        .set("Cookie", `token=${userAToken}`);
      expect(res.status).toBe(200);
    }
    const userABlocked = await request(testApp)
      .get("/api/health")
      .set("X-Forwarded-For", sharedIp)
      .set("Origin", "http://localhost:5173")
      .set("Cookie", `token=${userAToken}`);
    expect(userABlocked.status).toBe(429);
    expect(userABlocked.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(userABlocked.body).toEqual({
      success: false,
      message: "Too many requests, please try again later.",
      errors: null,
    });

    // User B on the exact same IP still has their own full 3-request bucket
    for (let i = 0; i < 3; i += 1) {
      const res = await request(testApp)
        .get("/api/health")
        .set("X-Forwarded-For", sharedIp)
        .set("Authorization", `Bearer ${userBToken}`);
      expect(res.status).toBe(200);
    }
    const userBBlocked = await request(testApp)
      .get("/api/health")
      .set("X-Forwarded-For", sharedIp)
      .set("Authorization", `Bearer ${userBToken}`);
    expect(userBBlocked.status).toBe(429);
    expect(userBBlocked.body).toEqual({
      success: false,
      message: "Too many requests, please try again later.",
      errors: null,
    });

    // Forged JWT claiming User C's id and non-session purpose tokens fall back to the IP bucket (ipMax: 2)
    const forgedToken = jwt.sign(
      {
        id: "33333333-3333-4333-8333-333333333333",
        role: "SUPERADMIN",
        tokenType: "session",
      },
      "wrong-secret-key"
    );
    const pending2faToken = generateShortLivedToken(
      { id: "33333333-3333-4333-8333-333333333333", purpose: "2fa-pending" },
      "5m"
    );

    const ipReq1 = await request(testApp)
      .get("/api/health")
      .set("X-Forwarded-For", sharedIp)
      .set("Cookie", `token=${forgedToken}`);
    expect(ipReq1.status).toBe(200);

    const ipReq2 = await request(testApp)
      .get("/api/health")
      .set("X-Forwarded-For", sharedIp)
      .set("Authorization", `Bearer ${pending2faToken}`);
    expect(ipReq2.status).toBe(200);

    // 3rd non-session/forged request on sharedIp hits ipMax (2), returning 429 JSON
    // even when sending malformed JSON (proving body parsing stays after rate limiting)
    const ipBlocked = await request(testApp)
      .post("/api/businesses")
      .set("X-Forwarded-For", sharedIp)
      .set("Cookie", `token=${forgedToken}`)
      .set("Content-Type", "application/json")
      .send("{ malformed json");
    expect(ipBlocked.status).toBe(429);
    expect(ipBlocked.body).toEqual({
      success: false,
      message: "Too many requests, please try again later.",
      errors: null,
    });

    // Real User C with a valid session token on the same IP still has an untouched user:<id> bucket
    const realUserCToken = generateToken({
      id: "33333333-3333-4333-8333-333333333333",
      role: "SUPERADMIN",
      tokenVersion: 0,
      tokenType: "session",
    });
    const realUserCRes = await request(testApp)
      .get("/api/health")
      .set("X-Forwarded-For", sharedIp)
      .set("Cookie", `token=${realUserCToken}`);
    expect(realUserCRes.status).toBe(200);
  });

  test("login and forgot-password limiters also return the JSON 429 contract with CORS headers", async () => {
    const testApp = app.createApp({
      general: { windowMs: 60 * 1000, userMax: 50, ipMax: 50 },
      login: { windowMs: 60 * 1000, max: 1 },
      forgotPassword: { windowMs: 60 * 1000, max: 1 },
    });

    const firstLogin = await request(testApp)
      .post("/api/auth/login")
      .set("X-Forwarded-For", "198.51.100.10")
      .send({ username: "nobody", password: "wrongpassword" });
    expect(firstLogin.status).toBe(401);

    const blockedLogin = await request(testApp)
      .post("/api/auth/login")
      .set("X-Forwarded-For", "198.51.100.10")
      .set("Origin", "http://localhost:5173")
      .send({ username: "nobody", password: "wrongpassword" });
    expect(blockedLogin.status).toBe(429);
    expect(blockedLogin.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(blockedLogin.body).toEqual({
      success: false,
      message: "Too many login attempts. Please try again later.",
      errors: null,
    });

    const firstForgot = await request(testApp)
      .post("/api/auth/forgot-password")
      .set("X-Forwarded-For", "198.51.100.11")
      .send({ email: "nobody@example.com" });
    expect(firstForgot.status).toBe(200);

    const blockedForgot = await request(testApp)
      .post("/api/auth/forgot-password")
      .set("X-Forwarded-For", "198.51.100.11")
      .set("Origin", "http://localhost:5173")
      .send({ email: "nobody@example.com" });
    expect(blockedForgot.status).toBe(429);
    expect(blockedForgot.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(blockedForgot.body).toEqual({
      success: false,
      message: "Too many password reset requests. Please try again later.",
      errors: null,
    });
  });
});
