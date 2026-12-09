/**
 * Ready-made emails the admin panel can send to one or many users (admin → Email delivery).
 * Every text can be edited before sending. {{firstName}} and {{storeUrl}} are filled per user.
 */
const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.tiangroupinnovation.mota";
const WEBSITE_URL = "https://mota.africa";
const SUPPORT_PHONE = "0733 700 075";
const SUPPORT_WHATSAPP = "0791 364 641";

const TEMPLATES = [
    {
        id: "rate_mota", name: "Rate MOTA", icon: "star", audience: "Everyone",
        subject: "{{firstName}}, how is MOTA working for you?",
        heading: "Tell us how we're doing",
        body: "Hi {{firstName}},\n\nThank you for riding with MOTA. Your opinion helps us make every trip better for you and for our drivers.\n\nIt takes less than a minute: tap the button below and leave us a rating and a short review.",
        ctaLabel: "Rate MOTA", ctaUrl: "{{storeUrl}}",
    },
    {
        id: "update_coming", name: "Update is coming", icon: "clock", audience: "Everyone",
        subject: "A new MOTA update is on its way",
        heading: "Something new is coming",
        body: "Hi {{firstName}},\n\nWe're getting a new version of MOTA ready for you, with faster booking, clearer prices and many small fixes.\n\nWhen it's out, the app will remind you to update. Nothing to do for now; keep riding as usual.",
        ctaLabel: "Visit mota.africa", ctaUrl: WEBSITE_URL,
    },
    {
        id: "update_available", name: "Update now", icon: "download", audience: "Everyone",
        subject: "The new MOTA is here: update now",
        heading: "Your new MOTA is ready",
        body: "Hi {{firstName}},\n\nA new version of MOTA is now available. Update the app to get the latest features, better safety and the newest fixes.\n\nIt only takes a moment from the store.",
        ctaLabel: "Update MOTA", ctaUrl: "{{storeUrl}}",
    },
    {
        id: "welcome", name: "Welcome", icon: "smile", audience: "New users",
        subject: "Welcome to MOTA, {{firstName}}",
        heading: "Welcome to MOTA",
        body: "Hi {{firstName}},\n\nWe're happy to have you. With MOTA you can book a moto or a car, send a parcel and even plan a house move, all at clear prices.\n\nIf you ever need help, our support team is one call away.",
        ctaLabel: "Open MOTA", ctaUrl: "{{storeUrl}}",
    },
    {
        id: "finish_verification", name: "Finish driver verification", icon: "shield", audience: "Drivers",
        subject: "{{firstName}}, you're 3 short steps from driving with MOTA",
        heading: "Finish your verification",
        body: "Hi {{firstName}},\n\nYou started signing up to drive with MOTA. Finish the 3 short steps (you, your licence, your vehicle) and you can go online and start earning the same day.\n\nPrivate car owners don't need a transport permit. Your progress is saved, so you continue where you stopped.",
        ctaLabel: "Continue verification", ctaUrl: "{{storeUrl}}",
    },
    {
        id: "new_feature", name: "New feature", icon: "sparkles", audience: "Everyone",
        subject: "New in MOTA: house moving made simple",
        heading: "Moving house? MOTA can help",
        body: "Hi {{firstName}},\n\nMOTA HomeMove brings a truck and a careful team to your door. Tell us where you're moving, we visit to see your things, and you get one clear price.\n\nOpen the app and choose HomeMove to start.",
        ctaLabel: "Plan a move", ctaUrl: `${WEBSITE_URL}/move/`,
    },
    {
        id: "promo_offer", name: "Special offer", icon: "gift", audience: "Passengers",
        subject: "A small gift from MOTA, {{firstName}}",
        heading: "Your next ride is on us (almost)",
        body: "Hi {{firstName}},\n\nAs a thank you, here is a promo code for your next ride: MOTA-GIFT.\n\nEnter it on the payment screen before you confirm. The offer is for a limited time.",
        ctaLabel: "Book a ride", ctaUrl: "{{storeUrl}}",
    },
    {
        id: "maintenance", name: "Planned maintenance", icon: "tool", audience: "Everyone",
        subject: "MOTA will be briefly unavailable",
        heading: "Short planned maintenance",
        body: "Hi {{firstName}},\n\nWe are improving our systems. MOTA may be unavailable for a short time on [date] between [start time] and [end time].\n\nPlease plan your trips around this time. Thank you for your patience.",
        ctaLabel: "", ctaUrl: "",
    },
    {
        id: "safety_tips", name: "Safety tips", icon: "heart", audience: "Everyone",
        subject: "Ride safe with MOTA",
        heading: "Your safety comes first",
        body: "Hi {{firstName}},\n\nA few simple habits keep every trip safe:\n• Always check the plate number before you get on.\n• Wear the helmet your driver gives you.\n• Share your trip with someone you trust from the app.\n• If anything feels wrong, call MOTA support at once.",
        ctaLabel: "", ctaUrl: "",
    },
    {
        id: "we_miss_you", name: "We miss you", icon: "user", audience: "Inactive users",
        subject: "We miss you, {{firstName}}",
        heading: "It's been a while",
        body: "Hi {{firstName}},\n\nWe haven't seen you on MOTA for some time. Drivers are close by in Kigali, prices are clear before you book, and you can pay with MoMo.\n\nCome back for your next trip.",
        ctaLabel: "Book a ride", ctaUrl: "{{storeUrl}}",
    },
    {
        id: "holiday_greetings", name: "Holiday greetings", icon: "sun", audience: "Everyone",
        subject: "Happy holidays from all of us at MOTA",
        heading: "Happy holidays, {{firstName}}",
        body: "Hi {{firstName}},\n\nThank you for moving with MOTA this year. We wish you and your family joyful holidays and a safe and happy new year.\n\nWe'll be on the road with you all season.",
        ctaLabel: "", ctaUrl: "",
    },
    {
        id: "custom", name: "Blank email", icon: "edit", audience: "Anyone",
        subject: "", heading: "", body: "Hi {{firstName}},\n\n", ctaLabel: "", ctaUrl: "",
    },
];

