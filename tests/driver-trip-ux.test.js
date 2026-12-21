// Drivers are never stuck: they can finish a trip the passenger never confirmed, take cash when a
// payment fails, leave after a no-show, and see (and pay) the commission they owe. Passengers can
// find a driver they know and book them directly.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { startStack, stopStack } = require("./harness");
const { load, makePassenger, makeDriver, fund, requestRide, KIMIHURURA, REMERA } = require("./fixtures");

let app, Ride, Transaction, Wallet, User;
before(async () => {
    app = await startStack();
    Ride = load("models/Ride.js"); Transaction = load("models/Transaction.js"); Wallet = load("models/Wallet.js"); User = load("models/User.js");
});
after(stopStack);

const ago = (seconds) => new Date(Date.now() - seconds * 1000);
const post = (path, who, body = {}) => request(app).post(path).set(who.auth).send(body);

async function trip(fields) {
    const driver = await makeDriver();
    const passenger = await makePassenger();
    const ride = await Ride.create({
        passengerId: passenger.user._id, driverId: driver.user._id, pickup: KIMIHURURA, destination: REMERA,
        offeredFare: 1500, fare: 1500, paymentMethod: "cash", rideStatus: "in_progress", requestedAt: ago(900), acceptedAt: ago(800), startedAt: ago(600),
        ...fields,
    });
    return { driver, passenger, ride };
}

test("the driver can finish a trip the passenger never confirmed, but only after the wait", async () => {
    const { driver, ride } = await trip({ rideStatus: "stop_requested", stopRequestedAt: ago(30) });
    const early = await post(`/api/rides/${ride._id}/finish`, driver);
    assert.equal(early.status, 409);
    assert.equal(early.body.code, "WAIT");
    assert.ok(early.body.retryAfter > 100);

    await Ride.updateOne({ _id: ride._id }, { $set: { stopRequestedAt: ago(200) } });
    const done = await post(`/api/rides/${ride._id}/finish`, driver);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const saved = await Ride.findById(ride._id);
    assert.equal(saved.rideStatus, "awaiting_payment");
    assert.equal(saved.finishedWithoutPassengerConfirmation, true);

    const claim = await post(`/api/rides/${ride._id}/claim-fare`, driver);
    assert.equal(claim.status, 200);
    assert.equal((await Ride.findById(ride._id)).rideStatus, "completed");
});

test("a wallet trip whose passenger is short is finished as cash", async () => {
    const { driver, passenger, ride } = await trip({ rideStatus: "stop_requested", stopRequestedAt: ago(400), paymentMethod: "wallet" });
    await fund(passenger.user._id, 100);
    const res = await post(`/api/rides/${ride._id}/finish`, driver);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const saved = await Ride.findById(ride._id);
    assert.equal(saved.rideStatus, "awaiting_payment");
    assert.equal(saved.paymentMethod, "cash");
    assert.ok(saved.switchedToCashAt);
});

test("a wallet trip with money is charged as if the passenger confirmed", async () => {
    const { driver, passenger, ride } = await trip({ rideStatus: "stop_requested", stopRequestedAt: ago(400), paymentMethod: "wallet" });
    await fund(passenger.user._id, 5000);
    const res = await post(`/api/rides/${ride._id}/finish`, driver);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const saved = await Ride.findById(ride._id);
    assert.equal(saved.paymentStatus, "successful");
    assert.equal((await Wallet.findOne({ driverId: passenger.user._id })).balance, 3500);
});

test("when MoMo fails the driver takes cash, but not while a prompt is still live", async () => {
    const { driver, ride } = await trip({ rideStatus: "awaiting_payment", paymentMethod: "momo", paymentStatus: "pending", paypackRef: "ref-live", stopConfirmedAt: ago(60) });
    const tx = await Transaction.create({ driverId: driver.user._id, rideId: ride._id, amount: 1500, type: "cash_in", status: "pending", paypackRef: "ref-live", description: "Passenger payment" });
    const early = await post(`/api/rides/${ride._id}/collect-cash`, driver);
    assert.equal(early.status, 409);
    assert.equal(early.body.code, "WAIT");

    await Transaction.collection.updateOne({ _id: tx._id }, { $set: { createdAt: ago(400) } });
    const res = await post(`/api/rides/${ride._id}/collect-cash`, driver);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const saved = await Ride.findById(ride._id);
    assert.equal(saved.rideStatus, "completed");
    assert.equal(saved.paymentMethod, "cash");
    assert.equal((await Transaction.findById(tx._id)).status, "failed");
    const owed = await Transaction.findOne({ rideId: ride._id, type: "commission" });
    assert.ok(owed, "the cash commission is recorded as owed");
});

