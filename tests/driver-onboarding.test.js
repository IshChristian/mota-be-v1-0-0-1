const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { startStack, stopStack, clearDb } = require("./harness");
const { load, makePassenger, makeDriver } = require("./fixtures");

let app, User, DriverKyc;
before(async () => { app = await startStack(); User = load("models/User.js"); DriverKyc = load("models/DriverKyc.js"); });
after(stopStack);
beforeEach(clearDb);

const doc = "https://res.cloudinary.com/test/doc.jpg";
const future = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const newDriver = async () => {
    const who = await makePassenger({ role: "driver", isVerified: false, isActive: false, registrationStatus: "pending", kycLevel: "basic" }); // a brand-new sign-up: phone not proven yet
    return who;
};
const call = (who, method, path, body) => request(app)[method](path).set(who.auth).send(body);
const step1 = { nationalIdNumber: "1199080012345678", nationalIdFront: doc, nationalIdBack: doc, selfie: doc };
const step2 = { drivingLicenseNumber: "DL-77", drivingLicenseDocument: doc, drivingLicenseExpiresAt: future(300) };
const step3Private = { driverCategory: "private", vehicleType: "car", powertrain: "petrol", plateNumber: "rad123a", vehicleRegistrationDocument: doc, insuranceDocument: doc, insuranceExpiresAt: future(200) };

test("draft: each step is saved and comes back, and an empty value never wipes a saved one", async () => {
    const driver = await newDriver();
    const first = await call(driver, "patch", "/api/kyc/me/draft", step1);
    assert.equal(first.status, 200, first.body.message);
    assert.equal(first.body.data.status, "draft");
    const second = await call(driver, "patch", "/api/kyc/me/draft", { ...step2, selfie: "" });
    assert.equal(second.status, 200, second.body.message);
    const me = await call(driver, "get", "/api/kyc/me");
    assert.equal(me.body.data.status, "draft");
    assert.equal(me.body.data.selfie, doc, "empty value kept the saved selfie");
    assert.equal(me.body.data.drivingLicenseNumber, "DL-77");
    assert.equal((await call(driver, "patch", "/api/kyc/me/draft", { selfie: "http://not-secure" })).status, 400);
});

test("private car owner submits without a transport permit or inspection; saved draft fills the rest", async () => {
    const driver = await newDriver();
    await call(driver, "patch", "/api/kyc/me/draft", { ...step1, ...step2 });
    const sent = await call(driver, "put", "/api/kyc/me", step3Private);
    assert.equal(sent.status, 200, sent.body.message);
    assert.equal(sent.body.data.status, "submitted");
    assert.equal(sent.body.data.driverCategory, "private");
    assert.equal(sent.body.data.selfie, doc);
    assert.equal((await call(driver, "patch", "/api/kyc/me/draft", { plateNumber: "X" })).status, 409, "no draft edits while in review");
    const me = await call(driver, "get", "/api/kyc/me");
    assert.deepEqual(me.body.extrasMissing.sort(), ["technicalInspectionDocument", "transportPermitDocument", "vocationalCardDocument"]);
});

test("taxi or moto driver still needs the transport permit; insurance is needed by everyone", async () => {
    const driver = await newDriver();
    await call(driver, "patch", "/api/kyc/me/draft", { ...step1, ...step2 });
    const noPermit = await call(driver, "put", "/api/kyc/me", { ...step3Private, driverCategory: "public", vehicleType: "moto" });
    assert.equal(noPermit.status, 400);
    assert.match(noPermit.body.message, /transportPermitNumber/);
    const noInsurance = await call(driver, "put", "/api/kyc/me", { ...step3Private, insuranceDocument: "", insuranceExpiresAt: "" });
    assert.equal(noInsurance.status, 400);
    assert.match(noInsurance.body.message, /insuranceDocument/);
    const ok = await call(driver, "put", "/api/kyc/me", { ...step3Private, driverCategory: "public", vehicleType: "moto", transportPermitNumber: "TP-1", transportPermitDocument: doc, transportPermitExpiresAt: future(100) });
    assert.equal(ok.status, 200, ok.body.message);
});

test("extras: approved driver adds inspection later without going back to review; permit only for private drivers", async () => {
    const driver = await makeDriver(); // approved, public, all documents
    await DriverKyc.updateOne({ userId: driver.user._id }, { $unset: { technicalInspectionDocument: 1 }, $set: { drivingLicenseExpiresAt: future(300), insuranceExpiresAt: future(300), transportPermitExpiresAt: future(300) } });
    const noDate = await call(driver, "patch", "/api/kyc/me/extra", { technicalInspectionDocument: doc });
    assert.equal(noDate.status, 400, "inspection needs its expiry date");
    const added = await call(driver, "patch", "/api/kyc/me/extra", { technicalInspectionDocument: doc, technicalInspectionExpiresAt: future(90) });
    assert.equal(added.status, 200, added.body.message);
    assert.equal(added.body.data.status, "approved", "still approved");
    assert.equal((await call(driver, "patch", "/api/kyc/me/extra", { transportPermitNumber: "NEW" })).status, 400, "public drivers change the permit through review");
    assert.equal((await call(driver, "patch", "/api/kyc/me/extra", { plateNumber: "NEW" })).status, 400);
    const me = await call(driver, "get", "/api/kyc/me");
    assert.equal(me.body.renewal.due, false, "valid documents, nothing to renew");
});

