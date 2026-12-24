jest.mock("../src/utils/email.utils", () => ({
  ...jest.requireActual("../src/utils/email.utils"),
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

const { sendEmail } = require("../src/utils/email.utils");
const { generateShortLivedToken } = require("../src/utils/jwt.utils");
const { app, request, createSuperAdminWithBusiness } = require("./helpers");

const LINK_REFUSED = "This reset link has expired or has already been used. Please request a new one.";

const requestLink = async (user) => {
  sendEmail.mockClear();
  const res = await request(app).post("/api/auth/forgot-password").send({ email: user.email });
  expect(res.status).toBe(200);
  expect(sendEmail).toHaveBeenCalledTimes(1);
  return sendEmail.mock.calls[0][0].html.match(/reset-password\?token=([\w.-]+)/)[1];
};
const reset = (token, newPassword) => request(app).post("/api/auth/reset-password").send({ token, newPassword });
const login = (user, password) => request(app).post("/api/auth/login").send({ username: user.username, password });
const expectRefused = async (token, newPassword = "intruder123") => {
  const res = await reset(token, newPassword);
  expect(res.status).toBe(401);
  expect(res.body.message).toBe(LINK_REFUSED);
};

describe("Emailed password-reset links", () => {
  test("work once, sign out existing sessions, and cancel other links already sent", async () => {
    const { user, cookie } = await createSuperAdminWithBusiness();
    const olderLink = await requestLink(user);
    const link = await requestLink(user);

    expect((await reset(link, "firstReset123")).status).toBe(200);
    expect((await request(app).get("/api/auth/me").set("Cookie", cookie)).status).toBe(401);

    await expectRefused(link);
    await expectRefused(olderLink);
    expect((await login(user, "intruder123")).status).toBe(401);
    expect((await login(user, "firstReset123")).status).toBe(200);

    // A fresh link still works.
    expect((await reset(await requestLink(user), "secondReset123")).status).toBe(200);
  });

  test("stop working once the password is changed from inside the app", async () => {
    const { user, cookie } = await createSuperAdminWithBusiness();
    const link = await requestLink(user);
    const changed = await request(app)
      .post("/api/auth/change-password")
      .set("Cookie", cookie)
      .send({ currentPassword: "password123", newPassword: "changed123" });
    expect(changed.status).toBe(200);

    await expectRefused(link);
    expect((await login(user, "changed123")).status).toBe(200);
  });

  test("let only one of two simultaneous uses through", async () => {
    const { user } = await createSuperAdminWithBusiness();
    const link = await requestLink(user);

    const results = await Promise.all([reset(link, "racerOne123"), reset(link, "racerTwo123")]);

    expect(results.map((res) => res.status).sort()).toEqual([200, 401]);
    const winner = results[0].status === 200 ? "racerOne123" : "racerTwo123";
    expect((await login(user, winner)).status).toBe(200);
  });

  test("are refused without a version, for another purpose, or once expired", async () => {
    const { user } = await createSuperAdminWithBusiness();
    const claims = { id: user.id, purpose: "password-reset", tokenVersion: 0 };

    await expectRefused(generateShortLivedToken({ id: user.id, purpose: "password-reset" }, "30m"));
    await expectRefused(generateShortLivedToken({ ...claims, purpose: "2fa-pending" }, "5m"));
    await expectRefused(generateShortLivedToken(claims, -1));
    await expectRefused("not-a-token");
    expect((await login(user, "password123")).status).toBe(200);
  });
});
