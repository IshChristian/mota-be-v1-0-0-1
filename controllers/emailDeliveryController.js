const User = require("../models/User");
const EmailCampaign = require("../models/EmailCampaign");
const SystemConfig = require("../models/SystemConfig");
const AuditLog = require("../models/AuditLog");
const emailService = require("../services/emailService");
const { forBrowser } = require("../services/emailLayout");
const { sendEmail } = emailService;
const { TEMPLATES, renderEmail, PLAY_STORE_URL } = require("../services/emailTemplates");

const MAX_RECIPIENTS = 2000; // Gmail sends about 2,000 a day from a Workspace account.
const INLINE_LIMIT = 25;     // Small sends finish before the reply; bigger ones continue in the background.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Users that can receive an email, narrowed by the admin's search and filters. */
function recipientQuery({ search, role, status, kyc } = {}) {
    const query = { email: { $regex: "@" }, deletedAt: { $exists: false } };
    if (["client", "driver", "agent"].includes(role)) query.role = role;
    else query.role = { $in: ["client", "driver", "agent"] };
    if (status === "active") query.isActive = true;
    if (status === "inactive") query.isActive = false;
    if (kyc === "full") query.kycLevel = "full";
    if (kyc === "basic") query.kycLevel = { $ne: "full" };
    const text = String(search || "").trim().slice(0, 80);
    if (text) {
        const re = new RegExp(escapeRegex(text), "i");
        query.$or = [{ email: re }, { firstName: re }, { lastName: re }, { phone: re }];
    }
    return query;
}

const cleanFilter = (f = {}) => ({ search: f.search || "", role: f.role || "", status: f.status || "", kyc: f.kyc || "" });

async function storeUrl() {
    const config = await SystemConfig.findOne({ key: "mobile_release" }).lean().catch(() => null);
    const url = config?.value?.playStoreUrl;
    return typeof url === "string" && /^https:\/\//.test(url) ? url : PLAY_STORE_URL;
}

/** The template with the admin's edits on top. Returns an error message for an unusable one. */
function composeTemplate(body) {
    const base = TEMPLATES.find((t) => t.id === body.templateId);
    if (!base) return { error: "Choose an email template." };
    const pick = (key, max) => (typeof body[key] === "string" ? body[key] : base[key]).slice(0, max);
    const template = { ...base, subject: pick("subject", 200), heading: pick("heading", 200), body: pick("body", 8000), ctaLabel: pick("ctaLabel", 60), ctaUrl: pick("ctaUrl", 500) };
    if (!template.subject.trim()) return { error: "Write a subject for the email." };
    if (!template.body.trim()) return { error: "Write the message of the email." };
    if (template.ctaLabel.trim() && !/^(https:\/\/\S+|\{\{storeUrl\}\})$/.test(template.ctaUrl.trim())) return { error: "The button link must start with https://" };
    return { template };
}

const valuesFor = (user, url) => ({ firstName: user.firstName || "there", lastName: user.lastName || "", name: [user.firstName, user.lastName].filter(Boolean).join(" ") || "there", storeUrl: url });

async function deliver(campaign, template, users, url) {
    let sent = 0, failed = 0;
    for (const user of users) {
        const email = renderEmail(template, valuesFor(user, url));
        const ok = await sendEmail(user.email, email.subject, email.text, email.html).catch(() => false);
        if (ok) sent++; else failed++;
        if ((sent + failed) % 10 === 0) await EmailCampaign.updateOne({ _id: campaign._id }, { sent, failed }).catch(() => {});
    }
    const status = sent === 0 && failed > 0 ? "failed" : "done";
    await EmailCampaign.updateOne({ _id: campaign._id }, { sent, failed, status, finishedAt: new Date() });
    return { sent, failed, status };
}

exports.templates = (_req, res) => res.json({ data: TEMPLATES });

exports.recipients = async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
        const query = recipientQuery(req.query);
        const [data, total] = await Promise.all([
            User.find(query).select("firstName lastName email phone role isActive kycLevel createdAt").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            User.countDocuments(query),
        ]);
        res.json({ data, total, page, pages: Math.max(1, Math.ceil(total / limit)) });
    } catch (error) {
        res.status(500).json({ message: "Could not load the users." });
    }
};

