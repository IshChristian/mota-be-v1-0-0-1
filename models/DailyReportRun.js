const mongoose = require("mongoose");

/** One row per Kigali day: the 08:00 dashboard overview email (HTML + PDF). */
const dailyReportRunSchema = new mongoose.Schema({
    dateKey: { type: String, required: true, unique: true },
    status: { type: String, enum: ["running", "sent", "failed"], default: "running" },
    attempts: { type: Number, default: 1 },
    trigger: { type: String, enum: ["schedule", "manual"], default: "schedule" },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
    recipients: { type: Number, default: 0 },
    error: { type: String, default: "" },
}, { timestamps: true });

module.exports = mongoose.models.DailyReportRun || mongoose.model("DailyReportRun", dailyReportRunSchema);
