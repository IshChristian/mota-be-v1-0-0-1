const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const request = require("supertest");
const { startStack, stopStack, clearDb, ROOT } = require("./harness");

// Record emails instead of sending them. Set before the app loads, so the controller picks it up.
const outbox = [];
let failFor = new Set();
const emailService = require(path.join(ROOT, "services/emailService.js"));
emailService.sendEmail = async (to, subject, text, html) => { if (failFor.has(to)) return false; outbox.push({ to, subject, text, html }); return true; };

let app, fx, seq = 0;
before(async () => { app = await startStack(); fx = require("./fixtures"); });
after(stopStack);
beforeEach(async () => { outbox.length = 0; failFor = new Set(); await clearDb(); });

const person = (extra) => fx.makePassenger({ phone: `+25073${String(1000000 + ++seq).slice(-7)}`, ...extra });
const staff = async (role) => (await person({ role })).user;
const as = (user) => ({ Authorization: `Bearer ${require(path.join(ROOT, "utils/jwt.js")).generateToken(user)}` });

test("admin sends a template to chosen users; each email is personal and branded", async () => {
    const boss = await staff("superadmin");
    const a = (await person({ firstName: "Aline", email: "aline@example.com" })).user;
    const b = (await person({ firstName: "Eric", email: "eric@example.com", role: "driver" })).user;
    await person({ firstName: "Nope", email: "nope@example.com" });
    const res = await request(app).post("/api/admin/email/send").set(as(boss)).send({ templateId: "rate_mota", userIds: [a._id, b._id] });
    assert.equal(res.status, 200, res.body.message);
    assert.equal(res.body.data.sent, 2);
    assert.deepEqual(outbox.map((m) => m.to).sort(), ["aline@example.com", "eric@example.com"]);
    const aline = outbox.find((m) => m.to === "aline@example.com");
    assert.match(aline.subject, /^Aline, how is MOTA/);
    assert.match(aline.html, /play\.google\.com\/store\/apps\/details\?id=com\.tiangroupinnovation\.mota/);
    assert.match(aline.html, /0733 700 075/);
    const history = await request(app).get("/api/admin/email/campaigns").set(as(boss));
    assert.equal(history.body.data[0].sent, 2);
    assert.equal(history.body.data[0].status, "done");
});

test("edited text is used, escaped, and the store link follows the app version settings", async () => {
    const boss = await staff("superadmin");
    await require(path.join(ROOT, "models/SystemConfig.js")).create({ key: "mobile_release", value: { version: "1.2.0", playStoreUrl: "https://play.example/mota" }, category: "general", dataType: "string" });
    const u = (await person({ firstName: "Grace", email: "grace@example.com" })).user;
    const res = await request(app).post("/api/admin/email/send").set(as(boss)).send({ templateId: "update_available", userIds: [u._id], subject: "Hi {{firstName}} <b>", body: "Update <script>x</script> now" });
    assert.equal(res.status, 200, res.body.message);
    assert.equal(outbox[0].subject, "Hi Grace <b>");
    assert.doesNotMatch(outbox[0].html, /<script>/);
    assert.match(outbox[0].html, /https:\/\/play\.example\/mota/);
});

test("search and filters find users by email; filter send reaches everyone matching", async () => {
    const boss = await staff("superadmin");
    await person({ email: "driver.one@example.com", role: "driver", kycLevel: "basic" });
    await person({ email: "driver.two@example.com", role: "driver", kycLevel: "full" });
    await person({ email: "rider@example.com" });
    await person({ email: "" });
    const search = await request(app).get("/api/admin/email/recipients").query({ search: "DRIVER.ONE" }).set(as(boss));
    assert.deepEqual(search.body.data.map((u) => u.email), ["driver.one@example.com"]);
    const drivers = await request(app).get("/api/admin/email/recipients").query({ role: "driver", kyc: "basic" }).set(as(boss));
    assert.equal(drivers.body.total, 1);
    const sent = await request(app).post("/api/admin/email/send").set(as(boss)).send({ templateId: "finish_verification", filter: { role: "driver" } });
    assert.equal(sent.status, 200, sent.body.message);
    assert.deepEqual(outbox.map((m) => m.to).sort(), ["driver.one@example.com", "driver.two@example.com"]);
});

test("a test email goes only to the given address; nothing chosen or no permission is refused", async () => {
    const boss = await staff("superadmin");
    const test1 = await request(app).post("/api/admin/email/send").set(as(boss)).send({ templateId: "welcome", testEmail: "me@example.com" });
    assert.equal(test1.status, 200, test1.body.message);
    assert.deepEqual(outbox.map((m) => m.to), ["me@example.com"]);
    assert.equal((await request(app).post("/api/admin/email/send").set(as(boss)).send({ templateId: "welcome" })).status, 400);
    assert.equal((await request(app).post("/api/admin/email/send").set(as(boss)).send({ templateId: "nope", testEmail: "me@example.com" })).status, 400);
    const finance = await staff("financial");
    assert.equal((await request(app).post("/api/admin/email/send").set(as(finance)).send({ templateId: "welcome", testEmail: "me@example.com" })).status, 403);
});

test("if no email goes out the admin is told plainly", async () => {
    const boss = await staff("superadmin");
    failFor = new Set(["me@example.com"]);
    const res = await request(app).post("/api/admin/email/send").set(as(boss)).send({ templateId: "welcome", testEmail: "me@example.com" });
    assert.equal(res.status, 502);
    assert.match(res.body.message, /could not be sent/);
    assert.match(res.body.message, /Connection box|cannot|refused|did not/);
});

test("app version settings: validated on save and served to the app", async () => {
    const boss = await staff("superadmin");
    const save = (value) => request(app).post("/api/admin/configs").set(as(boss)).send({ key: "mobile_release", value });
    assert.equal((await save({ version: "1.2" })).status, 400);
    assert.equal((await save({ version: "1.2.0", minVersion: "1.3.0" })).status, 400);
    assert.equal((await save({ version: "1.2.0", playStoreUrl: "http://insecure" })).status, 400);
    const ok = await save({ version: "1.2.0", minVersion: "1.1.0", message: "Faster booking", playStoreUrl: "https://play.google.com/store/apps/details?id=com.tiangroupinnovation.mota", appStoreUrl: "https://apps.apple.com/app/id1" });
    assert.equal(ok.status, 200, ok.body.message);
    const pub = await request(app).get("/api/platform/mobile-release");
    assert.deepEqual(pub.body, { version: "1.2.0", minVersion: "1.1.0", message: "Faster booking", playStoreUrl: "https://play.google.com/store/apps/details?id=com.tiangroupinnovation.mota", appStoreUrl: "https://apps.apple.com/app/id1", downloaderUrl: null, websiteUrl: null });
});
