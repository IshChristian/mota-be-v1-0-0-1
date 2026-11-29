// Daily encrypted backup emailed at 08:00 Kigali, and the new-account alert email.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");
const request = require("supertest");
const { startStack, stopStack, clearDb } = require("./harness");

let app, fx, backup, BackupRun, User;
const realFetch = global.fetch;
let mails = [];
const mockBrevo = (ok = true) => {
    process.env.BREVO_API_KEY = "test-key";
    process.env.SMTP_FROM_EMAIL = "MOTA <hello@mota.test>";
    global.fetch = async (url, opts) => {
        if (String(url).includes("brevo")) { mails.push(JSON.parse(opts.body)); return { ok, status: ok ? 201 : 401, text: async () => "refused" }; }
        return realFetch(url, opts);
    };
};
const PASS = "correct horse battery staple";
// 2026-11-29 08:05 in Kigali (UTC+2)
const AT_0805 = new Date("2026-11-29T06:05:00Z");
const AT_0755 = new Date("2026-11-29T05:55:00Z");

before(async () => {
    app = await startStack();
    fx = require("./fixtures");
    backup = fx.load("services/backupService.js");
    BackupRun = fx.load("models/BackupRun.js");
    User = fx.load("models/User.js");
});
after(async () => { global.fetch = realFetch; await stopStack(); });
beforeEach(async () => {
    await clearDb();
    mails = [];
    mockBrevo(true);
    Object.assign(process.env, { BACKUP_EMAIL_TO: "owner@example.com", BACKUP_PASSPHRASE: PASS, BACKUP_HOUR: "8" });
    delete process.env.BACKUP_MAX_ATTACHMENT_MB;
    delete process.env.SIGNUP_ALERT_EMAIL;
});

const openAttachment = (mail) => Buffer.from(mail.attachment[0].content, "base64");

test("Kigali day and send hour", () => {
    assert.equal(backup.dateKey(new Date("2026-11-28T22:30:00Z")), "2026-11-29"); // 00:30 Kigali
    assert.equal(backup.kigaliHour(AT_0805), 8);
    assert.equal(backup.previousKey("2026-12-01"), "2026-11-30");
    const { start, end } = backup.dayWindow("2026-11-29");
    assert.equal(start.toISOString(), "2026-11-28T22:00:00.000Z");
    assert.equal(end - start, 24 * 3600 * 1000);
    assert.equal(backup.nextRunAt(AT_0755).toISOString(), "2026-11-29T06:00:00.000Z");
    assert.equal(backup.nextRunAt(AT_0805).toISOString(), "2026-11-30T06:00:00.000Z");
});

test("nothing is sent before 08:00; at 08:05 one encrypted backup goes out, once", async () => {
    const { user } = await fx.makePassenger({ email: "aline@example.com" });
    assert.equal(await backup.checkDue(AT_0755), null);
    assert.equal(mails.length, 0);

    const run = await backup.checkDue(AT_0805);
    assert.equal(run.status, "sent", run.error);
    assert.equal(mails.length, 1);
    assert.deepEqual(mails[0].to, [{ email: "owner@example.com" }]);
    assert.match(mails[0].subject, /MOTA daily backup 2026-11-29/);
    assert.equal(mails[0].attachment[0].name, "mota-backup-2026-11-29.enc");
    assert.match(mails[0].textContent, /restoreBackup\.js/);

    // The file is not readable without the passphrase...
    const file = openAttachment(mails[0]);
    assert.ok(!file.includes(Buffer.from("aline@example.com")));
    assert.throws(() => backup.decrypt(file, "wrong passphrase!!"), /Wrong passphrase/);
    // ...and with it, it holds the real records with their types.
    const { collections } = backup.parseBackup(zlib.gunzipSync(backup.decrypt(file, PASS)));
    const saved = collections.users.find((u) => String(u._id) === String(user._id));
    assert.equal(saved.email, "aline@example.com");
    assert.ok(saved._id instanceof require("mongoose").Types.ObjectId);
    assert.ok(saved.createdAt instanceof Date);

    // Later checks the same day (other instances, restarts) don't send it again.
    assert.equal(await backup.checkDue(new Date(AT_0805.getTime() + 3600 * 1000)), null);
    assert.equal(mails.length, 1);
    assert.equal(await BackupRun.countDocuments(), 1);
});

test("without a passphrase it refuses to send the data unencrypted", async () => {
    process.env.BACKUP_PASSPHRASE = "";
    const run = await backup.runBackup({ now: AT_0805 });
    assert.equal(run.status, "failed");
    assert.match(run.error, /BACKUP_PASSPHRASE/);
    assert.equal(mails.length, 0);
});