test("renewal: a private driver with no permit or inspection is not asked to renew them", async () => {
    const driver = await makeDriver();
    await DriverKyc.updateOne({ userId: driver.user._id }, { $set: { driverCategory: "private", drivingLicenseExpiresAt: future(300), insuranceExpiresAt: future(300) }, $unset: { transportPermitDocument: 1, transportPermitNumber: 1, technicalInspectionDocument: 1, vehicleRegistrationExpiresAt: 1 } });
    const me = await call(driver, "get", "/api/kyc/me");
    assert.equal(me.body.renewal.due, false, JSON.stringify(me.body.renewal));
});

test("a new driver who sends verification is approved at once and can go online; staff still see it to review", async () => {
    const driver = await newDriver();
    await User.updateOne({ _id: driver.user._id }, { $set: { registrationPaid: true } });
    await call(driver, "patch", "/api/kyc/me/draft", { ...step1, ...step2 });
    const sent = await call(driver, "put", "/api/kyc/me", step3Private);
    assert.equal(sent.status, 200, sent.body.message);
    assert.equal(sent.body.approved, true);
    const u = await User.findById(driver.user._id).lean();
    assert.deepEqual([u.kycLevel, u.isActive, u.registrationStatus], ["full", true, "approved"]);
    assert.equal((await DriverKyc.findOne({ userId: driver.user._id })).status, "submitted", "still waits for staff review");
    const online = await call(driver, "put", "/api/driver/availability", { isOnline: true });
    assert.equal(online.status, 200, online.body.message);

    // Staff find a problem: the driver goes offline and can't come back until staff approve the fix.
    const admin = await makePassenger({ role: "superadmin" });
    const kyc = await DriverKyc.findOne({ userId: driver.user._id });
    const review = await call(admin, "patch", `/api/admin/kyc/driver/${kyc._id}/review`, { status: "correction", remarks: "Insurance photo is blurry" });
    assert.equal(review.status, 200, review.body.message);
    const after = await User.findById(driver.user._id).lean();
    assert.deepEqual([after.kycLevel, after.isOnline], ["basic", false]);
    assert.equal((await call(driver, "put", "/api/driver/availability", { isOnline: true })).status, 403);
    const fixed = await call(driver, "put", "/api/kyc/me", { insuranceDocument: "https://res.cloudinary.com/test/clear.jpg" });
    assert.equal(fixed.status, 200, fixed.body.message);
    assert.equal(fixed.body.approved, false, "a corrected KYC waits for staff");
    assert.equal((await User.findById(driver.user._id).lean()).kycLevel, "basic");
});

test("a driver blocked by staff is not activated by sending verification", async () => {
    const driver = await makePassenger({ role: "driver", isActive: false, registrationStatus: "pending", kycLevel: "basic", activationBlocked: true });
    await call(driver, "put", "/api/kyc/me", { ...step1, ...step2, ...step3Private });
    const u = await User.findById(driver.user._id).lean();
    assert.equal(u.isActive, false);
    assert.notEqual(u.kycLevel, "full");
});

test("staff can't approve a driver's registration before they send verification", async () => {
    const admin = await makePassenger({ role: "superadmin" });
    const driver = await newDriver();
    const early = await call(admin, "put", `/api/admin/registrations/${driver.user._id}/status`, { status: "approved" });
    assert.equal(early.status, 409, early.body.message);
    assert.equal((await call(admin, "patch", `/api/admin/users/${driver.user._id}`, { registrationStatus: "approved", isActive: true })).status, 409);
    assert.equal((await call(admin, "patch", `/api/admin/users/${driver.user._id}`, { kycLevel: "full" })).status, 409);
    assert.equal((await User.findById(driver.user._id)).registrationStatus, "pending");
});

test("every driver can open verification, but sending it never switches on an account staff turned off", async () => {
    const early = await makePassenger({ role: "driver", isActive: false, registrationStatus: "approved", kycLevel: "basic" });
    assert.equal((await call(early, "get", "/api/kyc/me")).status, 200);
    assert.equal((await call(early, "patch", "/api/kyc/me/draft", step1)).status, 200);
    const blocked = await makePassenger({ role: "driver", isActive: false, registrationStatus: "approved", kycLevel: "basic", activationBlocked: true });
    assert.equal((await call(blocked, "get", "/api/kyc/me")).status, 200, "a blocked driver still sees step 1");
    await call(blocked, "put", "/api/kyc/me", { ...step1, ...step2, ...step3Private });
    assert.equal((await User.findById(blocked.user._id).lean()).isActive, false, "but is not switched on");
    const suspended = await makePassenger({ role: "driver", isActive: false, registrationStatus: "approved", kycLevel: "full" });
    assert.equal((await call(suspended, "get", "/api/kyc/me")).status, 200);
    assert.equal((await call(suspended, "get", "/api/driver/dashboard")).status, 403, "other driver screens stay closed");
});
