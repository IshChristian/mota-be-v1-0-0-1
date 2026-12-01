// 08:00 Kigali: the whole admin dashboard as one email — a styled HTML report with the
// same report attached as a PDF. Sent once per Kigali day (DailyReportRun, unique dateKey).
//
// Environment:
//   REPORT_EMAIL_TO   recipients, comma-separated (default tiangroupinnovation@gmail.com; empty = off)
//   BACKUP_HOUR       shared send hour (default 8)
//   BACKUP_ENABLED=false also stops this schedule
//   ADMIN_WEB_URL     link to the live admin overview (default https://mota-admin-web-app.vercel.app)
const path = require("path");
const PDFDocument = require("pdfkit");
const DailyReportRun = require("../models/DailyReportRun");
const backup = require("./backupService");
const { sendEmail } = require("./emailService");

const DEFAULT_TO = "tiangroupinnovation@gmail.com";
const RED = "#d71920";
const DARK = "#141414";
const GREY = "#666666";
const CHECK_EVERY_MS = 10 * 60 * 1000;

const recipients = () => {
    const configured = process.env.REPORT_EMAIL_TO;
    const raw = configured !== undefined ? configured : process.env.NODE_ENV === "test" ? "" : DEFAULT_TO;
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
};

const n = (v) => Math.round(Number(v) || 0).toLocaleString("en-US");
const rwf = (v) => `${n(v)} RWF`;
const words = (key) => String(key).replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const sum = (obj) => Object.values(obj || {}).reduce((a, b) => a + b, 0);
const pct = (now, before) => (!before ? (now ? "new" : "—") : `${now >= before ? "▲" : "▼"} ${Math.abs(Math.round(((now - before) / before) * 100))}%`);

const ADMIN_URL = () => `${String(process.env.ADMIN_WEB_URL || "https://mota-admin-web-app.vercel.app").replace(/\/+$/, "")}/`;
const sourceLabel = (s) => [s.source || "website", s.campaign].filter(Boolean).join(" · ");

