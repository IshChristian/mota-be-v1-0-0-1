// Google sign-in: token check, sign-up with a phone, linking by email, and the old
// "any password works for Google accounts" hole in /login.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const path = require("path");
const request = require("supertest");
const { startStack, stopStack } = require("./harness");
const { load } = require("./fixtures");

const ROOT = path.resolve(__dirname, "..");
const jwt = require(path.join(ROOT, "node_modules/jsonwebtoken"));
const CLIENT_ID = "mota-test.apps.googleusercontent.com";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-kid", alg: "RS256", use: "sig" };

let app, User;
let seq = 0;
before(async () => {
    process.env.GOOGLE_CLIENT_IDS = `other-id,${CLIENT_ID}`;
    app = await startStack();
    require(path.join(ROOT, "services/googleIdToken.js")).setKeysForTest([jwk]);
    User = load("models/User.js");
});
after(stopStack);

const token = (claims = {}, opts = {}) => jwt.sign({
    iss: "https://accounts.google.com", aud: CLIENT_ID, sub: `g-${++seq}`, email: `person${seq}@gmail.com`,
    email_verified: true, given_name: "Aline", family_name: "Uwase", ...claims,
}, opts.key || privateKey, { algorithm: "RS256", keyid: "test-kid", expiresIn: "10m" });
const google = (body) => request(app).post("/api/auth/google").send(body);
const phone = () => `+25078${String(1000000 + ++seq).slice(-7)}`;

test("new person: asks for a phone, then creates a signed-in passenger with a confirmed email", async () => {
    const idToken = token();
    const first = await google({ idToken });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.needsProfile, true);
    assert.equal(first.body.profile.firstName, "Aline");
    assert.equal(first.body.token, undefined);

    const second = await google({ idToken, phone: phone() });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.ok(second.body.token);
    assert.equal(second.body.user.role, "client");
    assert.equal(second.body.user.isEmailVerified, true);

    const again = await google({ idToken });
    assert.equal(again.status, 200);
    assert.ok(again.body.token);
    assert.equal(String(again.body.user.id), String(second.body.user.id));
});

test("existing account with the same email gets linked and signed in", async () => {
    const email = `linked${++seq}@gmail.com`;
    const existing = await User.create({ firstName: "K", lastName: "M", phone: phone(), email, role: "client", isActive: true, password: "x".repeat(60) });
    const res = await google({ idToken: token({ email: email.toUpperCase() }) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(String(res.body.user.id), String(existing._id));
    const after = await User.findById(existing._id);
    assert.ok(after.googleId);
    assert.equal(after.isEmailVerified, true);
});

test("phone already used: refused with a clear message", async () => {
    const taken = phone();
    await User.create({ firstName: "K", lastName: "M", phone: taken, role: "client", isActive: true });
    const res = await google({ idToken: token(), phone: taken });
    assert.equal(res.status, 400);
    assert.equal(res.body.conflict, "phone");
});

test("bad tokens are refused", async () => {
    const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    assert.equal((await google({ idToken: token({}, { key: other }) })).status, 401, "wrong signature");
    assert.equal((await google({ idToken: token({ aud: "someone-else" }) })).status, 401, "wrong audience");
    assert.equal((await google({ idToken: token({ iss: "https://evil.example" }) })).status, 401, "wrong issuer");
    assert.equal((await google({ idToken: "nope" })).status, 401);
    assert.equal((await google({ idToken: token({ email_verified: false }) })).status, 400, "unconfirmed email");
});

test("a Google-only account can't be signed into with any password", async () => {
    const idToken = token();
    const created = await google({ idToken, phone: phone() });
    assert.equal(created.status, 201);
    const res = await request(app).post("/api/auth/login").send({ identifier: created.body.user.phone, password: "anything-at-all" });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, "USE_GOOGLE");
    assert.equal(res.body.token, undefined);
});

test("Google sign-up saves the ID number given with the phone", async () => {
    const nationalId = `11990${String(90000000000 + ++seq)}`;
    const bad = await google({ idToken: token(), phone: phone(), nationalId: "12" });
    assert.equal(bad.status, 400);
    const res = await google({ idToken: token(), phone: phone(), nationalId: `${nationalId.slice(0, 5)} ${nationalId.slice(5)}` });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal((await User.findById(res.body.user.id)).nationalId, nationalId);
    const taken = await google({ idToken: token(), phone: phone(), nationalId });
    assert.equal(taken.status, 400);
    assert.equal(taken.body.field, "nationalId");
});
