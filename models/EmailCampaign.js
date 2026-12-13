const mongoose = require("mongoose");

/** One email sent from admin → Email delivery, to one or many users. */
const emailCampaignSchema = new mongoose.Schema({
    templateId: { type: String, required: true },
    subject: { type: String, required: true },
    heading: String,
    body: String,
    ctaLabel: String,
    ctaUrl: String,
    // "selected" = the users the admin ticked; "filter" = everyone matching the filter.
    audience: { type: String, enum: ["selected", "filter", "test"], default: "selected" },
    filter: { type: mongoose.Schema.Types.Mixed },
    total: { type: Number, default: 0 },
    sent: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    status: { type: String, enum: ["sending", "done", "failed"], default: "sending" },
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    finishedAt: Date,
}, { timestamps: true });

module.exports = mongoose.models.EmailCampaign || mongoose.model("EmailCampaign", emailCampaignSchema);
