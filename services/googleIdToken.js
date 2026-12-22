// Checks a Google Sign-In ID token (a JWT signed by Google) without extra packages:
// Google's public keys come from its JWKS endpoint and jsonwebtoken checks the signature,
// expiry, issuer and audience (our OAuth client IDs, GOOGLE_CLIENT_IDS, comma separated).
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["accounts.google.com", "https://accounts.google.com"];

let cache = { keys: null, until: 0 };

const audiences = () => String(process.env.GOOGLE_CLIENT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
const isConfigured = () => audiences().length > 0;

const fail = (message, status = 401) => Object.assign(new Error(message), { status });

async function loadKeys() {
    if (cache.keys && Date.now() < cache.until) return cache.keys;
    const res = await fetch(CERTS_URL);
    if (!res.ok) throw fail("Google sign-in is unavailable right now. Try again.", 503);
    const body = await res.json();
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") || "")?.[1] || 3600);
    cache = { keys: body.keys || [], until: Date.now() + maxAge * 1000 };
    return cache.keys;
}

/** Returns { sub, email, emailVerified, firstName, lastName, picture } or throws (status 401/503). */
async function verifyGoogleIdToken(idToken) {
    if (!isConfigured()) throw fail("Google sign-in isn't set up yet.", 503);
    if (typeof idToken !== "string" || idToken.split(".").length !== 3) throw fail("Google sign-in failed. Try again.");
    const header = jwt.decode(idToken, { complete: true })?.header;
    let keys = await loadKeys();
    let jwk = keys.find((k) => k.kid === header?.kid);
    if (!jwk && !process.env.GOOGLE_CERTS_FIXED) {
        // Google rotates keys: refresh once before giving up.
        cache.until = 0;
        keys = await loadKeys();
        jwk = keys.find((k) => k.kid === header?.kid);
    }
    if (!jwk) throw fail("Google sign-in failed. Try again.");
    const pem = crypto.createPublicKey({ key: jwk, format: "jwk" }).export({ type: "spki", format: "pem" });
    let claims;
    try {
        claims = jwt.verify(idToken, pem, { algorithms: ["RS256"], audience: audiences(), issuer: ISSUERS });
    } catch {
        throw fail("Google sign-in failed. Try again.");
    }
    return {
        sub: String(claims.sub),
        email: claims.email ? String(claims.email).trim().toLowerCase() : null,
        emailVerified: claims.email_verified === true || claims.email_verified === "true",
        firstName: claims.given_name || "",
        lastName: claims.family_name || "",
        picture: claims.picture || null,
    };
}

/** Tests only: use these public keys instead of fetching Google's. */
function setKeysForTest(keys) {
    cache = { keys, until: Date.now() + 3600_000 };
    process.env.GOOGLE_CERTS_FIXED = "1";
}

module.exports = { verifyGoogleIdToken, isConfigured, setKeysForTest };