/** What happened in the system on Kigali day `day` (texts, cash-outs, support, staff actions...). */
const activityFor = async (day) => {
    const { start, end } = backup.dayWindow(day);
    const inDay = { $gte: start, $lt: end };
    const SmsLog = require("../models/SmsLog");
    const WithdrawalRequest = require("../models/WithdrawalRequest");
    const SupportCase = require("../models/SupportCase");
    const AuditLog = require("../models/AuditLog");
    const DriverKyc = require("../models/DriverKyc");
    const PromoRedemption = require("../models/PromoRedemption");
    const Referral = require("../models/Referral");
    const [sms, paid, supportOpened, supportClosed, staff, kyc, promos, referrals] = await Promise.all([
        SmsLog.aggregate([{ $match: { sentAt: inDay } }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
        WithdrawalRequest.aggregate([{ $match: { status: "successful", updatedAt: inDay } }, { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: "$amount" } } }]),
        SupportCase.countDocuments({ createdAt: inDay }),
        SupportCase.countDocuments({ status: { $in: ["resolved", "closed"] }, updatedAt: inDay }),
        AuditLog.aggregate([{ $match: { timestamp: inDay } }, { $group: { _id: "$action", count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }]),
        DriverKyc.countDocuments({ createdAt: inDay }),
        PromoRedemption.aggregate([{ $match: { status: "redeemed", redeemedAt: inDay } }, { $group: { _id: null, count: { $sum: 1 }, discount: { $sum: "$discount" } } }]),
        Referral.countDocuments({ createdAt: inDay }),
    ]);
    const smsBy = Object.fromEntries(sms.map((r) => [r._id, r.count]));
    return {
        smsSent: smsBy.sent || 0,
        smsFailed: smsBy.failed || 0,
        payoutsPaid: { count: paid[0]?.count || 0, amount: paid[0]?.amount || 0 },
        supportOpened, supportClosed,
        staffActions: staff.reduce((a, r) => a + r.count, 0),
        topStaffActions: staff.slice(0, 6).map((r) => [r._id, r.count]),
        kycSubmitted: kyc,
        promosRedeemed: { count: promos[0]?.count || 0, discount: promos[0]?.discount || 0 },
        referrals,
    };
};

/** Website HomeMove leads (no-account form) yesterday and over the last 7 days, by source/campaign. */
const marketingFor = async (day, weekStartDay) => {
    const MoveRequest = require("../models/MoveRequest");
    const { start, end } = backup.dayWindow(day);
    const weekStart = backup.dayWindow(weekStartDay).start;
    const [bySource, week] = await Promise.all([
        MoveRequest.aggregate([{ $match: { channel: "web_quick", createdAt: { $gte: start, $lt: end } } }, { $group: { _id: { source: "$source", campaign: "$campaign" }, count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
        MoveRequest.countDocuments({ channel: "web_quick", createdAt: { $gte: weekStart, $lt: end } }),
    ]);
    return {
        websiteMoves: bySource.reduce((a, r) => a + r.count, 0),
        websiteMovesBySource: bySource.map((r) => [sourceLabel(r._id), r.count]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
        websiteMovesWeek: week,
    };
};

/** Gathers every dashboard number for the report of Kigali day `key` (covers the day before). */
const collect = async (key) => {
    const User = require("../models/User");
    const MoveRequest = require("../models/MoveRequest");
    const WithdrawalRequest = require("../models/WithdrawalRequest");
    const { buildInsights } = require("../controllers/operationsInsightsController");
    const { getSystemStats } = require("./adminService");
    const days = [];
    for (let i = 7; i >= 1; i--) { let k = key; for (let j = 0; j < i; j++) k = backup.previousKey(k); days.push(k); }
    const [insights, totals, week, moves, payouts, drivers] = await Promise.all([
        buildInsights(),
        getSystemStats(),
        Promise.all(days.map((k) => backup.daySummary(k))),
        MoveRequest.aggregate([{ $match: { status: { $in: ["requested", "visit_scheduled", "visited", "quoted", "accepted", "confirmed", "in_progress"] } } }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
        WithdrawalRequest.aggregate([{ $match: { status: { $in: ["queued", "processing", "provider_pending", "manual_required"] } } }, { $group: { _id: "$status", count: { $sum: 1 }, amount: { $sum: "$amount" } } }]),
        User.aggregate([{ $match: { role: "driver" } }, { $group: { _id: { $ifNull: ["$registrationStatus", "unknown"] }, count: { $sum: 1 } } }]),
    ]);
    const [activity, marketing] = await Promise.all([activityFor(days[days.length - 1]), marketingFor(days[days.length - 1], days[0])]);
    const yesterday = week[week.length - 1];
    const before = week.slice(0, -1);
    const avg = (field) => before.reduce((a, d) => a + (d[field] || 0), 0) / Math.max(1, before.length);
    return {
        key, yesterday, week, totals, insights, activity, marketing,
        trend: Object.fromEntries(["newPassengers", "newDrivers", "ridesCompleted", "rideValue", "commission", "movesRequested"].map((f) => [f, pct(yesterday[f] || 0, avg(f))])),
        activeMoves: Object.fromEntries(moves.map((m) => [m._id, m.count])),
        payouts: Object.fromEntries(payouts.map((p) => [p._id, { count: p.count, amount: p.amount }])),
        driversByRegistration: Object.fromEntries(drivers.map((d) => [d._id, d.count])),
    };
};

/** Things that need someone today, most urgent first. */
const actionItems = (d) => {
    const items = [];
    const manual = d.payouts.manual_required;
    if (manual?.count) items.push(`${manual.count} driver cash-out${manual.count > 1 ? "s need" : " needs"} manual payment (${rwf(manual.amount)})`);
    if (d.insights.pendingDriverRegistrations) items.push(`${d.insights.pendingDriverRegistrations} driver registration${d.insights.pendingDriverRegistrations > 1 ? "s" : ""} waiting for approval`);
    const kyc = sum(d.insights.driverKycByStatus);
    if (kyc) items.push(`${kyc} driver KYC file${kyc > 1 ? "s" : ""} to review`);
    const cases = sum(d.insights.supportCasesByStatus);
    if (cases) items.push(`${cases} open support case${cases > 1 ? "s" : ""}`);
    const newMoves = d.activeMoves.requested || 0;
    if (newMoves) items.push(`${newMoves} HomeMove request${newMoves > 1 ? "s" : ""} waiting for a call and a price`);
    if (d.activity?.smsFailed) items.push(`${d.activity.smsFailed} text message${d.activity.smsFailed > 1 ? "s (SMS) failed" : " (SMS) failed"} yesterday: check the SMS account`);
    const b = d.insights.backup;
    if (b && !b.configured) items.push("Daily backup is not set up (BACKUP_EMAIL_TO / BACKUP_PASSPHRASE)");
    else if (b?.last?.status === "failed") items.push(`Last backup failed: ${b.last.error}`);
    return items;
};

const kpis = (d) => [
    ["New passengers", n(d.yesterday.newPassengers), d.trend.newPassengers],
    ["New drivers", n(d.yesterday.newDrivers), d.trend.newDrivers],
    ["Rides completed", n(d.yesterday.ridesCompleted), d.trend.ridesCompleted],
    ["Ride value", rwf(d.yesterday.rideValue), d.trend.rideValue],
    ["MOTA commission", rwf(d.yesterday.commission), d.trend.commission],
    ["House moves requested", n(d.yesterday.movesRequested), d.trend.movesRequested],
];

const sections = (d) => [
    ["System activity yesterday", [
        ["New accounts", n(d.yesterday.newAccounts)],
        ["Text messages (SMS) sent", n(d.activity.smsSent)],
        ["Text messages (SMS) failed", n(d.activity.smsFailed)],
        ["Driver cash-outs paid", `${n(d.activity.payoutsPaid.count)} · ${rwf(d.activity.payoutsPaid.amount)}`],
        ["Driver KYC files sent", n(d.activity.kycSubmitted)],
        ["Support cases opened / resolved", `${n(d.activity.supportOpened)} / ${n(d.activity.supportClosed)}`],
        ["Promo codes used", `${n(d.activity.promosRedeemed.count)} · ${rwf(d.activity.promosRedeemed.discount)} off`],
        ["Staff actions in the admin", n(d.activity.staffActions)],
        ...d.activity.topStaffActions.map(([k, v]) => [`  ${words(k)}`, n(v)]),
    ]],
    ["Marketing and growth", [
        ["New accounts, last 7 days", n(d.week.reduce((a, w) => a + (w.newAccounts || 0), 0))],
        ["Referral sign-ups yesterday", n(d.activity.referrals)],
        ["Website house-move requests yesterday", n(d.marketing.websiteMoves)],
        ...d.marketing.websiteMovesBySource.map(([k, v]) => [`  from ${k}`, n(v)]),
        ["Website house-move requests, last 7 days", n(d.marketing.websiteMovesWeek)],
    ]],
    ["Platform totals", [["All accounts", n(d.totals.totalUsers)], ["Drivers", n(d.totals.totalDrivers)], ["Active rides now", n(d.totals.activeRides)], ["Rides completed (all time)", n(d.totals.completedRides)], ["Commission (all time)", rwf(d.totals.totalRevenue)]]],
    ["Active rides by status", Object.entries(d.insights.activeRidesByStatus).map(([k, v]) => [words(k), n(v)])],
    ["Drivers by registration", Object.entries(d.driversByRegistration).map(([k, v]) => [words(k), n(v)])],
    ["Driver KYC review", Object.entries(d.insights.driverKycByStatus).map(([k, v]) => [words(k), n(v)])],
    ["Open support cases", Object.entries(d.insights.supportCasesByStatus).map(([k, v]) => [words(k), n(v)])],
    ["HomeMove in progress", Object.entries(d.activeMoves).map(([k, v]) => [words(k), n(v)])],
    ["Driver cash-outs in progress", Object.entries(d.payouts).map(([k, v]) => [words(k), `${n(v.count)} · ${rwf(v.amount)}`])],
    ["Daily backup", d.insights.backup?.last ? [["Status", `${d.insights.backup.last.status} (${d.insights.backup.last.date})`], ["Records", n(d.insights.backup.last.documents)], ["Size (encrypted)", `${(d.insights.backup.last.sizeBytes / 1048576).toFixed(2)} MB`]] : [["Status", d.insights.backup?.configured ? "Not run yet" : "Not set up"]]],
];

const prettyDate = (key) => new Date(`${key}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** Email-safe HTML: tables and inline styles only (Gmail drops <style> blocks in some clients). */
const renderHtml = (d) => {
    const td = "padding:8px 12px;border-bottom:1px solid #eee;font-size:14px;";
    const tiles = kpis(d);
    const tileRows = [tiles.slice(0, 3), tiles.slice(3)].map((row) => `<tr>${row.map(([label, value, trend]) => `<td width="33%" style="padding:6px;"><div style="background:#fff;border:1px solid #eee;border-radius:12px;padding:14px;"><div style="font-size:12px;color:${GREY};">${esc(label)}</div><div style="font-size:20px;font-weight:700;color:${DARK};margin-top:4px;">${esc(value)}</div><div style="font-size:11px;color:${String(trend).startsWith("▼") ? RED : "#1a7f37"};margin-top:2px;">${esc(trend)} vs 6-day avg</div></div></td>`).join("")}</tr>`).join("");
    const max = Math.max(1, ...d.week.map((w) => w.ridesCompleted));
    const bars = d.week.map((w) => `<tr><td style="font-size:12px;color:${GREY};padding:3px 8px 3px 0;white-space:nowrap;">${esc(w.date.slice(5))}</td><td width="100%" style="padding:3px 0;"><div style="background:${RED};height:12px;border-radius:6px;width:${Math.max(2, Math.round((w.ridesCompleted / max) * 100))}%;"></div></td><td style="font-size:12px;padding:3px 0 3px 8px;text-align:right;">${n(w.ridesCompleted)}</td></tr>`).join("");
    const actions = actionItems(d);
    const blocks = sections(d).map(([title, rows]) => `<h3 style="font-size:15px;margin:22px 0 6px;color:${DARK};">${esc(title)}</h3><table width="100%" cellspacing="0" cellpadding="0" style="background:#fff;border:1px solid #eee;border-radius:12px;">${rows.length ? rows.map(([k, v]) => `<tr><td style="${td}color:${GREY};">${esc(k)}</td><td style="${td}text-align:right;font-weight:700;">${esc(v)}</td></tr>`).join("") : `<tr><td style="${td}color:${GREY};">Nothing waiting.</td></tr>`}</table>`).join("");
    return `<!doctype html><html><body style="margin:0;background:#f6f4f1;font-family:Arial,Helvetica,sans-serif;color:${DARK};">
<table width="100%" cellspacing="0" cellpadding="0" style="background:#f6f4f1;"><tr><td align="center" style="padding:24px 12px;">
<table width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;">
<tr><td style="background:${DARK};border-radius:16px 16px 0 0;padding:24px;">
<div style="font-size:12px;letter-spacing:2px;color:#ff5965;font-weight:700;">MOTA · DAILY OPERATIONS REPORT</div>
<div style="font-size:24px;font-weight:700;color:#fff;margin-top:8px;">${esc(prettyDate(d.yesterday.date))}</div>
<div style="font-size:13px;color:#cfcfcf;margin-top:4px;">Yesterday in Kigali time · sent ${esc(prettyDate(d.key))} · PDF attached</div>
<a href="${esc(ADMIN_URL())}" style="display:inline-block;margin-top:14px;background:${RED};color:#fff;text-decoration:none;font-weight:700;font-size:13px;padding:9px 14px;border-radius:999px;">Open the live overview dashboard →</a>
</td></tr>
<tr><td style="background:#f6f4f1;padding:16px 10px 4px;"><table width="100%" cellspacing="0" cellpadding="0">${tileRows}</table></td></tr>
<tr><td style="padding:8px 16px 24px;">
${actions.length ? `<div style="background:#fff0f1;border:1px solid #f5c2c7;border-radius:12px;padding:14px 16px;margin-top:8px;"><div style="font-weight:700;color:${RED};margin-bottom:6px;">Needs attention today</div>${actions.map((a) => `<div style="font-size:14px;margin:4px 0;">• ${esc(a)}</div>`).join("")}</div>` : `<div style="background:#eefaf1;border:1px solid #b7e4c2;border-radius:12px;padding:14px 16px;margin-top:8px;font-size:14px;">Nothing urgent is waiting. 👍</div>`}
<h3 style="font-size:15px;margin:22px 0 6px;">Rides completed, last 7 days</h3>
<table width="100%" cellspacing="0" cellpadding="0" style="background:#fff;border:1px solid #eee;border-radius:12px;padding:10px;"><tr><td style="padding:10px;"><table width="100%" cellspacing="0" cellpadding="0">${bars}</table></td></tr></table>
${blocks}
<p style="font-size:11px;color:${GREY};margin-top:24px;">Confidential — MOTA by Tian Group Innovation. Numbers come from the live database at the time of sending.</p>
</td></tr></table></td></tr></table></body></html>`;
};

const renderText = (d) => [
    `MOTA daily operations report — ${prettyDate(d.yesterday.date)} (Kigali)`,
    "",
    ...kpis(d).map(([l, v, t]) => `${l}: ${v} (${t} vs 6-day avg)`),
    "",
    "Needs attention today:",
    ...(actionItems(d).length ? actionItems(d).map((a) => `- ${a}`) : ["- Nothing urgent"]),
    "",
    ...sections(d).flatMap(([title, rows]) => [`${title}:`, ...(rows.length ? rows.map(([k, v]) => `  ${k}: ${v}`) : ["  Nothing waiting."]), ""]),
    `Live overview dashboard: ${ADMIN_URL()}`,
    "The full report is attached as a PDF.",
].join("\n");

/** The same report as an A4 PDF. */
const renderPdf = (d) => new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 40, bufferPages: true });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    const fonts = path.join(__dirname, "../assets/fonts");
    doc.registerFont("R", path.join(fonts, "Reporting-Regular.woff"));
    doc.registerFont("B", path.join(fonts, "Reporting-Bold.woff"));
    const W = doc.page.width - 80;
    const ensure = (h) => { if (doc.y + h > doc.page.height - 60) doc.addPage(); };

    doc.rect(0, 0, doc.page.width, 110).fill(DARK);
    doc.fillColor("#ff5965").font("B").fontSize(10).text("MOTA · DAILY OPERATIONS REPORT", 40, 30, { characterSpacing: 1.5 });
    doc.fillColor("#ffffff").font("B").fontSize(20).text(prettyDate(d.yesterday.date), 40, 48);
    doc.fillColor("#cfcfcf").font("R").fontSize(9).text(`Yesterday in Kigali time · generated ${prettyDate(d.key)} 08:00`, 40, 78);
    doc.y = 130;

    // KPI tiles, 3 per row
    const tw = (W - 20) / 3;
    kpis(d).forEach(([label, value, trend], i) => {
        const x = 40 + (i % 3) * (tw + 10);
        const y = 130 + Math.floor(i / 3) * 74;
        doc.roundedRect(x, y, tw, 64, 8).fillAndStroke("#ffffff", "#e6e2dc");
        doc.fillColor(GREY).font("R").fontSize(8).text(label, x + 10, y + 9, { width: tw - 20 });
        doc.fillColor(DARK).font("B").fontSize(15).text(value, x + 10, y + 22, { width: tw - 20 });
        doc.fillColor(String(trend).startsWith("▼") ? RED : "#1a7f37").font("R").fontSize(8).text(`${String(trend).replace("▲", "+").replace("▼", "-")} vs 6-day avg`, x + 10, y + 44, { width: tw - 20 });
    });
    doc.y = 130 + 2 * 74 + 6;

    const heading = (t) => { ensure(40); doc.moveDown(0.6); doc.fillColor(DARK).font("B").fontSize(12).text(t, 40); doc.moveDown(0.3); };

    const actions = actionItems(d);
    heading("Needs attention today");
    if (!actions.length) doc.fillColor("#1a7f37").font("R").fontSize(10).text("Nothing urgent is waiting.", 40);
    for (const a of actions) { ensure(16); doc.fillColor(RED).font("B").fontSize(10).text("•", 40, doc.y, { continued: true }).fillColor(DARK).font("R").text(`  ${a}`, { width: W }); }

    heading("Rides completed, last 7 days");
    const max = Math.max(1, ...d.week.map((w) => w.ridesCompleted));
    for (const w of d.week) {
        ensure(18);
        const y = doc.y;
        doc.fillColor(GREY).font("R").fontSize(9).text(w.date.slice(5), 40, y, { width: 50 });
        doc.roundedRect(95, y + 1, Math.max(3, ((W - 110) * w.ridesCompleted) / max), 9, 4).fill(RED);
        doc.fillColor(DARK).font("R").fontSize(9).text(n(w.ridesCompleted), 40 + W - 40, y, { width: 40, align: "right" });
        doc.y = y + 16;
    }

    for (const [title, rows] of sections(d)) {
        heading(title);
        const list = rows.length ? rows : [["Nothing waiting.", ""]];
        for (const [k, v] of list) {
            ensure(20);
            const y = doc.y;
            doc.fillColor(GREY).font("R").fontSize(10).text(k, 40, y, { width: W * 0.6 });
            doc.fillColor(DARK).font("B").fontSize(10).text(String(v), 40 + W * 0.6, y, { width: W * 0.4, align: "right" });
            doc.moveTo(40, y + 16).lineTo(40 + W, y + 16).lineWidth(0.5).strokeColor("#eeeeee").stroke();
            doc.y = y + 20;
        }
    }

    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        doc.fillColor(GREY).font("R").fontSize(8).text(`MOTA confidential · daily operations report ${d.key} · page ${i + 1} of ${range.count}`, 40, doc.page.height - 40, { lineBreak: false });
    }
    doc.end();
});

/** Builds and emails the report. `trigger: "manual"` re-sends today's. */
const runDailyReport = async ({ trigger = "schedule", now = new Date() } = {}) => {
    const key = backup.dateKey(now);
    const run = await backup.claim(key, trigger, now, DailyReportRun);
    if (!run) return null;
    const finish = (set) => DailyReportRun.findByIdAndUpdate(run._id, { $set: { finishedAt: new Date(), ...set } }, { returnDocument: "after" });
    try {
        const to = recipients();
        if (!to.length) throw new Error("No recipient: REPORT_EMAIL_TO is empty.");
        const data = await collect(key);
        const pdf = await renderPdf(data);
        const sent = await sendEmail(to.join(","), `MOTA daily report · ${data.yesterday.date}`, renderText(data), renderHtml(data), { attachments: [{ filename: `MOTA-daily-report-${data.yesterday.date}.pdf`, content: pdf }] });
        if (!sent) throw new Error("The report email could not be sent. Check the server's email settings.");
        return await finish({ status: "sent", recipients: to.length });
    } catch (error) {
        console.error("Daily report failed:", error.message);
        return finish({ status: "failed", error: String(error.message).slice(0, 500) });
    }
};

const checkDue = async (now = new Date()) => (backup.kigaliHour(now) >= backup.sendHour() ? runDailyReport({ now }) : null);

/**
 * Called by the public wake route: runs today's backup and report if due, waits up to `waitMs`,
 * and answers with status words only. Both runs are once a day (claim), so repeated calls are safe.
 */
const wake = async (now = new Date(), waitMs = 50 * 1000) => {
    const BackupRun = require("../models/BackupRun");
    const date = backup.dateKey(now);
    if (backup.kigaliHour(now) < backup.sendHour()) return { date, due: false, report: "not_due", backup: "not_due" };
    const backupOn = Boolean(String(process.env.BACKUP_EMAIL_TO || "").trim()) && process.env.BACKUP_ENABLED !== "false";
    const work = Promise.allSettled([backupOn ? backup.checkDue(now) : null, recipients().length ? checkDue(now) : null]);
    let timeout;
    await Promise.race([work, new Promise((r) => { timeout = setTimeout(r, waitMs); })]);
    clearTimeout(timeout);
    const [b, r] = await Promise.all([BackupRun.findOne({ dateKey: date }).lean(), DailyReportRun.findOne({ dateKey: date }).lean()]);
    return {
        date, due: true,
        report: !recipients().length ? "off" : r?.status || "not_started",
        backup: !backupOn ? "off" : b?.status || "not_started",
    };
};

let timer = null;
const startDailyReportSchedule = () => {
    if (timer || process.env.BACKUP_ENABLED === "false" || process.env.NODE_ENV === "test" || !recipients().length) return;
    const tick = () => checkDue().catch((error) => console.error("Daily report check failed:", error.message));
    setTimeout(tick, 90 * 1000);
    timer = setInterval(tick, CHECK_EVERY_MS);
};

module.exports = { wake, runDailyReport, checkDue, collect, renderHtml, renderText, renderPdf, actionItems, startDailyReportSchedule };
