// MOTA HomeMove quick request: anyone can ask for a move from the website without an account.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { startStack, stopStack } = require("./harness");
const { load, makePassenger } = require("./fixtures");

let app, User, MoveRequest, Notification;
before(async () => {
    app = await startStack();
    User = load("models/User.js");
    MoveRequest = load("models/MoveRequest.js");
    Notification = load("models/Notification.js");
});
after(stopStack);

const { generateToken } = load("utils/jwt.js");
const bearer = (user) => ({ Authorization: `Bearer ${generateToken(user)}` });
let seq = 0;
// Each test gets its own client address, so the per-address hourly limit only bites where a test means it to.
const ip = () => `198.51.100.${++seq}`;
const phone = () => `078${String(8000000 + ++seq).slice(-7)}`;
const quick = (extra = {}) => ({ name: "Aline", phone: phone(), from: "Kicukiro, near Sonatubes", to: "Kimironko market", homeSize: "two_bedroom", check: "none", ...extra });
const send = (body, addr = ip()) => request(app).post("/api/moves/quick").set("CF-Connecting-IP", addr).send(body);

test("quick request without login saves a guest move", async () => {
    const res = await send(quick({ phone: "0788 123 456", email: "aline@example.com" })).expect(201);
    assert.match(res.body.data.ref, /^HM-[0-9A-F]{6}$/);
    assert.deepEqual(res.body.data.estimate, { min: 100000, max: 170000 });
    assert.equal(res.body.data.check, "none");
    const doc = await MoveRequest.findOne({ ref: res.body.data.ref }).lean();
    assert.equal(doc.userId, null);
    assert.equal(doc.channel, "web_quick");
    assert.equal(doc.guest.name, "Aline");
    assert.equal(doc.guest.email, "aline@example.com");
    assert.equal(doc.from.name, "Kicukiro, near Sonatubes");
    assert.equal(doc.from.latitude, null);
    assert.equal(doc.to.name, "Kimironko market");
    assert.equal(doc.contactPhone, "+250788123456");
    assert.equal(doc.source, "website");
    assert.equal(doc.status, "requested");
    assert.equal(doc.wantsVisit, false);
    assert.equal(doc.onlineMeeting, false);
});

test("home_visit sets wantsVisit; online_meeting sets onlineMeeting", async () => {
    const visit = (await send(quick({ check: "home_visit" })).expect(201)).body.data;
    const meet = (await send(quick({ check: "online_meeting", moveDate: new Date(Date.now() + 3 * 864e5).toISOString() })).expect(201)).body.data;
    assert.equal(meet.check, "online_meeting");
    const v = await MoveRequest.findOne({ ref: visit.ref }).lean();
    const m = await MoveRequest.findOne({ ref: meet.ref }).lean();
    assert.equal(v.wantsVisit, true);
    assert.equal(v.onlineMeeting, false);
    assert.equal(m.onlineMeeting, true);
    assert.equal(m.wantsVisit, false);
    assert.ok(m.moveDate instanceof Date);
});

test("rejects bad input with a clear message", async () => {
    for (const bad of [{ name: "" }, { phone: "12345" }, { phone: "+254712345678" }, { email: "x@" }, { from: "" }, { to: "  " }, { homeSize: "castle" }, { check: "maybe" }, { moveDate: "2020-01-01" }]) {
        const res = await send(quick(bad)).expect(400);
        assert.ok(res.body.message, `no message for ${JSON.stringify(bad)}`);
    }
});

test("honeypot: a filled website field gets a fake ref and saves nothing", async () => {
    const before = await MoveRequest.countDocuments();
    const res = await send(quick({ website: "http://spam.example" })).expect(201);
    assert.match(res.body.data.ref, /^HM-[0-9A-F]{6}$/);
    assert.equal(await MoveRequest.countDocuments(), before);
});