const escapeHtml = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fill = (text, values) => String(text ?? "").replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key) => values[key] ?? "");
const safeUrl = (url) => (/^https:\/\/[^\s"'<>]+$/i.test(url) ? url : "");

/** Builds the subject, plain text and branded HTML for one person. */
function renderEmail(template, values) {
    const subject = fill(template.subject, values).trim() || "A message from MOTA";
    const heading = fill(template.heading, values).trim();
    const body = fill(template.body, values).trim();
    const ctaLabel = fill(template.ctaLabel, values).trim();
    const ctaUrl = safeUrl(fill(template.ctaUrl, values).trim());
    const paragraphs = body.split(/\n{2,}/).map((p) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.65;color:#334155">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("");
    const button = ctaLabel && ctaUrl
        ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 4px"><tr><td style="border-radius:12px;background:#c8f04b"><a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:14px 26px;font-size:15px;font-weight:700;color:#081019;text-decoration:none">${escapeHtml(ctaLabel)}</a></td></tr></table>`
        : "";
    const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#eef2f6;font-family:Segoe UI,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef2f6;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:18px;overflow:hidden">
<tr><td style="background:#081019;padding:22px 28px"><span style="font-size:22px;font-weight:800;letter-spacing:2px;color:#c8f04b">MOTA</span><span style="font-size:12px;color:#94a3b8;padding-left:10px">Move with MOTA</span></td></tr>
<tr><td style="padding:30px 28px 10px">${heading ? `<h1 style="margin:0 0 18px;font-size:22px;line-height:1.3;color:#081019">${escapeHtml(heading)}</h1>` : ""}${paragraphs}${button}</td></tr>
<tr><td style="padding:18px 28px 26px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.6;color:#64748b">Need help? Call MOTA support on ${SUPPORT_PHONE} or WhatsApp ${SUPPORT_WHATSAPP}.<br>Tian Group Innovation Ltd · Kigali, Rwanda · <a href="${WEBSITE_URL}" style="color:#64748b">mota.africa</a></td></tr>
</table></td></tr></table></body></html>`;
    const text = [heading, body, ctaLabel && ctaUrl ? `${ctaLabel}: ${ctaUrl}` : "", `Need help? Call MOTA support on ${SUPPORT_PHONE}.`].filter(Boolean).join("\n\n");
    return { subject, html, text };
}

module.exports = { TEMPLATES, renderEmail, PLAY_STORE_URL, WEBSITE_URL };
