const mongoose = require("mongoose");

/** One row per Kigali day: the daily database backup that is emailed at 08:00. */
const backupRunSchema = new mongoose.Schema({
    dateKey: { type: String, required: true, unique: true }, // Kigali date, e.g. "2026-11-29"
    status: { type: String, enum: ["running", "sent", "failed"], default: "running" },
    attempts: { type: Number, default: 1 },
    trigger: { type: String, enum: ["schedule", "manual"], default: "schedule" },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
    collections: { type: Number, default: 0 },
    documents: { type: Number, default: 0 },
    sizeBytes: { type: Number, default: 0 }, // encrypted, compressed size
    parts: { type: Number, default: 0 },
    recipients: { type: Number, default: 0 },
    error: { type: String, default: "" },
}, { timestamps: true });

module.exports = mongoose.models.BackupRun || mongoose.model("BackupRun", backupRunSchema);