test("a driver can leave after waiting at pickup, and it is not counted against them", async () => {
    const { driver, passenger, ride } = await trip({ rideStatus: "arrived", arrivedAt: ago(60) });
    const early = await post(`/api/rides/${ride._id}/cancel`, driver, { code: "passenger_no_show" });
    assert.equal(early.status, 400);
    assert.equal(early.body.code, "WAIT");

    const notDriver = await post(`/api/rides/${ride._id}/cancel`, passenger, { code: "passenger_no_show" });
    assert.equal(notDriver.status, 400);

    await Ride.updateOne({ _id: ride._id }, { $set: { arrivedAt: ago(320) } });
    const res = await post(`/api/rides/${ride._id}/cancel`, driver, { code: "passenger_no_show", reason: "Passenger didn't come" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const saved = await Ride.findById(ride._id);
    assert.equal(saved.rideStatus, "cancelled");
    assert.equal(saved.cancellationCode, "passenger_no_show");
});

test("owed cash commission is shown and paid from the wallet, oldest first", async () => {
    const walletService = load("services/walletService.js");
    const driver = await makeDriver();
    await Transaction.create({ driverId: driver.user._id, amount: -300, type: "commission", status: "pending", description: "Commission owed on cash ride A" });
    await Transaction.create({ driverId: driver.user._id, amount: -500, type: "commission", status: "pending", description: "Commission owed on cash ride B" });
    assert.equal(await walletService.owedCommission(driver.user._id), 800);

    await fund(driver.user._id, 600);
    const first = await walletService.settleOwedCommission(driver.user._id);
    assert.deepEqual(first, { settled: 300, count: 1 });
    assert.equal((await Wallet.findOne({ driverId: driver.user._id })).balance, 300);
    assert.equal(await walletService.owedCommission(driver.user._id), 500);

    const summary = await walletService.getWalletSummary(String(driver.user._id));
    assert.equal(summary.commissionOwed, 500);

    await fund(driver.user._id, 900);
    await walletService.settleOwedCommission(driver.user._id);
    assert.equal((await Wallet.findOne({ driverId: driver.user._id })).balance, 400);
    assert.equal(await walletService.owedCommission(driver.user._id), 0);
});

test("passengers find a driver by plate, name or full phone, never seeing the phone", async () => {
    const driver = await makeDriver({ vehicleType: "car" });
    await User.updateOne({ _id: driver.user._id }, { $set: { firstName: "Emmanuel", lastName: "Habimana" } });
    const passenger = await makePassenger();
    const search = (q) => request(app).get("/api/rides/drivers/search").query({ q }).set(passenger.auth);
    const kycPlate = (await load("models/DriverKyc.js").findOne({ userId: driver.user._id })).plateNumber;

    const byPlate = await search(kycPlate.toLowerCase());
    assert.equal(byPlate.status, 200);
    const hit = byPlate.body.data.find((d) => d.id === String(driver.user._id));
    assert.ok(hit, JSON.stringify(byPlate.body));
    assert.equal(hit.plate, kycPlate.toUpperCase());
    assert.equal(hit.name, "Emmanuel H.");
    assert.equal(hit.vehicleType, "car");
    assert.equal(hit.status, "available");

    const byName = await search("emmanuel hab");
    const named = byName.body.data.find((d) => d.id === String(driver.user._id));
    assert.ok(named);
    assert.notEqual(named.plate, kycPlate.toUpperCase());

    const partial = await search(driver.user.phone.slice(-6));
    assert.equal(partial.body.data.length, 0);
    assert.equal(partial.body.hint, "full_phone");
    const byPhone = await search(`0${driver.user.phone.slice(-9)}`);
    assert.ok(byPhone.body.data.some((d) => d.id === String(driver.user._id)));
    for (const res of [byPlate, byName, byPhone]) assert.ok(!JSON.stringify(res.body).includes(driver.user.phone.slice(-9)), "phone leaked");

    await User.updateOne({ _id: driver.user._id }, { $set: { isOnline: false } });
    const offline = await search("Emmanuel");
    assert.equal(offline.body.data.find((d) => d.id === String(driver.user._id)).status, "offline");
});

test("booking a chosen driver offers the ride to them only; if they decline, nearby drivers get it", async () => {
    const chosen = await makeDriver({ vehicleType: "moto" });
    await makeDriver({ vehicleType: "moto" });
    const passenger = await makePassenger();

    const wrong = await requestRide(app, passenger, { vehicleType: "car", driverId: String(chosen.user._id) });
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.message, /moto/i);

    const res = await requestRide(app, passenger, { driverId: String(chosen.user._id) });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.requestedDriver, true);
    const ride = await Ride.findById(res.body.data.rideId);
    assert.deepEqual(ride.notifiedDrivers.map(String), [String(chosen.user._id)]);

    const decline = await post(`/api/rides/${ride._id}/decline`, chosen);
    assert.equal(decline.status, 200);
    let after;
    for (let i = 0; i < 40; i++) {
        after = await Ride.findById(ride._id);
        if (after.notifiedDrivers.length > 1) break;
        await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(after.requestedDriverDeclinedAt);
    assert.ok(after.notifiedDrivers.length > 1, "other drivers were asked");
    await post(`/api/rides/${ride._id}/cancel`, passenger);
});
