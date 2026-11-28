// Emails the MOTA team when someone creates an account.
// SIGNUP_ALERT_EMAIL overrides the address (comma-separated for several; empty turns it off).
const { sendEmail } = require("./emailService");

const DEFAULT_TO = "tiangroupinnovation@gmail.com";
const ROLE_LABEL = { client: "passenger", passenger: "passenger", driver: "driver", agent: "agent" };
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const kigaliTime = (date) => new Date(date).toLocaleString("en-GB", { timeZone: "Africa/Kigali", dateStyle: "medium", timeStyle: "short" });

const recipients = () => {
    if (process.env.SIGNUP_ALERT_EMAIL !== undefined) return process.env.SIGNUP_ALERT_EMAIL.trim();
    return process.env.NODE_ENV === "test" ? "" : DEFAULT_TO;
};

/** Never throws; returns whether the email went out. */
const notifyNewSignup = async (user) => {
    try {
        const to = recipients();
        if (!to || !user) return false;
        const User = require("../models/User");
        const role = ROLE_LABEL[user.role] || user.role || "user";
        const roleQuery = role === "passenger" ? { role: { $in: ["client", "passenger"] } } : { role: user.role };
        const [sameRole, all] = await Promise.all([User.countDocuments(roleQuery), User.countDocuments({})]);
        const name = `${user.firstName || ""} ${user.lastName || ""}`.trim() || "(no name)";
        const rows = [
            ["Name", name],
            ["Account type", role],
            ["Phone", user.phone || "—"],
            ["Email", user.email || "—"],
            ["Joined", `${kigaliTime(user.createdAt || Date.now())} (Kigali)`],
            ["Referred", user.referredBy ? "Yes, with a referral code" : "No"],
            ["Next step", role === "driver" ? "Documents (KYC), registration fee, then staff approval" : "Can book rides now"],
            [`All ${role}s`, sameRole.toLocaleString("en-US")],
            ["All accounts", all.toLocaleString("en-US")],
        ];
        const subject = `New MOTA ${role}: ${name}`;
        const text = `A new ${role} joined MOTA.\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}`;
        const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#141414"><p>A new <b>${escapeHtml(role)}</b> joined MOTA.</p><table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="color:#666">${escapeHtml(k)}</td><td><b>${escapeHtml(v)}</b></td></tr>`).join("")}</table></div>`;
        return await sendEmail(to, subject, text, html);
    } catch (error) {
        console.error("Sign-up alert failed:", error.message);
        return false;
    }
};

module.exports = { notifyNewSignup };
