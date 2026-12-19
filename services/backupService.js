// Daily database backup, emailed at 08:00 Kigali time.
//
// Every collection is written as one line of Extended JSON per document (types such as
// ObjectId and Date survive), gzip-compressed, then encrypted with AES-256-GCM using a key
// derived from BACKUP_PASSPHRASE. The file is useless without the passphrase, so a leaked
// mailbox does not leak riders' phones, IDs or password hashes. scripts/restoreBackup.js
// decrypts it and can load it into a database.
//
// Environment:
//   BACKUP_EMAIL_TO          who receives it (comma-separated). Required.
//   BACKUP_PASSPHRASE        encryption passphrase, at least 12 characters. Required.
//   BACKUP_HOUR              Kigali hour to send (default 8).
//   BACKUP_MAX_ATTACHMENT_MB larger backups are split across several emails (default 8).
//   BACKUP_ENABLED=false     turns the schedule off.
//
// One BackupRun row per Kigali day (unique dateKey) makes sure several server instances or
// restarts send it once. A server that was asleep at 08:00 sends it when it wakes up.
const crypto = require("crypto");
const zlib = require("zlib");
const { once } = require("events");
const mongoose = require("mongoose");
const BackupRun = require("../models/BackupRun");
const { sendEmail } = require("./emailService");

const { EJSON } = mongoose.mongo.BSON;
const KIGALI_OFFSET_MS = 2 * 60 * 60 * 1000; // Rwanda is UTC+2 all year
const DAY_MS = 24 * 60 * 60 * 1000;
const MAGIC = Buffer.from("MOTABK1\n");
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 30 * 60 * 1000;
const STALE_RUN_MS = 60 * 60 * 1000;
const CHECK_EVERY_MS = 10 * 60 * 1000;