test("a 4th open guest request from the same phone is refused with 429", async () => {
    const p = phone();
    for (let i = 0; i < 3; i++) await send(quick({ phone: p })).expect(201);
    const res = await send(quick({ phone: p })).expect(429);
    assert.equal(res.body.message, "You already have 3 open requests. We'll call you soon, or message us on WhatsApp.");
});

test("one address can send at most 5 requests an hour", async () => {
    const addr = ip();
    for (let i = 0; i < 5; i++) await send(quick(), addr).expect(201);
    const res = await send(quick(), addr).expect(429);
    assert.match(res.body.message, /WhatsApp/);
});

test("catalog visitFee is 10000", async () => {
    const res = await request(app).get("/api/moves/catalog").expect(200);
    assert.equal(res.body.data.extras.visitFee, 10000);
});

test("app booking still requires map coordinates", async () => {
    const { user } = await makePassenger();
    const res = await request(app).post("/api/moves").set(bearer(user)).send({
        from: { name: "Kimihurura", placeType: "apartment", truckAccess: "at_door" },
        to: { name: "Remera", latitude: -1.9577, longitude: 30.1127, placeType: "house", truckAccess: "short_walk" },
        homeSize: "two_bedroom", truckKey: "medium", moveDate: new Date(Date.now() + 864e5).toISOString(), contactPhone: "+250788123456",
    }).expect(400);
    assert.match(res.body.message, /map/);
});

test("staff can quote a guest request; no notification is made without a user", async (t) => {
    const ref = (await send(quick({ check: "home_visit" })).expect(201)).body.data.ref;
    const move = await MoveRequest.findOne({ ref }).lean();
    const ops = await User.create({ firstName: "Staff", lastName: "Ops", phone: `+25079${String(6000000 + ++seq).slice(-7)}`, role: "caller_support", isActive: true, isVerified: true });
    const patch = (body) => request(app).patch(`/api/admin/moves/${move._id}`).set(bearer(ops)).send(body);
    const errors = [];
    const original = console.error;
    console.error = (...args) => { errors.push(args.join(" ")); };
    t.after(() => { console.error = original; });
    await patch({ status: "visit_scheduled", visitScheduledAt: new Date(Date.now() + 864e5).toISOString() }).expect(200);
    await patch({ status: "visited" }).expect(200);
    await patch({ status: "quoted", quoteAmount: 140000 }).expect(200);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await Notification.countDocuments({ userId: null }), 0);
    assert.equal(await Notification.countDocuments({ userId: { $exists: false } }), 0);
    assert.deepEqual(errors.filter((e) => /notification failed/i.test(e)), []);
});

test("guest move email alert stays off in tests and never throws", async () => {
    const { notifyNewGuestMove } = load("services/moveAlertService.js");
    const move = await MoveRequest.findOne({ channel: "web_quick" }).lean();
    assert.equal(await notifyNewGuestMove(move), false);
    assert.equal(await notifyNewGuestMove(null), false);
});

test("admin list filters website requests and finds guests by name or email", async () => {
    const ref = (await send(quick({ name: "Zawadi Uwase", email: "zawadi@example.com" })).expect(201)).body.data.ref;
    const ops = await User.create({ firstName: "Staff", lastName: "List", phone: `+25079${String(7000000 + ++seq).slice(-7)}`, role: "caller_support", isActive: true, isVerified: true });
    const list = (query) => request(app).get("/api/admin/moves").query(query).set(bearer(ops)).expect(200).then((r) => r.body.data);
    const web = await list({ status: "", channel: "web_quick", limit: 100 });
    assert.ok(web.items.length > 0);
    assert.ok(web.items.every((m) => m.channel === "web_quick"));
    assert.deepEqual((await list({ status: "", q: "Zawadi" })).items.map((m) => m.ref), [ref]);
    assert.deepEqual((await list({ status: "", q: "zawadi@example" })).items.map((m) => m.ref), [ref]);
});