exports.preview = async (req, res) => {
    const { template, error } = composeTemplate(req.body || {});
    if (error) return res.status(400).json({ message: error });
    const email = renderEmail(template, valuesFor({ firstName: req.user.firstName || "Aline", lastName: req.user.lastName }, await storeUrl()));
    res.json({ data: { ...email, html: forBrowser(email.html) } });
};

exports.send = async (req, res) => {
    try {
        const body = req.body || {};
        const { template, error } = composeTemplate(body);
        if (error) return res.status(400).json({ message: error });

        let users, audience, filter;
        if (body.testEmail) {
            if (!EMAIL_RE.test(body.testEmail)) return res.status(400).json({ message: "Enter a valid email for the test." });
            users = [{ email: body.testEmail, firstName: req.user.firstName }];
            audience = "test";
        } else if (Array.isArray(body.userIds) && body.userIds.length) {
            const ids = body.userIds.filter((id) => /^[a-f\d]{24}$/i.test(String(id))).slice(0, MAX_RECIPIENTS);
            users = await User.find({ _id: { $in: ids }, email: { $regex: "@" }, deletedAt: { $exists: false } }).select("firstName lastName email").lean();
            audience = "selected";
        } else if (body.filter && typeof body.filter === "object") {
            filter = cleanFilter(body.filter);
            const count = await User.countDocuments(recipientQuery(filter));
            if (count > MAX_RECIPIENTS) return res.status(400).json({ message: `This filter matches ${count} people. Narrow it to ${MAX_RECIPIENTS} or fewer and send in parts.` });
            users = await User.find(recipientQuery(filter)).select("firstName lastName email").lean();
            audience = "filter";
        } else {
            return res.status(400).json({ message: "Choose at least one person to send to." });
        }
        users = users.filter((u) => EMAIL_RE.test(u.email || ""));
        if (!users.length) return res.status(400).json({ message: "None of the chosen people has an email address." });

        const campaign = await EmailCampaign.create({
            templateId: template.id, subject: template.subject, heading: template.heading, body: template.body,
            ctaLabel: template.ctaLabel, ctaUrl: template.ctaUrl, audience, filter, total: users.length, sentBy: req.user.id,
        });
        await AuditLog.create({ actorId: req.user.id, actorRole: req.user.role, action: "email_campaign_sent", targetType: "EmailCampaign", targetId: campaign._id, metadata: { templateId: template.id, total: users.length, audience } }).catch(() => {});
        const url = await storeUrl();

        if (users.length <= INLINE_LIMIT) {
            const result = await deliver(campaign, template, users, url);
            if (!result.sent) {
                const reason = emailService.lastEmailFailure?.() || "";
                return res.status(502).json({ message: `The email could not be sent.${reason ? ` ${reason}` : " Check the Connection box at the top of this page."}`, data: { ...campaign.toObject(), ...result, reason } });
            }
            return res.json({ message: result.failed ? `Sent to ${result.sent}; ${result.failed} could not be reached.` : `Sent to ${result.sent} ${result.sent === 1 ? "person" : "people"}.`, data: { ...campaign.toObject(), ...result } });
        }
        deliver(campaign, template, users, url).catch((err) => {
            console.error("Email campaign stopped:", err.message);
            EmailCampaign.updateOne({ _id: campaign._id }, { status: "failed", finishedAt: new Date() }).catch(() => {});
        });
        res.status(202).json({ message: `Sending to ${users.length} people. You can follow it in "Recent sends".`, data: campaign });
    } catch (error) {
        res.status(500).json({ message: "Could not send the email." });
    }
};

exports.history = async (_req, res) => {
    try {
        const data = await EmailCampaign.find({}).sort({ createdAt: -1 }).limit(30).populate("sentBy", "firstName lastName").lean();
        res.json({ data });
    } catch (error) {
        res.status(500).json({ message: "Could not load recent sends." });
    }
};

exports._internal = { recipientQuery, composeTemplate };
