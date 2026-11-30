// Emails the MOTA team when someone sends a HomeMove request from the website without an account,
// so the team can call them back quickly. MOVE_ALERT_EMAIL overrides the address
// (comma-separated for several; empty turns it off).
const { sendEmail } = require("./emailService");

const DEFAULT_TO = "tiangroupinnovation@gmail.com";
const SIZE = { few_items: "A few items", one_bedroom: "Studio or 1 bedroom", two_bedroom: "2–3 bedrooms", four_plus: "4+ bedrooms", office: "Office" };
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const kigaliDay = (date) => new Date(date).toLocaleDateString("en-GB", { timeZone: "Africa/Kigali", dateStyle: "medium" });

const recipients = () => {
    if (process.env.MOVE_ALERT_EMAIL !== undefined) return process.env.MOVE_ALERT_EMAIL.trim();
    return process.env.NODE_ENV === "test" ? "" : DEFAULT_TO;
};

/** Never throws; returns whether the email went out. */
const notifyNewGuestMove = async (move) => {
    try {
        const to = recipients();
        if (!to || !move) return false;
        const check = move.wantsVisit ? "Home visit (10,000 RWF, paid on site)" : move.onlineMeeting ? "Online meeting (they book on Calendly)" : "None, suggest a truck";
        const rows = [
            ["Name", move.guest?.name || "—"],
            ["Phone", move.contactPhone],
            ["Email", move.guest?.email || "—"],
            ["From", move.from?.name],
            ["To", move.to?.name],
            ["Home size", SIZE[move.homeSize] || move.homeSize],
            ["Moving date", move.moveDate ? kigaliDay(move.moveDate) : "Not given"],
            ["Check", check],
            ["Notes", move.notes || "—"],
            ["Source", [move.source, move.campaign].filter(Boolean).join(" / ") || "website"],
        ];
        const subject = `New HomeMove request ${move.ref}: ${move.from?.name} → ${move.to?.name}`;
        const text = `A new HomeMove request came from the website (no account). Call them to confirm the price.\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}`;
        const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#141414"><p>A new <b>HomeMove request ${escapeHtml(move.ref)}</b> came from the website (no account). Call them to confirm the price.</p><table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="color:#666">${escapeHtml(k)}</td><td><b>${escapeHtml(v)}</b></td></tr>`).join("")}</table></div>`;
        return await sendEmail(to, subject, text, html);
    } catch (error) {
        console.error("HomeMove alert failed:", error.message);
        return false;
    }
};

module.exports = { notifyNewGuestMove };
