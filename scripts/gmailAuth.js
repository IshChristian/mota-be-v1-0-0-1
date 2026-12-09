#!/usr/bin/env node
// One-time setup so the backend can send email from MOTA's own Gmail account over HTTPS
// (no SMTP ports, no email company). Run on your laptop, not on Render:
//
//   GMAIL_CLIENT_ID=... GMAIL_CLIENT_SECRET=... node scripts/gmailAuth.js
//
// 1. In Google Cloud Console (signed in as the Gmail account that will send):
//    - create a project, enable "Gmail API";
//    - OAuth consent screen: External, add your Gmail as a test user, then press
//      "Publish app" (In production). In "Testing" the token stops working after 7 days.
//    - Credentials > Create OAuth client ID > "Desktop app". Copy the ID and secret.
// 2. Run this script, open the link, sign in with that Gmail account and allow "Send email".
//    Google warns the app is unverified: choose Advanced > Go to (your app).
// 3. Put the three printed values on Render (Environment) and restart the service.
const http = require("http");

const clientId = process.env.GMAIL_CLIENT_ID, clientSecret = process.env.GMAIL_CLIENT_SECRET;
if (!clientId || !clientSecret) {
    console.error("Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET first (see the comment at the top of this file).");
    process.exit(1);
}
const PORT = 53682, redirectUri = `http://127.0.0.1:${PORT}`;
const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: "code",
    scope: "https://www.googleapis.com/auth/gmail.send", access_type: "offline", prompt: "consent",
});

const server = http.createServer(async (req, res) => {
    const code = new URL(req.url, redirectUri).searchParams.get("code");
    if (!code) { res.end("No code in this request. Use the link printed in the terminal."); return; }
    const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }).toString(),
    });
    const body = await response.json();
    if (!body.refresh_token) {
        res.end("Google did not return a refresh token. See the terminal.");
        console.error("No refresh token:", body);
    } else {
        res.end("Done. You can close this tab and go back to the terminal.");
        console.log("\nPut these on Render (Environment), then restart:\n");
        console.log(`GMAIL_CLIENT_ID=${clientId}`);
        console.log(`GMAIL_CLIENT_SECRET=${clientSecret}`);
        console.log(`GMAIL_REFRESH_TOKEN=${body.refresh_token}`);
        console.log("GMAIL_SENDER=<the Gmail address you signed in with>\n");
    }
    server.close();
});
server.listen(PORT, "127.0.0.1", () => console.log(`Open this link and allow "Send email":\n\n${url}\n`));