test("a failed email is retried later, at most three times", async () => {
    mockBrevo(false);
    process.env.SMTP_HOST = "127.0.0.1"; process.env.SMTP_PORT = "9"; // nothing listens: SMTP fails fast too
    const first = await backup.runBackup({ now: AT_0805 });
    assert.equal(first.status, "failed");
    assert.equal(await backup.runBackup({ now: new Date(AT_0805.getTime() + 5 * 60 * 1000) }), null, "too soon to retry");
    mockBrevo(true);
    const retry = await backup.runBackup({ now: new Date(AT_0805.getTime() + 31 * 60 * 1000) });
    assert.equal(retry.status, "sent", retry.error);
    assert.equal(retry.attempts, 2);
});

test("big backups are split into parts that join back", async () => {
    const file = backup.encrypt(Buffer.from("x".repeat(5000)), PASS);
    const parts = backup.splitParts(file, 1024);
    assert.equal(parts.length, Math.ceil(file.length / 1024));
    assert.equal(backup.decrypt(Buffer.concat(parts), PASS).toString(), "x".repeat(5000));
});

test("yesterday's summary counts accounts, rides and moves of that Kigali day", async () => {
    const yesterdayNoon = new Date("2026-11-28T10:00:00Z");
    await fx.makePassenger({ createdAt: yesterdayNoon });
    await fx.makePassenger({ createdAt: new Date("2026-11-29T01:00:00Z") }); // today in Kigali
    await User.create({ firstName: "D", lastName: "R", phone: "+250788000111", role: "driver", createdAt: yesterdayNoon });
    const s = await backup.daySummary("2026-11-28");
    assert.equal(s.newPassengers, 1);
    assert.equal(s.newDrivers, 1);
    assert.equal(s.totalUsers, 3);
});

test("operations overview shows the backup status; staff can send it now", async () => {
    await backup.runBackup({ now: new Date() });
    const admin = await fx.makePassenger({ role: "superadmin" });
    const res = await request(app).get("/api/admin/operations-insights").set(admin.auth).expect(200);
    assert.equal(res.body.data.backup.last.status, "sent");
    assert.equal(res.body.data.backup.configured, true);
    assert.ok(res.body.data.yesterday && "newPassengers" in res.body.data.yesterday);

    mails = [];
    await request(app).post("/api/admin/backups/run").set(admin.auth).expect(202);
    for (let i = 0; i < 50 && !mails.length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(mails.length, 1, "manual run re-sends today's backup");

    const rider = await fx.makePassenger();
    await request(app).post("/api/admin/backups/run").set(rider.auth).expect(403);
});

test("a new account emails the MOTA team, with the name escaped", async () => {
    process.env.SIGNUP_ALERT_EMAIL = "tiangroupinnovation@gmail.com";
    await request(app).post("/api/auth/register").send({
        firstName: "<b>Eric</b>", lastName: "Mugisha", phone: "+250788555123", nationalId: "1199080012345678",
        email: "eric@example.com", role: "client", password: "secret123",
    }).expect((r) => assert.ok(r.status < 300, JSON.stringify(r.body)));
    for (let i = 0; i < 50 && !mails.some((m) => /New MOTA/.test(m.subject)); i++) await new Promise((r) => setTimeout(r, 50));
    const alert = mails.find((m) => /New MOTA passenger/.test(m.subject));
    assert.ok(alert, "alert sent");
    assert.deepEqual(alert.to, [{ email: "tiangroupinnovation@gmail.com" }]);
    assert.match(alert.textContent, /Phone: \+250788555123/);
    assert.ok(!alert.htmlContent.includes("<b>Eric</b>"));
    assert.ok(!alert.textContent.includes("1199080012345678"), "national ID stays out of email");
});

test("08:00 dashboard report: styled HTML email with the PDF attached, once a day", async () => {
    process.env.REPORT_EMAIL_TO = "tiangroupinnovation@gmail.com";
    const report = fx.load("services/dailyReportService.js");
    await fx.makePassenger({ createdAt: new Date("2026-11-28T10:00:00Z") });
    assert.equal(await report.checkDue(AT_0755), null);
    const run = await report.checkDue(AT_0805);
    assert.equal(run.status, "sent", run.error);
    const mail = mails.find((m) => /MOTA daily report/.test(m.subject));
    assert.ok(mail);
    assert.deepEqual(mail.to, [{ email: "tiangroupinnovation@gmail.com" }]);
    assert.match(mail.subject, /2026-11-28/);
    assert.match(mail.htmlContent, /DAILY OPERATIONS REPORT/);
    assert.match(mail.htmlContent, /New passengers/);
    assert.match(mail.htmlContent, /Needs attention today|Nothing urgent/);
    assert.equal(mail.attachment[0].name, "MOTA-daily-report-2026-11-28.pdf");
    assert.equal(Buffer.from(mail.attachment[0].content, "base64").subarray(0, 5).toString(), "%PDF-");
    assert.equal(await report.checkDue(new Date(AT_0805.getTime() + 3600 * 1000)), null, "not twice");
    delete process.env.REPORT_EMAIL_TO;
});
