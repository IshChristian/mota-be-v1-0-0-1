// Every email is written by nodemailer. Routes are tried in order until one delivers:
// 1. Gmail over HTTPS (GMAIL_CLIENT_ID + GMAIL_CLIENT_SECRET + GMAIL_REFRESH_TOKEN): MOTA's own
//    Gmail account, no email company in between. Works on Render's free plan, which blocks
//    the SMTP ports 25, 465 and 587 but not HTTPS. Set it up with scripts/gmailAuth.js.
// 2. Brevo's HTTPS API, only if BREVO_API_KEY is set (optional; leave it unset to not use Brevo).
// 3. The configured SMTP port, then the provider's other port.
const nodemailer = require("nodemailer");
const { wrapFragment, brandAttachments } = require("./emailLayout");

const ALTERNATE_PORTS = [
    [/(^|\.)gmail\.com$/i, [587, 465]],
    [/(^|\.)brevo\.com$|(^|\.)sendinblue\.com$|(^|\.)mailgun\.org$|(^|\.)sendgrid\.net$|(^|\.)postmarkapp\.com$|(^|\.)smtp2go\.com$/i, [587, 2525]],
];
// Could not talk to the server at all: worth trying another route.
// (A wrong password or refused recipient fails the same way everywhere.)
const UNREACHABLE = new Set(["ETIMEDOUT", "ECONNECTION", "ESOCKET", "EDNS", "ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH"]);

const host = () => process.env.SMTP_HOST || "smtp.gmail.com";

const fromAddress = () => {
    const configured = process.env.SMTP_FROM_EMAIL || "MOTA <no-reply@mota.rw>";
    // Gmail only sends as the signed-in account (it rewrites anything else, which hurts delivery).
    const gmailSender = process.env.GMAIL_SENDER || process.env.SMTP_USER;
    if (gmailApiReady() && gmailSender) return { name: "MOTA", address: gmailSender };
    if (!process.env.BREVO_API_KEY && /(^|\.)gmail\.com$/i.test(host()) && process.env.SMTP_USER) return { name: "MOTA", address: process.env.SMTP_USER };
    const match = configured.match(/^\s*"?(.*?)"?\s*<(.+)>\s*$/);
    return match ? { name: match[1] || "MOTA", address: match[2] } : { name: "MOTA", address: configured.trim() };
};

const gmailApiReady = () => Boolean(process.env.GMAIL_CLIENT_ID && process.env.GMAIL_CLIENT_SECRET && process.env.GMAIL_REFRESH_TOKEN);
let gmailToken = null; // { value, expiresAt, refresh }

/** A short-lived Gmail access token from the long-lived refresh token (cached until a minute before expiry). */
async function gmailAccessToken() {
    if (gmailToken && gmailToken.refresh === process.env.GMAIL_REFRESH_TOKEN && gmailToken.expiresAt > Date.now() + 60000) return gmailToken.value;
    const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: process.env.GMAIL_CLIENT_ID, client_secret: process.env.GMAIL_CLIENT_SECRET, refresh_token: process.env.GMAIL_REFRESH_TOKEN, grant_type: "refresh_token" }).toString(),
        signal: AbortSignal.timeout(8000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.access_token) {
        gmailToken = null;
        // invalid_grant = the refresh token was revoked or expired: run scripts/gmailAuth.js again.
        throw new Error(`Gmail sign-in refused (${response.status} ${body.error || ""}). Run scripts/gmailAuth.js for a new GMAIL_REFRESH_TOKEN.`);
    }
    gmailToken = { value: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000, refresh: process.env.GMAIL_REFRESH_TOKEN };
    return gmailToken.value;
}

