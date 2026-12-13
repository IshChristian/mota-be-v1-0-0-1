/**
 * MOTA's branded email layout: a flat white header with the MOTA and Tian Group logos,
 * a red brand line, the message, a support box, the footer banner and the legal lines.
 *
 * Logos and the footer are embedded in the email (cid: images), not loaded from the server,
 * so they show even while the server is asleep. emailService attaches only the images an
 * email uses (see brandAttachments).
 */
const fs = require("fs");
const path = require("path");

const WEB_URL = "https://motaapp.tiangroupinv.rw";
const PRIVACY_URL = `${WEB_URL}/info/privacy`;
const TERMS_URL = `${WEB_URL}/info/terms`;
const SUPPORT = { phone: "0733 700 075", phoneHref: "tel:+250733700075", whatsapp: "0791 364 641", whatsappHref: "https://wa.me/250791364641", email: "tiangroupinnovation@gmail.com" };
const COMPANY = "Tian Group Innovation Ltd · TIN 128135743 · Kigali, Rwanda";

const RED = "#E63946";
const INK = "#111827";
const MUTED = "#6B7280";
const FONT = "'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const IMAGES = {
    "mota-logo": { file: "mota-logo.png", type: "image/png" },
    "tian-logo": { file: "tian-logo.png", type: "image/png" },
    "mota-footer": { file: "footer.jpg", type: "image/jpeg" },
};
const imageCache = new Map();

/** The inline image attachments an email's HTML refers to (cid:mota-logo etc.). */
function brandAttachments(html) {
    if (!html || !html.includes("cid:")) return [];
    return Object.entries(IMAGES).filter(([cid]) => html.includes(`cid:${cid}`)).map(([cid, image]) => {
        if (!imageCache.has(cid)) imageCache.set(cid, fs.readFileSync(path.join(__dirname, "..", "assets", "email", image.file)));
        return { filename: image.file, content: imageCache.get(cid), cid, contentType: image.type, contentDisposition: "inline" };
    });
}

