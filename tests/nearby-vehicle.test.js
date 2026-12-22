// Passengers see car and moto icons on the map, and tapping one shows the vehicle and its rating,
// never who drives it.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { startStack, stopStack } = require("./harness");
const { load, makePassenger, makeDriver, KIMIHURURA } = require("./fixtures");

let app, Ride, DriverKyc;
before(async () => { app = await startStack(); Ride = load("models/Ride.js"); DriverKyc = load("models/DriverKyc.js"); });
after(stopStack);

const near = (passenger) => request(app).get("/api/realtime/nearby-drivers").query({ lat: KIMIHURURA.latitude, lng: KIMIHURURA.longitude, radius: 5 }).set(passenger.auth);
const vehicle = (passenger, id) => request(app).get(`/api/realtime/nearby-drivers/${id}/vehicle`).set(passenger.auth);

test("nearby drivers carry the vehicle type, and nothing personal", async () => {
    const car = await makeDriver({ vehicleType: "car" });
    const moto = await makeDriver({ vehicleType: "moto" });
    const passenger = await makePassenger();
    const res = await near(passenger);
    assert.equal(res.status, 200);
    const byId = new Map(res.body.data.map((d) => [String(d.id), d]));
    assert.equal(byId.get(String(car.user._id)).vehicleType, "car");
    assert.equal(byId.get(String(moto.user._id)).vehicleType, "moto");
    for (const d of res.body.data) {
        const allowed = ["distanceKm", "heading", "id", "latitude", "longitude", "vehicleType"];
        for (const key of Object.keys(d)) assert.ok(allowed.includes(key), `unexpected field ${key}`);
    }
});

test("tapping a vehicle shows the vehicle, its rating and trips, not the driver", async () => {
    const driver = await makeDriver({ vehicleType: "car" });
    await DriverKyc.updateOne({ userId: driver.user._id }, { $set: { vehicleName: "Toyota Corolla", vehicleColor: "White", driverCategory: "private", powertrain: "electric" } });
    const passenger = await makePassenger();
    const base = { passengerId: passenger.user._id, driverId: driver.user._id, createdAt: new Date() };
    await Ride.collection.insertMany([
        { ...base, rideStatus: "completed", passengerRating: 5 },
        { ...base, rideStatus: "completed", passengerRating: 4 },
        { ...base, rideStatus: "completed" },
        { ...base, rideStatus: "cancelled", passengerRating: 1 },
    ]);
    const res = await vehicle(passenger, driver.user._id);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data, {
        vehicleType: "car", category: "private", powertrain: "electric", name: "Toyota Corolla", color: "White",
        rating: 4.5, ratingCount: 2, trips: 3,
    });
    const text = JSON.stringify(res.body);
    for (const secret of [driver.user.firstName, driver.user.lastName, driver.user.phone, "RA"]) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test("a new driver has no rating yet, and missing name stays empty", async () => {
    const driver = await makeDriver({ vehicleType: "moto" });
    const res = await vehicle(await makePassenger(), driver.user._id);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.rating, null);
    assert.equal(res.body.data.trips, 0);
    assert.equal(res.body.data.name, null);
    assert.equal(res.body.data.category, "public");
    assert.equal(res.body.data.powertrain, "petrol");
});

test("offline drivers and bad ids are not shown", async () => {
    const passenger = await makePassenger();
    const offline = await makeDriver({ online: false });
    assert.equal((await vehicle(passenger, offline.user._id)).status, 404);
    assert.equal((await vehicle(passenger, "not-an-id")).status, 404);
    assert.equal((await vehicle(passenger, passenger.user._id)).status, 404);
});

test("drivers can add the vehicle name and colour after approval", async () => {
    const driver = await makeDriver({ vehicleType: "moto" });
    await DriverKyc.updateOne({ userId: driver.user._id }, { $set: { technicalInspectionExpiresAt: new Date(Date.now() + 90 * 864e5) } });
    const res = await request(app).patch("/api/kyc/me/extra").set(driver.auth).send({ vehicleName: "  TVS Apache ", vehicleColor: "Red" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const row = await DriverKyc.findOne({ userId: driver.user._id }).lean();
    assert.equal(row.vehicleName, "TVS Apache");
    assert.equal(row.vehicleColor, "Red");
});
