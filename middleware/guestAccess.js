// Lets people without an account use read-only screens (the map, place search, routes, nearby
// vehicles) before they sign up. A request with a token is checked as usual; one without a token
// goes through as a guest, limited per address so the paid map services can't be drained.
const { rateLimit } = require("express-rate-limit");
const { protect } = require("./authMiddleware");
const { ipKey } = require("./rateLimitKeys");

const guestLimit = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: Number(process.env.GUEST_REQUESTS_PER_10_MIN || 150),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => `guest:${ipKey(req)}`,
    message: { message: "Too many requests. Sign up or try again in a few minutes." },
});

const guestOrUser = (req, res, next) => {
    const header = String(req.headers.authorization || "");
    if (header.startsWith("Bearer ")) return protect(req, res, next);
    return guestLimit(req, res, next);
};

module.exports = { guestOrUser };