const kigali = (now = new Date()) => new Date(now.getTime() + KIGALI_OFFSET_MS); // read with getUTC*
const dateKey = (now = new Date()) => kigali(now).toISOString().slice(0, 10);
const kigaliHour = (now = new Date()) => kigali(now).getUTCHours();
const sendHour = () => {
    const hour = Number(process.env.BACKUP_HOUR ?? 8);
    return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 8;
};
/** UTC start and end of a Kigali calendar day. */
const dayWindow = (key) => {
    const start = new Date(Date.parse(`${key}T00:00:00Z`) - KIGALI_OFFSET_MS);
    return { start, end: new Date(start.getTime() + DAY_MS) };
};
const previousKey = (key) => new Date(Date.parse(`${key}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
/** When the next scheduled backup is due, in UTC. */
const nextRunAt = (now = new Date(), lastKey = null) => {
    const today = dateKey(now);
    const todayAt = new Date(Date.parse(`${today}T00:00:00Z`) - KIGALI_OFFSET_MS + sendHour() * 3600 * 1000);
    return lastKey === today || now >= todayAt ? new Date(todayAt.getTime() + DAY_MS) : todayAt;
};

const recipients = () => String(process.env.BACKUP_EMAIL_TO || "").split(",").map((s) => s.trim()).filter(Boolean);
const passphrase = () => String(process.env.BACKUP_PASSPHRASE || "");

const encrypt = (plain, secret) => {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(secret, salt, 32, SCRYPT);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([MAGIC, salt, iv, body, cipher.getAuthTag()]);
};

const decrypt = (file, secret) => {
    if (file.length < MAGIC.length + 44 || !file.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("This is not a MOTA backup file.");
    let at = MAGIC.length;
    const salt = file.subarray(at, at += 16);
    const iv = file.subarray(at, at += 12);
    const tag = file.subarray(file.length - 16);
    const body = file.subarray(at, file.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", crypto.scryptSync(secret, salt, 32, SCRYPT), iv);
    decipher.setAuthTag(tag);
    try { return Buffer.concat([decipher.update(body), decipher.final()]); }
    catch { throw new Error("Wrong passphrase, or the file is damaged or incomplete."); }
};

/** Streams every collection into gzip'd NDJSON. Memory holds only the compressed result. */
const dumpDatabase = async (db = mongoose.connection.db) => {
    const names = (await db.listCollections({}, { nameOnly: true }).toArray())
        .map((c) => c.name).filter((name) => !name.startsWith("system.")).sort();
    const gzip = zlib.createGzip({ level: 9 });
    const chunks = [];
    gzip.on("data", (chunk) => chunks.push(chunk));
    const done = once(gzip, "end");
    const write = async (line) => { if (!gzip.write(line + "\n")) await once(gzip, "drain"); };

    await write(JSON.stringify({ motaBackup: 1, createdAt: new Date().toISOString(), database: db.databaseName, collections: names }));
    const counts = {};
    for (const name of names) {
        counts[name] = 0;
        for await (const doc of db.collection(name).find({}, { batchSize: 500 })) {
            await write(EJSON.stringify({ c: name, d: doc }, { relaxed: false }));
            counts[name]++;
        }
    }
    gzip.end();
    await done;
    return { gz: Buffer.concat(chunks), counts };
};

/** Reads a decrypted, decompressed backup back into { header, collections: { name: [docs] } }. */
const parseBackup = (ndjson) => {
    const lines = ndjson.toString("utf8").split("\n").filter(Boolean);
    const header = JSON.parse(lines.shift() || "{}");
    if (header.motaBackup !== 1) throw new Error("Unknown backup format.");
    const collections = Object.fromEntries((header.collections || []).map((name) => [name, []]));
    for (const line of lines) {
        const { c, d } = EJSON.parse(line, { relaxed: false });
        (collections[c] ||= []).push(d);
    }
    return { header, collections };
};

const splitParts = (buffer, maxBytes) => {
    const parts = [];
    for (let at = 0; at < buffer.length; at += maxBytes) parts.push(buffer.subarray(at, at + maxBytes));
    return parts.length ? parts : [buffer];
};

/** Yesterday's activity (Kigali day), for the backup email and the admin overview. */
const daySummary = async (key) => {
    const { start, end } = dayWindow(key);
    const User = require("../models/User");
    const Ride = require("../models/Ride");
    const MoveRequest = require("../models/MoveRequest");
    const created = { createdAt: { $gte: start, $lt: end } };
    const [byRole, rides, moves, totalUsers] = await Promise.all([
        User.aggregate([{ $match: created }, { $group: { _id: "$role", count: { $sum: 1 } } }]),
        Ride.aggregate([{ $match: { rideStatus: "completed", completedAt: { $gte: start, $lt: end } } }, { $group: { _id: null, count: { $sum: 1 }, value: { $sum: { $ifNull: ["$fare", 0] } }, commission: { $sum: { $abs: { $ifNull: ["$commissionAmount", 0] } } } } }]),
        MoveRequest.countDocuments(created),
        User.countDocuments({}),
    ]);
    const roles = Object.fromEntries(byRole.map(({ _id, count }) => [String(_id || "unknown"), count]));
    return {
        date: key,
        newPassengers: (roles.client || 0) + (roles.passenger || 0),
        newDrivers: roles.driver || 0,
        newAccounts: byRole.reduce((sum, r) => sum + r.count, 0),
        ridesCompleted: rides[0]?.count || 0,
        rideValue: rides[0]?.value || 0,
        commission: rides[0]?.commission || 0,
        movesRequested: moves,
        totalUsers,
    };
};

const rwf = (n) => `${Math.round(Number(n) || 0).toLocaleString("en-US")} RWF`;
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;

const emailBody = ({ key, summary, counts, documents, size, part, parts, fileName }) => {
    const lines = [
        `MOTA daily backup for ${key} (Kigali time).`,
        parts > 1 ? `This email carries part ${part} of ${parts}. Keep all ${parts} parts together.` : "",
        "",
        `Yesterday (${summary.date}):`,
        `  New passengers: ${summary.newPassengers}`,
        `  New drivers: ${summary.newDrivers}`,
        `  Rides completed: ${summary.ridesCompleted} (${rwf(summary.rideValue)})`,
        `  House moves requested: ${summary.movesRequested}`,
        `  All accounts now: ${summary.totalUsers}`,
        "",
        `Backup: ${Object.keys(counts).length} collections, ${documents.toLocaleString("en-US")} records, ${mb(size)} encrypted.`,
        `File: ${fileName}`,
        "",
        "The file is encrypted. To open it, on a computer with the MOTA backend code:",
        `  BACKUP_PASSPHRASE='your passphrase' node scripts/restoreBackup.js ${parts > 1 ? fileName.replace(/part\d+of/, "part*of") : fileName} --out backup.ndjson`,
        "Keep the passphrase somewhere other than this mailbox.",
    ].filter((line, i, all) => line !== "" || all[i - 1] !== "");
    const text = lines.join("\n");
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#141414"><pre style="font-family:inherit;white-space:pre-wrap">${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c])}</pre></div>`;
    return { text, html };
};

/** Takes today's run (or a retry/manual re-run of it). Returns null when another run owns it. */
const claim = async (key, trigger, now, Model = BackupRun) => {
    try {
        return await Model.create({ dateKey: key, trigger, startedAt: now });
    } catch (error) {
        if (error?.code !== 11000) throw error;
    }
    const existing = await Model.findOne({ dateKey: key }).lean();
    if (!existing) return null;
    const stale = existing.status === "running" && now - existing.startedAt > STALE_RUN_MS;
    const retry = existing.status === "failed" && existing.attempts < MAX_ATTEMPTS && now - (existing.finishedAt || existing.startedAt) > RETRY_AFTER_MS;
    const manual = trigger === "manual" && existing.status !== "running";
    if (!stale && !retry && !manual) return null;
    return Model.findOneAndUpdate(
        { _id: existing._id, status: existing.status, attempts: existing.attempts },
        { $set: { status: "running", trigger, startedAt: now, finishedAt: null, error: "" }, $inc: { attempts: 1 } },
        { returnDocument: "after" },
    );
};

/**
 * Makes and emails the backup. `trigger: "manual"` re-sends today's even if it already went out.
 * Returns the BackupRun row, or null when there was nothing to do.
 */
const runBackup = async ({ trigger = "schedule", now = new Date() } = {}) => {
    const key = dateKey(now);
    const run = await claim(key, trigger, now);
    if (!run) return null;
    const t0 = Date.now();
    // Times are measured from `now` so retries and tests can reason about a given moment.
    const finish = (set) => BackupRun.findByIdAndUpdate(run._id, { $set: { finishedAt: new Date(now.getTime() + Date.now() - t0), ...set } }, { returnDocument: "after" });
    try {
        const to = recipients();
        const secret = passphrase();
        if (!to.length) throw new Error("No recipient: set BACKUP_EMAIL_TO on the server.");
        if (secret.length < 12) throw new Error("Not sent unencrypted: set BACKUP_PASSPHRASE (12+ characters) on the server.");

        const [{ gz, counts }, summary] = await Promise.all([dumpDatabase(), daySummary(previousKey(key))]);
        const file = encrypt(gz, secret);
        const documents = Object.values(counts).reduce((a, b) => a + b, 0);
        const maxBytes = Math.max(1, Number(process.env.BACKUP_MAX_ATTACHMENT_MB) || 8) * 1024 * 1024;
        const parts = splitParts(file, maxBytes);
        for (let i = 0; i < parts.length; i++) {
            const fileName = parts.length > 1 ? `mota-backup-${key}.part${i + 1}of${parts.length}.enc` : `mota-backup-${key}.enc`;
            const { text, html } = emailBody({ key, summary, counts, documents, size: file.length, part: i + 1, parts: parts.length, fileName });
            const subject = `MOTA daily backup ${key}${parts.length > 1 ? ` (part ${i + 1} of ${parts.length})` : ""}`;
            const sent = await sendEmail(to.join(","), subject, text, html, { attachments: [{ filename: fileName, content: parts[i] }], layout: false });
            if (!sent) throw new Error(`The email${parts.length > 1 ? ` for part ${i + 1}` : ""} could not be sent. Check the server's email settings.`);
        }
        return await finish({ status: "sent", collections: Object.keys(counts).length, documents, sizeBytes: file.length, parts: parts.length, recipients: to.length });
    } catch (error) {
        console.error("Daily backup failed:", error.message);
        return finish({ status: "failed", error: String(error.message).slice(0, 500) });
    }
};

/** For the admin Operations overview: the latest run and when the next is due. */
const backupStatus = async (now = new Date()) => {
    const last = await BackupRun.findOne({}).sort({ dateKey: -1 }).lean();
    return {
        configured: recipients().length > 0 && passphrase().length >= 12,
        enabled: process.env.BACKUP_ENABLED !== "false",
        hourKigali: sendHour(),
        nextRunAt: nextRunAt(now, last?.status === "sent" ? last.dateKey : null),
        last: last ? {
            date: last.dateKey, status: last.status, trigger: last.trigger, attempts: last.attempts,
            startedAt: last.startedAt, finishedAt: last.finishedAt, collections: last.collections,
            documents: last.documents, sizeBytes: last.sizeBytes, parts: last.parts, recipients: last.recipients, error: last.error,
        } : null,
    };
};

/** Due when it's past the send hour in Kigali (a sleeping server catches up when it wakes). */
const checkDue = async (now = new Date()) => (kigaliHour(now) >= sendHour() ? runBackup({ now }) : null);

let timer = null;
const startBackupSchedule = () => {
    if (timer || process.env.BACKUP_ENABLED === "false" || process.env.NODE_ENV === "test") return;
    const tick = () => checkDue().catch((error) => console.error("Backup check failed:", error.message));
    setTimeout(tick, 60 * 1000);
    timer = setInterval(tick, CHECK_EVERY_MS);
    console.log(`🗄️  Daily backup scheduled for ${String(sendHour()).padStart(2, "0")}:00 Kigali${recipients().length ? "" : " (BACKUP_EMAIL_TO not set)"}`);
};

module.exports = {
    runBackup, checkDue, backupStatus, daySummary, startBackupSchedule, claim, sendHour, KIGALI_OFFSET_MS,
    encrypt, decrypt, dumpDatabase, parseBackup, splitParts,
    dateKey, kigaliHour, dayWindow, previousKey, nextRunAt,
};