/** A nodemailer transport: nodemailer builds the email, Gmail's API sends it over HTTPS. */
const gmailTransport = {
    name: "gmail-api",
    version: "1.0.0",
    send(mail, callback) {
        mail.message.build(async (buildError, raw) => {
            if (buildError) return callback(buildError);
            try {
                const token = await gmailAccessToken();
                const response = await fetch("https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media", {
                    method: "POST",
                    headers: { Authorization: `Bearer ${token}`, "Content-Type": "message/rfc822" },
                    body: raw,
                    signal: AbortSignal.timeout(raw.length > 1000000 ? 120000 : 10000),
                });
                if (!response.ok) throw new Error(`Gmail refused the email (${response.status}): ${(await response.text()).slice(0, 300)}`);
                const sent = await response.json().catch(() => ({}));
                callback(null, { messageId: sent.id, accepted: [mail.data.to], rejected: [] });
            } catch (error) { callback(error); }
        });
    },
};

/** A nodemailer transport that hands the message to Brevo over HTTPS. */
const brevoTransport = {
    name: "brevo-https",
    version: "1.0.0",
    send(mail, callback) {
        const { from, to, subject, text, html, attachments } = mail.data;
        const recipients = String(to).split(",").map((email) => email.trim()).filter(Boolean).map((email) => ({ email }));
        const attachment = (attachments || []).map((file) => ({ name: file.filename, content: Buffer.from(file.content).toString("base64") }));
        fetch("https://api.brevo.com/v3/smtp/email", {
            method: "POST",
            headers: { "api-key": process.env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ sender: { name: from.name, email: from.address }, to: recipients, subject, ...(html ? { htmlContent: html } : {}), ...(text ? { textContent: text } : {}), ...(attachment.length ? { attachment } : {}) }),
            // Large attachments (the daily backup) need longer than a verification code.
            signal: AbortSignal.timeout(attachment.length ? 120000 : 8000),
        }).then(async (response) => {
            if (!response.ok) throw new Error(`Brevo refused the email (${response.status}): ${await response.text()}`);
            callback(null, { accepted: [to], rejected: [] });
        }).catch((error) => callback(error));
    },
};

const smtpRoute = (port, secure) => ({
    name: `smtp ${host()}:${port}`,
    create: () => nodemailer.createTransport({
        host: host(),
        port,
        secure,
        auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
        // Two SMTP routes must both be able to fail inside the app's 30 s request timeout.
        dnsTimeout: 3000,
        connectionTimeout: 6000,
        greetingTimeout: 6000,
        socketTimeout: 10000,
    }),
});

let lastGood = null;

const routes = () => {
    const list = [];
    if (gmailApiReady()) list.push({ name: "gmail https", create: () => nodemailer.createTransport(gmailTransport) });
    if (process.env.BREVO_API_KEY) list.push({ name: "brevo https", create: () => nodemailer.createTransport(brevoTransport) });
    const port = Number(process.env.SMTP_PORT) || 587;
    list.push(smtpRoute(port, process.env.SMTP_SECURE === "true" || port === 465));
    const others = ALTERNATE_PORTS.find(([pattern]) => pattern.test(host()))?.[1] || [];
    for (const other of others) if (other !== port) { list.push(smtpRoute(other, other === 465)); break; }
    // The route that worked last time goes first, so a blocked port is not retried for every email.
    return list.sort((a, b) => Number(b.name === lastGood) - Number(a.name === lastGood));
};

/**
 * Never throws: returns false when the email was not sent.
 * `to` may list several addresses separated by commas. `options.attachments` is
 * [{ filename, content: Buffer }].
 */
const GMAIL_SETUP = "Set up Gmail over HTTPS: run scripts/gmailAuth.js on a laptop, put GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN on Render, and restart the service.";

/**
 * Turns the errors of the routes that were tried into one plain sentence for staff.
 * `errors` is [{ route, code, message }].
 */
