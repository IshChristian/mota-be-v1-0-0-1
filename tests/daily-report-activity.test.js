// Daily management report: yesterday's system activity + marketing numbers, and a public
// "wake" call so a sleeping server (Render free plan) still sends the 08:00 emails.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { startStack, stopStack, clearDb } = require("./harness");

let app, fx, report, mongoose;
const realFetch = global.fetch;
let mails = [];
// 2026-11-29 08:05 Kigali; "yesterday" is 2026-11-28 (22:00Z on the 27th to 22:00Z on the 28th).
const AT_0805 = new Date("2026-11-29T06:05:00Z");
const YESTERDAY = new Date("2026-11-28T10:00:00Z");
const TWO_DAYS_AGO = new Date("2026-11-27T10:00:00Z");

before(async () => {
    app = await startStack();
    fx = require("./fixtures");
    report = fx.load("services/dailyReportService.js");
    mongoose = require("mongoose");
});
after(async () => { global.fetch = realFetch; await stopStack(); });
beforeEach(async () => {
    await clearDb();
    mails = [];
    process.env.BREVO_API_KEY = "test-key";
    process.env.SMTP_FROM_EMAIL = "MOTA <hello@mota.test>";
    process.env.REPORT_EMAIL_TO = "owner@example.com";
    process.env.BACKUP_HOUR = "8";
    delete process.env.BACKUP_EMAIL_TO;
    global.fetch = async (url, opts) => {
        if (String(url).includes("brevo")) { mails.push(JSON.parse(opts.body)); return { ok: true, status: 201, text: async () => "" }; }
        return realFetch(url, opts);
    };
});

const raw = (name) => mongoose.connection.collection(name);

test("collect() counts yesterday's system activity and website leads, not other days", async () => {
    const { user } = await fx.makePassenger();
    await raw("smslogs").insertMany([
        { phone: "+250780000001", message: "a", status: "sent", sentAt: YESTERDAY },
        { phone: "+250780000002", message: "b", status: "failed", error: "x", sentAt: YESTERDAY },
        { phone: "+250780000003", message: "c", status: "sent", sentAt: TWO_DAYS_AGO },
    ]);
    await raw("moverequests").insertMany([
        { ref: "MV-T1", channel: "web_quick", source: "instagram", campaign: "dec-reel", status: "requested", createdAt: YESTERDAY, guest: { name: "A" } },
        { ref: "MV-T2", channel: "web_quick", source: "instagram", campaign: "dec-reel", status: "requested", createdAt: YESTERDAY, guest: { name: "B" } },
        { ref: "MV-T3", channel: "web_quick", source: "website", campaign: "", status: "requested", createdAt: YESTERDAY, guest: { name: "C" } },
        { ref: "MV-T4", channel: "app", userId: user._id, source: "app", campaign: "", status: "requested", createdAt: YESTERDAY },
        { ref: "MV-T5", channel: "web_quick", source: "tiktok", campaign: "", status: "requested", createdAt: TWO_DAYS_AGO, guest: { name: "D" } },
    ]);
    await raw("withdrawalrequests").insertMany([
        { driverId: user._id, amount: 5000, fee: 100, totalHeld: 5100, phone: "0780000000", status: "successful", idempotencyKey: "k1", updatedAt: YESTERDAY, createdAt: YESTERDAY },
        { driverId: user._id, amount: 9000, fee: 100, totalHeld: 9100, phone: "0780000000", status: "successful", idempotencyKey: "k2", updatedAt: TWO_DAYS_AGO, createdAt: TWO_DAYS_AGO },
    ]);
    await raw("supportcases").insertMany([
        { subject: "s", description: "d", status: "open", createdAt: YESTERDAY, updatedAt: YESTERDAY },
    ]);
    await raw("auditlogs").insertMany([
        { action: "moving_request_updated", timestamp: YESTERDAY },
        { action: "moving_request_updated", timestamp: YESTERDAY },
        { action: "promo_created", timestamp: YESTERDAY },
        { action: "promo_created", timestamp: TWO_DAYS_AGO },
    ]);

    const d = await report.collect("2026-11-29");
    assert.equal(d.activity.smsSent, 1);
    assert.equal(d.activity.smsFailed, 1);
    assert.equal(d.activity.payoutsPaid.count, 1);
    assert.equal(d.activity.payoutsPaid.amount, 5000);
    assert.equal(d.activity.supportOpened, 1);
    assert.equal(d.activity.staffActions, 3);
    assert.deepEqual(d.activity.topStaffActions[0], ["moving_request_updated", 2]);
    assert.equal(d.marketing.websiteMoves, 3);
    assert.deepEqual(d.marketing.websiteMovesBySource, [["instagram · dec-reel", 2], ["website", 1]]);
    assert.equal(d.marketing.websiteMovesWeek, 4);
});

test("the email has the overview link, system activity and marketing sections", async () => {
    process.env.ADMIN_WEB_URL = "https://admin.example.com";
    await raw("smslogs").insertOne({ phone: "+250780000002", message: "b", status: "failed", error: "x", sentAt: YESTERDAY });
    await raw("moverequests").insertOne({ ref: "MV-T6", channel: "web_quick", source: "instagram", campaign: "dec-reel", status: "requested", createdAt: YESTERDAY, guest: { name: "A" } });
    const run = await report.checkDue(AT_0805);
    assert.equal(run.status, "sent", run.error);
    const mail = mails.find((m) => /MOTA daily report/.test(m.subject));
    assert.match(mail.htmlContent, /System activity yesterday/);
    assert.match(mail.htmlContent, /Marketing and growth/);
    assert.match(mail.htmlContent, /instagram · dec-reel/);
    assert.match(mail.htmlContent, /href="https:\/\/admin\.example\.com\/"/);
    assert.match(mail.htmlContent, /1 text message \(SMS\) failed/);
    assert.match(mail.textContent, /System activity yesterday/);
    delete process.env.ADMIN_WEB_URL;
});

test("POST /api/reports/daily/wake: before 08:00 nothing; after, it sends once and says so", async () => {
    const early = await request(app).post("/api/reports/daily/wake").send({ now: AT_0805.toISOString() });
    // The client can't choose the time: the server's own clock decides, so this is only "not due" or a run.
    assert.equal(early.status, 200);
    assert.ok(["not_due", "sent", "failed", "running"].includes(early.body.report), JSON.stringify(early.body));

    const viaGet = await request(app).get("/api/reports/daily/wake");
    assert.equal(viaGet.status, 200);
    assert.equal(viaGet.headers["cache-control"], "no-store");
    assert.ok("report" in viaGet.body);

    const wake = fx.load("services/dailyReportService.js").wake;
    assert.deepEqual(await wake(new Date("2026-11-29T05:55:00Z")), { date: "2026-11-29", due: false, report: "not_due", backup: "not_due" });
    const first = await wake(AT_0805);
    assert.equal(first.report, "sent");
    assert.equal(first.backup, "off", "no BACKUP_EMAIL_TO, so the backup is off, not failed");
    const again = await wake(new Date(AT_0805.getTime() + 60000));
    assert.equal(again.report, "sent");
    assert.equal(mails.filter((m) => /MOTA daily report · 2026-11-28/.test(m.subject)).length, 1, "only one email for that day");
    assert.equal(Object.keys(again).sort().join(","), "backup,date,due,report", "no error text or data leaks out");
});
