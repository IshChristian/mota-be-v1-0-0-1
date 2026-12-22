// Guests can plan a trip before signing up (map, place search, routes, nearby vehicles), but
// booking needs an account. Passengers then need only a confirmed email and an ID number:
// no ID photos.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { startStack, stopStack } = require("./harness");
const { load, makePassenger, makeDriver, requestRide, KIMIHURURA } = require("./fixtures");

let app, User;
let seq = 0;
const idNumber = () => `11990${String(80000000000 + ++seq)}`;
before(async () => { app = await startStack(); User = load("models/User.js"); });
after(stopStack);

test("a guest sees nearby vehicles without an account", async () => {
    await makeDriver();
    const res = await request(app).get("/api/realtime/nearby-drivers").query({ lat: KIMIHURURA.latitude, lng: KIMIHURURA.longitude });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.data.length >= 1);
    assert.equal(res.body.data[0].phone, undefined);
});

test("a guest can name a tapped point on the map", async () => {
    const res = await request(app).get("/api/maps/reverse").query({ lat: KIMIHURURA.latitude, lng: KIMIHURURA.longitude });
    assert.equal(res.status, 200, JSON.stringify(res.body));
});

test("a broken token is still refused, not treated as a guest", async () => {
    const res = await request(app).get("/api/realtime/nearby-drivers").set("Authorization", "Bearer nonsense").query({ lat: 1, lng: 1 });
    assert.equal(res.status, 401);
});

test("a guest can't book", async () => {
    const res = await request(app).post("/api/rides/request").send({ pickup: KIMIHURURA, destination: KIMIHURURA });
    assert.equal(res.status, 401);
});

test("confirmed email + ID number on the account is enough to book (no ID photos)", async () => {
    const passenger = await makePassenger({ withoutKyc: true, isEmailVerified: true, nationalId: idNumber() });
    const res = await requestRide(app, passenger);
    assert.notEqual(res.status, 403, JSON.stringify(res.body));
});

test("ID number but no confirmed email still needs the email", async () => {
    const passenger = await makePassenger({ withoutKyc: true, isEmailVerified: false, nationalId: idNumber() });
    const res = await requestRide(app, passenger);
    assert.equal(res.status, 403);
    assert.deepEqual(res.body.needs, { email: true, identity: false });
});

test("a passenger adds their ID number once", async () => {
    const passenger = await makePassenger({ withoutKyc: true });
    const put = (nationalId, who = passenger) => request(app).put("/api/users/me").set(who.auth).send({ nationalId });
    assert.equal((await put("12345")).status, 400);
    const id = idNumber();
    const ok = await put(`${id.slice(0, 4)} ${id.slice(4)}`);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await User.findById(passenger.user._id)).nationalId, id);
    assert.equal((await put(id)).status, 200, "saving the same number again is fine");
    assert.equal((await put(idNumber())).status, 409, "changing it goes through support");
    const other = await makePassenger({ withoutKyc: true });
    assert.equal((await put(id, other)).status, 409, "another account's number");
    const driver = await makeDriver();
    assert.equal((await put(idNumber(), driver)).status, 400);
});

test("phone sign-up with a bad ID number is refused, a good one is saved", async () => {
    const base = { firstName: "New", lastName: "Rider", password: "Passw0rd!x", role: "client" };
    const bad = await request(app).post("/api/auth/register").send({ ...base, phone: `078${String(7000000 + ++seq)}`, nationalId: "123" });
    assert.equal(bad.status, 400);
    const id = idNumber();
    const good = await request(app).post("/api/auth/register").send({ ...base, phone: `078${String(7000000 + ++seq)}`, email: `rider${seq}@mota.test`, nationalId: id });
    assert.equal(good.status, 201, JSON.stringify(good.body));
    assert.equal((await User.findOne({ nationalId: id })).firstName, "New");
});