const explainEmailProblem = (errors) => {
    if (!errors.length) return "";
    const gmail = errors.find((e) => e.route === "gmail https");
    if (gmail) return `Gmail did not accept the email: ${gmail.message}`;
    const brevo = errors.find((e) => e.route.startsWith("brevo"));
    const smtp = errors.filter((e) => e.route.startsWith("smtp"));
    if (smtp.length && smtp.every((e) => UNREACHABLE.has(e.code) || /timeout|timed out/i.test(e.message))) {
        return `This server cannot reach the email server (${host()}). Hosts like Render's free plan block the email ports 25, 465 and 587.${brevo ? ` Brevo also failed: ${brevo.message}.` : ""} ${GMAIL_SETUP}`;
    }
    const auth = smtp.find((e) => e.code === "EAUTH");
    if (auth) return `The email server refused the sign-in for ${process.env.SMTP_USER || "SMTP_USER"}. For Gmail, SMTP_PASS must be an app password (Google Account > Security > App passwords).`;
    const first = errors[0];
    return `${first.route}: ${[first.code, first.message].filter(Boolean).join(" ")}`;
};

let lastFailure = "";
/** Why the most recent email that could not be sent failed (empty if none failed yet). */
const lastEmailFailure = () => lastFailure;

/**
 * Never throws: returns false when the email was not sent.
 * `to` may list several addresses separated by commas. `options.attachments` is
 * [{ filename, content: Buffer }].
 */
const sendEmail = async (to, subject, text, html, options = {}) => {
    // Every email to people gets MOTA's branded layout; full documents (daily report) and
    // emails sent with { layout: false } (backups) are sent as they are.
    if (html && options.layout !== false && !/<html|<body/i.test(html)) html = wrapFragment(html, subject);
    const files = [...(options.attachments || []), ...brandAttachments(html)];
    const attachments = files.length ? files : undefined;
    const errors = [];
    const fail = () => { lastFailure = explainEmailProblem(errors); return false; };
    for (const route of routes()) {
        const transport = route.create();
        try {
            await transport.sendMail({ from: fromAddress(), to, subject, text, html, ...(attachments ? { attachments } : {}) });
            lastGood = route.name;
            return true;
        } catch (error) {
            console.error(`Email not sent over ${route.name}:`, error.code || "", error.message);
            errors.push({ route: route.name, code: error.code || "", message: error.message || String(error) });
            if (!/https$/.test(route.name) && !UNREACHABLE.has(error.code)) return fail();
        } finally { transport.close(); }
    }
    return fail();
};

/** Which routes this server can use, without sending anything. Never includes credentials. */
const checkEmail = async () => Promise.all(routes().map(async (route) => {
    if (route.name === "gmail https") {
        try { await gmailAccessToken(); return { route: route.name, ok: true }; }
        catch (error) { return { route: route.name, ok: false, error: error.message }; }
    }
    if (route.name.startsWith("brevo")) {
        try {
            const response = await fetch("https://api.brevo.com/v3/account", { headers: { "api-key": process.env.BREVO_API_KEY }, signal: AbortSignal.timeout(8000) });
            return { route: route.name, ok: response.ok, ...(response.ok ? {} : { error: `HTTP ${response.status}` }) };
        } catch (error) { return { route: route.name, ok: false, error: error.message }; }
    }
    const transport = route.create();
    try { await transport.verify(); return { route: route.name, ok: true }; }
    catch (error) { return { route: route.name, ok: false, code: error.code || "", error: [error.code, error.message].filter(Boolean).join(": ") }; }
    finally { transport.close(); }
}));

/** checkEmail() plus one plain sentence on what to do when no route works. */
const emailStatus = async () => {
    const routes = await checkEmail();
    const working = routes.find((r) => r.ok);
    const advice = working ? "" : explainEmailProblem(routes.map((r) => ({ route: r.route, code: r.code || "", message: String(r.error || "").replace(/^[A-Z]+: /, "") })));
    return { ok: Boolean(working), route: working?.route || null, gmailHttps: gmailApiReady(), routes, advice };
};

module.exports = { sendEmail, checkEmail, emailStatus, explainEmailProblem, lastEmailFailure };