const escapeHtml = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** A red call-to-action button (any http(s) or app link). */
const button = (label, url) => (label && url
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 6px"><tr><td bgcolor="${RED}" style="background:${RED};border-radius:6px"><a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;padding:15px 30px;font-family:${FONT};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;letter-spacing:.3px">${escapeHtml(label)} &rarr;</a></td></tr></table>`
    : "");

/** A highlighted box, e.g. for a one-time code. */
const codeBox = (code, caption = "") => `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 8px"><tr><td style="background:#FEF2F2;border:1px solid #FECACA;border-left:4px solid ${RED};padding:16px 26px">
<div style="font-family:Consolas,'Courier New',monospace;font-size:32px;font-weight:700;letter-spacing:10px;color:${INK}">${escapeHtml(code)}</div>
${caption ? `<div style="font-family:${FONT};font-size:12px;color:${MUTED};padding-top:6px">${escapeHtml(caption)}</div>` : ""}</td></tr></table>`;

/** Plain paragraphs from text (blank line = new paragraph). */
const paragraphs = (text) => String(text || "").trim().split(/\n{2,}/).filter(Boolean)
    .map((p) => `<p style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:1.7;color:#374151">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("");

/**
 * The full branded email.
 * @param {object} o
 * @param {string} [o.eyebrow]   small red label above the title, e.g. "Account security"
 * @param {string} [o.heading]   the title
 * @param {string} [o.preheader] inbox preview text
 * @param {string} o.bodyHtml    the message (already safe HTML)
 * @param {string} [o.reason]    why the person gets this email (shown in the small print)
 */
function brandedEmail({ eyebrow = "", heading = "", preheader = "", bodyHtml = "", reason = "You are receiving this email because you have a MOTA account." }) {
    const year = new Date().getFullYear();
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>${escapeHtml(heading || "MOTA")}</title>
<style>
.mota-content h1,.mota-content h2{margin:0 0 16px;font-family:${FONT};font-size:22px;line-height:1.3;color:${INK}}
.mota-content h3{margin:18px 0 10px;font-family:${FONT};font-size:17px;color:${INK}}
.mota-content p,.mota-content li{font-family:${FONT};font-size:15px;line-height:1.7;color:#374151}
.mota-content a{color:${RED}}
@media (max-width:620px){.mota-pad{padding-left:22px!important;padding-right:22px!important}.mota-help td{display:block!important;width:100%!important;padding:6px 0!important}}
</style></head>
<body data-mota-email="1" style="margin:0;padding:0;background:#F3F4F6">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#F3F4F6">${escapeHtml(preheader || heading)}&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F3F4F6" style="background:#F3F4F6"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff">

<tr><td class="mota-pad" style="padding:22px 36px;background:#ffffff">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    <td align="left" valign="middle"><a href="${WEB_URL}" target="_blank"><img src="cid:mota-logo" width="159" height="36" alt="MOTA" style="display:block;border:0;width:159px;height:36px"></a></td>
    <td align="right" valign="middle">
      <div style="font-family:${FONT};font-size:9px;letter-spacing:1.5px;text-transform:uppercase;color:#9CA3AF;padding-bottom:3px">A product of</div>
      <img src="cid:tian-logo" width="122" height="29" alt="Tian Group Innovation" style="display:inline-block;border:0;width:122px;height:29px">
    </td>
  </tr></table>
</td></tr>
<tr><td style="height:4px;line-height:4px;font-size:0;background:${RED}">&nbsp;</td></tr>
<tr><td style="height:2px;line-height:2px;font-size:0;background:${INK}">&nbsp;</td></tr>

<tr><td class="mota-pad mota-content" style="padding:36px 36px 12px">
  ${eyebrow ? `<div style="font-family:${FONT};font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:${RED};padding-bottom:10px">${escapeHtml(eyebrow)}</div>` : ""}
  ${heading ? `<h1 style="margin:0 0 20px;font-family:${FONT};font-size:26px;line-height:1.25;font-weight:800;color:${INK}">${escapeHtml(heading)}</h1>` : ""}
  ${bodyHtml}
  <p style="margin:24px 0 0;font-family:${FONT};font-size:15px;line-height:1.6;color:#374151">Thank you,<br><b style="color:${INK}">The MOTA team</b></p>
</td></tr>

<tr><td class="mota-pad" style="padding:24px 36px 32px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F9FAFB;border:1px solid #E5E7EB"><tr><td style="padding:18px 20px">
    <div style="font-family:${FONT};font-size:13px;font-weight:700;color:${INK};padding-bottom:10px">Need help? We're here every day.</div>
    <table role="presentation" class="mota-help" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td width="33%" valign="top" style="font-family:${FONT};font-size:12px;line-height:1.5;color:${MUTED};padding-right:8px"><b style="color:${INK}">Call</b><br><a href="${SUPPORT.phoneHref}" style="color:${RED};text-decoration:none">${SUPPORT.phone}</a></td>
      <td width="33%" valign="top" style="font-family:${FONT};font-size:12px;line-height:1.5;color:${MUTED};padding-right:8px"><b style="color:${INK}">WhatsApp</b><br><a href="${SUPPORT.whatsappHref}" style="color:${RED};text-decoration:none">${SUPPORT.whatsapp}</a></td>
      <td width="34%" valign="top" style="font-family:${FONT};font-size:12px;line-height:1.5;color:${MUTED}"><b style="color:${INK}">Email</b><br><a href="mailto:${SUPPORT.email}" style="color:${RED};text-decoration:none">${SUPPORT.email}</a></td>
    </tr></table>
  </td></tr></table>
</td></tr>

<tr><td style="font-size:0;line-height:0"><a href="${WEB_URL}" target="_blank"><img src="cid:mota-footer" width="600" alt="MOTA · Move. Earn. Grow. · Every trip counts." style="display:block;border:0;width:100%;max-width:600px;height:auto"></a></td></tr>

<tr><td class="mota-pad" style="padding:20px 36px 26px;background:#111111">
  <p style="margin:0 0 8px;font-family:${FONT};font-size:11px;line-height:1.6;color:#9CA3AF">${escapeHtml(reason)} MOTA will never ask for your password or PIN by email, SMS or phone.</p>
  <p style="margin:0;font-family:${FONT};font-size:11px;line-height:1.6;color:#9CA3AF">&copy; ${year} MOTA · ${COMPANY}<br>
  <a href="${WEB_URL}" style="color:#E5E7EB;text-decoration:underline">Open MOTA</a> &nbsp;·&nbsp; <a href="${PRIVACY_URL}" style="color:#E5E7EB;text-decoration:underline">Privacy</a> &nbsp;·&nbsp; <a href="${TERMS_URL}" style="color:#E5E7EB;text-decoration:underline">Terms</a></p>
</td></tr>

</table></td></tr></table></body></html>`;
}

/** The same email with its cid: images as data: URLs, for showing in a browser (admin preview). */
const forBrowser = (html) => brandAttachments(html).reduce((out, file) => out.split(`cid:${file.cid}`).join(`data:${file.contentType};base64,${file.content.toString("base64")}`), html);

/** Puts a plain HTML fragment (older emails, e.g. receipts) inside the branded layout. */
const wrapFragment = (fragmentHtml, subject = "") => brandedEmail({ preheader: subject, bodyHtml: fragmentHtml });

module.exports = { brandedEmail, wrapFragment, forBrowser, brandAttachments, button, codeBox, paragraphs, escapeHtml, WEB_URL, SUPPORT };
