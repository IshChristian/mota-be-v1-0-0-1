const PassengerKyc = require("../models/PassengerKyc");
const DriverKyc = require("../models/DriverKyc");
const User = require("../models/User");
const mongoose = require("mongoose");
const auditService = require("../services/auditService");

const passengerFields = ["nationalIdNumber", "nationalIdFront", "nationalIdBack", "selfie", "dateOfBirth", "residentialAddress", "emergencyContactName", "emergencyContactPhone"];
const driverFields = ["driverCategory", "nationalIdNumber", "nationalIdFront", "nationalIdBack", "selfie", "drivingLicenseNumber", "drivingLicenseDocument", "drivingLicenseExpiresAt", "transportPermitNumber", "transportPermitDocument", "transportPermitExpiresAt", "insuranceDocument", "insuranceExpiresAt", "vehicleRegistrationDocument", "vehicleRegistrationExpiresAt", "technicalInspectionDocument", "technicalInspectionExpiresAt", "vocationalCardDocument", "vocationalCardExpiresAt", "plateNumber", "vehicleType", "powertrain", "cooperativeName", "vehicleName", "vehicleColor"];
const pick = (source, fields) => fields.reduce((out, key) => { if (source[key] !== undefined) out[key] = source[key]; return out; }, {});
const isPassenger = (role) => role === "client" || role === "passenger";

// Driver documents and their expiry fields. Renewal opens 30 days before expiry.
const DRIVER_EXPIRY_FIELDS = { drivingLicenseExpiresAt: "drivingLicenseDocument", transportPermitExpiresAt: "transportPermitDocument", insuranceExpiresAt: "insuranceDocument", vehicleRegistrationExpiresAt: "vehicleRegistrationDocument", technicalInspectionExpiresAt: "technicalInspectionDocument", vocationalCardExpiresAt: "vocationalCardDocument" };
// Every driver needs these at sign-up (the short 3-step form)...
const DRIVER_REQUIRED = ["nationalIdNumber", "nationalIdFront", "nationalIdBack", "selfie", "drivingLicenseNumber", "drivingLicenseDocument", "drivingLicenseExpiresAt", "insuranceDocument", "insuranceExpiresAt", "vehicleRegistrationDocument", "plateNumber", "vehicleType", "powertrain"];
// ...and taxi car / moto taxi drivers also send their transport permit.
const PUBLIC_DRIVER_REQUIRED = ["transportPermitNumber", "transportPermitDocument", "transportPermitExpiresAt"];
const ALWAYS_TRACKED_EXPIRY = new Set(["drivingLicenseExpiresAt", "insuranceExpiresAt"]);
// Documents a driver can add or update later, without sending the whole form for review again.
const VEHICLE_DETAIL_FIELDS = ["vehicleName", "vehicleColor"];
const DRIVER_EXTRA_FIELDS = ["technicalInspectionDocument", "technicalInspectionExpiresAt", "vocationalCardDocument", "vocationalCardExpiresAt", "cooperativeName", "vehicleRegistrationExpiresAt", "vehicleName", "vehicleColor"];
const PRIVATE_EXTRA_FIELDS = ["transportPermitNumber", "transportPermitDocument", "transportPermitExpiresAt"];
const isPublicDriver = (record) => (record?.driverCategory || "public") === "public";
const driverRequired = (category) => category === "private" ? DRIVER_REQUIRED : [...DRIVER_REQUIRED, ...PUBLIC_DRIVER_REQUIRED];
/** The optional documents this driver hasn't added yet (shown as "add later" on the home screen). */
const missingExtras = (record) => {
  if (!record) return [];
  const docs = ["technicalInspectionDocument", "vocationalCardDocument", ...(isPublicDriver(record) ? [] : ["transportPermitDocument"])];
  return docs.filter((key) => !record[key]);
};
const RENEWAL_WINDOW_DAYS = 30;
function renewalStatus(record) {
  const now = Date.now(), soon = now + RENEWAL_WINDOW_DAYS * 86400000;
  const expired = [], expiringSoon = [];
  // Licence, insurance and a taxi/moto driver's permit always count; any other document
  // only once the driver has given its expiry date.
  const fields = Object.fromEntries(Object.entries(DRIVER_EXPIRY_FIELDS).filter(([expiryField]) =>
    ALWAYS_TRACKED_EXPIRY.has(expiryField) || record?.[expiryField] || (expiryField === "transportPermitExpiresAt" && isPublicDriver(record))));
  for (const [expiryField, documentField] of Object.entries(fields)) {
    const at = record?.[expiryField] ? new Date(record[expiryField]).getTime() : NaN;
    if (!Number.isFinite(at) || at <= now) expired.push({ expiryField, documentField, expiresAt: record?.[expiryField] || null });
    else if (at <= soon) expiringSoon.push({ expiryField, documentField, expiresAt: record[expiryField] });
  }
  return { due: expired.length + expiringSoon.length > 0, expired, expiringSoon, windowDays: RENEWAL_WINDOW_DAYS };
}

async function getMine(req, res) {
  const driver = req.user.role === "driver";
  if (!driver && !isPassenger(req.user.role)) return res.status(403).json({ message: "KYC is only available to passengers and drivers" });
  const Model = driver ? DriverKyc : PassengerKyc;
  const record = await Model.findOne({ userId: req.user.id });
  const renewal = driver && record?.status === "approved" ? renewalStatus(record) : undefined;
  res.json({ data: record, kycType: driver ? "driver" : "passenger", requirements: driver ? driverFields : passengerFields, renewal, ...(driver ? { required: driverRequired(record?.driverCategory || "public"), extrasMissing: missingExtras(record) } : {}) });
}

async function submitMine(req, res) {
  try {
    const driver = req.user.role === "driver";
    if (!driver && !isPassenger(req.user.role)) return res.status(403).json({ message: "KYC is only available to passengers and drivers" });
    const Model = driver ? DriverKyc : PassengerKyc;
    const fields = driver ? driverFields : passengerFields;
    const previous = await Model.findOne({ userId: req.user.id });
    // A driver's saved draft fills anything the final request leaves out.
    const saved = driver && previous ? pick(previous.toObject(), fields) : {};
    const payload = { ...Object.fromEntries(Object.entries(saved).filter(([, v]) => v !== null && v !== "")), ...Object.fromEntries(Object.entries(pick(req.body, fields)).filter(([, v]) => v !== null && v !== "")) };
    if (driver && !["private", "public"].includes(payload.driverCategory)) payload.driverCategory = previous?.driverCategory || "public";
    const required = driver ? driverRequired(payload.driverCategory) : passengerFields.filter((field) => !["dateOfBirth", "residentialAddress", "emergencyContactName", "emergencyContactPhone"].includes(field));
    const missing = required.filter((field) => !payload[field]);
    if (missing.length) return res.status(400).json({ message: `Missing required KYC fields: ${missing.join(", ")}` });
    if (driver) {
      if (!["car", "moto"].includes(payload.vehicleType) || !["electric", "diesel", "petrol"].includes(payload.powertrain)) return res.status(400).json({ message: "Select a valid vehicle and power type" });
      // Every expiry date the driver gives must be in the future (required ones are checked above).
      const invalidExpiry = Object.keys(DRIVER_EXPIRY_FIELDS).filter((field) => payload[field] !== undefined).find((field) => !Number.isFinite(Date.parse(payload[field])) || Date.parse(payload[field]) <= Date.now());
      if (invalidExpiry) return res.status(400).json({ message: `${invalidExpiry} must be a future date` });
    }
    // Approved KYC stays locked, except for drivers whose documents have expired or expire soon:
    // they resubmit for review (they cannot go online with an expired document anyway).
    const renewal = previous?.status === "approved" && driver ? renewalStatus(previous) : null;
    if (previous?.status === "approved" && !renewal?.due) {
      return res.status(409).json({ message: `Your approved documents are still valid. You can renew a document from ${RENEWAL_WINDOW_DAYS} days before it expires, or contact support for a correction.` });
    }
    const record = await Model.findOneAndUpdate(
      { userId: req.user.id },
      { ...payload, status: "submitted", submittedAt: new Date(), fieldReviews: [], documentReviews: [], remarks: "", reviewedAt: null, reviewedBy: null },
      { upsert: true, returnDocument: "after", runValidators: true, setDefaultsOnInsert: true }
    );
    // Owner rule (2026-12-09): a driver who sends the full verification for the first time (or
    // renews valid documents) is approved at once and can go online. Staff still review the KYC
    // ("submitted" in the dashboard); correction or rejection takes the driver offline, and a
    // resubmission after that waits for staff. Accounts blocked by staff are never activated here.
    const autoApprove = driver && ["draft", "approved", undefined].includes(previous?.status) && !req.user.activationBlocked && !req.user.deletedAt;
    if (autoApprove) {
      // Only a genuine first verification switches the account on; renewing never undoes a suspension.
      const firstTime = previous?.status !== "approved" && req.user.registrationStatus !== "approved";
      await User.findByIdAndUpdate(req.user.id, { kycLevel: "full", ...(firstTime ? { isActive: true, registrationStatus: "approved" } : {}) });
    } else {
      await User.findByIdAndUpdate(req.user.id, { kycLevel: "basic", ...(driver ? { isOnline: false } : {}) });
    }
    await auditService.log({ actorId: req.user.id, actorRole: req.user.role, action: "kyc_submitted", targetType: driver ? "DriverKyc" : "PassengerKyc", targetId: record._id, ipAddress: req.ip, metadata: { kycType: driver ? "driver" : "passenger", renewal: Boolean(renewal?.due), renewedDocuments: renewal ? [...renewal.expired, ...renewal.expiringSoon].map((d) => d.documentField) : undefined } });
    const message = autoApprove ? "Verification sent. You can go online now; MOTA will still check your documents." : renewal?.due ? "Renewed documents sent for review. You can go online again once they are approved." : `${driver ? "Driver" : "Passenger"} KYC submitted for review`;
    res.status(previous ? 200 : 201).json({ message, data: record, renewal: Boolean(renewal?.due), approved: Boolean(autoApprove) });
  } catch (error) {
    res.status(error.code === 11000 ? 409 : 400).json({ message: error.code === 11000 ? "KYC identity or vehicle information is already registered" : error.message });
  }
}

const DRAFT_STATUSES = new Set([undefined, "draft", "correction", "rejected"]);
/** Saves what the driver has filled in so far, so an unfinished form is never lost. */
async function saveDraft(req, res) {
  if (req.user.role !== "driver") return res.status(403).json({ message: "Only drivers save a verification draft" });
  const previous = await DriverKyc.findOne({ userId: req.user.id });
  if (!DRAFT_STATUSES.has(previous?.status)) return res.status(409).json({ message: previous.status === "approved" ? "Your verification is already approved." : "Your documents were already sent for review." });
  const set = {}, errors = [];
  for (const [key, raw] of Object.entries(pick(req.body || {}, driverFields))) {
    if (raw === null || raw === undefined || String(raw).trim() === "") continue; // never wipe a saved value
    const [value, error] = cleanKycValue(key, raw);
    if (error) errors.push(error); else if (value !== undefined) set[key] = value;
  }
  if (errors.length) return res.status(400).json({ message: errors.join(" ") });
  try {
    const record = await DriverKyc.findOneAndUpdate(
      { userId: req.user.id },
      { $set: set, $setOnInsert: { status: "draft" } },
      { upsert: true, returnDocument: "after", runValidators: true, setDefaultsOnInsert: true }
    );
    res.json({ message: "Progress saved", data: record });
  } catch (error) {
    res.status(error.code === 11000 ? 409 : 400).json({ message: error.code === 11000 ? "This ID or vehicle is already registered on another account" : error.message });
  }
}

/** Adds the optional documents (inspection, vocational card, a private driver's permit) at any time. */
async function updateExtras(req, res) {
  if (req.user.role !== "driver") return res.status(403).json({ message: "Only drivers add vehicle documents" });
  const record = await DriverKyc.findOne({ userId: req.user.id });
  if (!record) return res.status(404).json({ message: "Complete your driver verification first" });
  const allowed = [...DRIVER_EXTRA_FIELDS, ...(isPublicDriver(record) ? [] : PRIVATE_EXTRA_FIELDS)];
  const updates = pick(req.body || {}, allowed);
  const refused = Object.keys(req.body || {}).filter((key) => !allowed.includes(key));
  if (refused.length) return res.status(400).json({ message: `These details change through a full review: ${refused.join(", ")}` });
  const set = {}, errors = [];
  for (const [key, raw] of Object.entries(updates)) {
    if (raw === null || raw === undefined || String(raw).trim() === "") continue;
    const [value, error] = cleanKycValue(key, raw);
    if (error) errors.push(error);
    else if (key.endsWith("ExpiresAt") && value.getTime() <= Date.now()) errors.push(`${key} must be a future date.`);
    else set[key] = value;
  }
  if (errors.length) return res.status(400).json({ message: errors.join(" ") });
  if (!Object.keys(set).length) return res.status(400).json({ message: "Add at least one document or detail." });
  // A document needs its expiry date (the vocational card's is optional, as before).
  // Not checked when only the vehicle's name or colour changes.
  const onlyVehicleDetails = Object.keys(set).every((key) => VEHICLE_DETAIL_FIELDS.includes(key));
  if (!onlyVehicleDetails) for (const [expiry, doc] of [["technicalInspectionExpiresAt", "technicalInspectionDocument"], ["transportPermitExpiresAt", "transportPermitDocument"]]) {
    if ((set[doc] || record[doc]) && !(set[expiry] || record[expiry])) return res.status(400).json({ message: `${expiry} is required with ${doc}.` });
  }
  const changed = Object.keys(set);
  const updated = await DriverKyc.findOneAndUpdate({ _id: record._id }, { $set: set, $pull: { fieldReviews: { key: { $in: changed } }, documentReviews: { key: { $in: changed } } } }, { returnDocument: "after", runValidators: true });
  await auditService.log({ actorId: req.user.id, actorRole: req.user.role, action: "kyc_extras_added", targetType: "DriverKyc", targetId: record._id, ipAddress: req.ip, metadata: { fields: changed } });
  res.json({ message: "Saved. MOTA will check the new documents.", data: updated, extrasMissing: missingExtras(updated) });
}

async function adminList(req,res) {
  const type=req.query.type||'driver';
  if(!['driver','passenger'].includes(type))return res.status(400).json({message:'Invalid KYC type.'});
  const Model=type==='driver'?DriverKyc:PassengerKyc;
  if(req.query.status&&!['draft','submitted','approved','correction','rejected'].includes(req.query.status))return res.status(400).json({message:'Invalid KYC status.'});
  const filter=req.query.status?{status:req.query.status}:{};
  const page=Math.max(parseInt(req.query.page)||1,1),limit=Math.min(Math.max(parseInt(req.query.limit)||25,1),100);
  const [data,total]=await Promise.all([Model.find(filter).populate('userId','firstName lastName phone email role').sort({submittedAt:-1,createdAt:-1,_id:-1}).skip((page-1)*limit).limit(limit),Model.countDocuments(filter)]);
  res.json({data,kycType:type,requirements:type==='driver'?driverFields:passengerFields,pagination:{page,limit,total,pages:Math.max(1,Math.ceil(total/limit))}});
}
async function adminDetail(req,res) {
  if(!['driver','passenger'].includes(req.params.type))return res.status(400).json({message:'Invalid KYC type.'});
  if(!mongoose.isValidObjectId(req.params.id))return res.status(400).json({message:'Invalid KYC ID.'});
  const Model=req.params.type==='driver'?DriverKyc:PassengerKyc;
  const record=await Model.findById(req.params.id).populate('userId','firstName lastName phone email role').populate('reviewedBy','firstName lastName role');
  if(!record)return res.status(404).json({message:'KYC not found.'});
  res.json({data:record,kycType:req.params.type,requirements:req.params.type==='driver'?driverFields:passengerFields});
}

// ── Staff field edits ───────────────────────────────────────────────────────
const OPTIONAL_FIELDS = new Set(["vehicleName", "vehicleColor", "dateOfBirth", "residentialAddress", "emergencyContactName", "emergencyContactPhone", "cooperativeName", "vocationalCardDocument", "vocationalCardExpiresAt", "transportPermitNumber", "transportPermitDocument", "transportPermitExpiresAt", "technicalInspectionDocument", "technicalInspectionExpiresAt", "vehicleRegistrationExpiresAt"]);
const isDocumentField = (key) => /Document$|^nationalIdFront$|^nationalIdBack$|^selfie$/.test(key);
const isDateField = (key) => /ExpiresAt$|^dateOfBirth$/.test(key);

/** Returns [cleanValue, error, warning]. undefined value = clear an optional field. */
function cleanKycValue(key, raw) {
  const text = raw === null || raw === undefined ? "" : String(raw).trim();
  if (!text) return OPTIONAL_FIELDS.has(key) ? [undefined] : [null, `${key} is required and can't be emptied.`];
  if (isDocumentField(key)) return /^https:\/\/\S+$/i.test(text) ? [text] : [null, `${key} must be a secure https link to the file.`];
  if (isDateField(key)) {
    const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T12:00:00Z` : text);
    if (Number.isNaN(date.getTime())) return [null, `${key} must be a valid date (YYYY-MM-DD).`];
    const warning = /ExpiresAt$/.test(key) && date.getTime() <= Date.now() ? `${key} is in the past: the driver can't go online until it is renewed.` : undefined;
    return [date, undefined, warning];
  }
  if (key === "vehicleType") return ["car", "moto"].includes(text) ? [text] : [null, "vehicleType must be car or moto."];
  if (key === "driverCategory") return ["private", "public"].includes(text) ? [text] : [null, "driverCategory must be private or public."];
  if (key === "powertrain") return ["electric", "diesel", "petrol"].includes(text) ? [text] : [null, "powertrain must be electric, diesel or petrol."];
  if (key === "emergencyContactPhone") {
    const phone = require("../utils/rwandaPhone").normalizeRwandaPhone(text);
    return phone ? [phone] : [null, "emergencyContactPhone must be a valid Rwandan number."];
  }
  if (key === "plateNumber") return [text.toUpperCase().slice(0, 20)];
  if (key === "vehicleName") return [text.slice(0, 60)];
  if (key === "vehicleColor") return [text.slice(0, 30)];
  return [text.slice(0, 200)];
}

/** PATCH /api/admin/kyc/:type/:id/fields — staff correct individual KYC values. */
async function adminUpdateFields(req, res) {
  const type = req.params.type;
  if (!["driver", "passenger"].includes(type)) return res.status(400).json({ message: "KYC type must be driver or passenger" });
  const allowed = type === "driver" ? driverFields : passengerFields;
  const updates = req.body?.updates && typeof req.body.updates === "object" ? req.body.updates : null;
  if (!updates || !Object.keys(updates).length) return res.status(400).json({ message: "Send at least one field to update." });
  const reason = String(req.body.reason || "").trim();
  if (reason.length < 5) return res.status(400).json({ message: "Give a reason of at least 5 characters (it is saved in the audit log)." });
  const unknown = Object.keys(updates).filter((k) => !allowed.includes(k));
  if (unknown.length) return res.status(400).json({ message: `Not an editable ${type} KYC field: ${unknown.join(", ")}` });

  const set = {}, unset = {}, errors = [], warnings = [];
  for (const [key, raw] of Object.entries(updates)) {
    const [value, error, warning] = cleanKycValue(key, raw);
    if (error) errors.push(error);
    else if (value === undefined) unset[key] = 1;
    else set[key] = value;
    if (warning) warnings.push(warning);
  }
  if (errors.length) return res.status(400).json({ message: errors.join(" ") });

  const Model = type === "driver" ? DriverKyc : PassengerKyc;
  const current = await Model.findById(req.params.id).catch(() => null);
  if (!current) return res.status(404).json({ message: "KYC record not found" });
  const filter = { _id: current._id };
  if (req.body.expectedUpdatedAt) {
    const expected = new Date(req.body.expectedUpdatedAt);
    if (!Number.isNaN(expected.getTime())) filter.updatedAt = expected;
  }
  const changed = [...Object.keys(set), ...Object.keys(unset)];
  const before = Object.fromEntries(changed.map((k) => [k, current[k] ?? null]));
  try {
    const record = await Model.findOneAndUpdate(filter, {
      ...(Object.keys(set).length ? { $set: set } : {}),
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
      // A changed value needs a fresh decision from the reviewer.
      $pull: { fieldReviews: { key: { $in: changed } } },
    }, { returnDocument: "after", runValidators: true }).populate("userId", "firstName lastName phone email role");
    if (!record) return res.status(409).json({ message: "This KYC record changed since you opened it. Reload it and edit again." });
    await auditService.log({ actorId: req.user.id, actorRole: req.user.role, action: "kyc_fields_updated", targetType: type === "driver" ? "DriverKyc" : "PassengerKyc", targetId: record._id, ipAddress: req.ip, metadata: { before, after: Object.fromEntries(changed.map((k) => [k, record[k] ?? null])), reason } });
    await require("../services/notificationService").createNotification(record.userId?._id || record.userId, "Verification details updated", `MOTA staff updated your ${type} verification details (${changed.length} field${changed.length > 1 ? "s" : ""}).`, "in_app", { event: "accountUpdate" }).catch(() => {});
    res.json({ message: `Updated ${changed.length} field${changed.length > 1 ? "s" : ""}.`, data: record, warnings });
  } catch (error) {
    res.status(error.code === 11000 ? 409 : 400).json({ message: error.code === 11000 ? "That value is already registered on another KYC record." : error.message });
  }
}

/** In-app, push and SMS message about a KYC decision. */
async function notifyReviewed(user, type, status, remarks) {
  if (!user) return;
  const notificationService = require("../services/notificationService");
  const { sendSMS } = require("../services/smsService");
  const ready = type === "driver" && user.registrationPaid && user.isActive;
  const text = status === "approved"
    ? (type === "driver"
      ? (ready ? "MOTA approved your documents. Open the app and slide Go online to start getting rides." : "MOTA approved your documents. Open the app to finish the last step and start getting rides.")
      : "MOTA verified your identity. You can book rides now.")
    : status === "correction"
      ? `MOTA needs a correction on your documents: ${String(remarks || "").slice(0, 120)}. Open the app to fix and resend. Help: 0733 700 075.`
      : `MOTA could not accept your documents: ${String(remarks || "").slice(0, 120)}. Call 0733 700 075 for help.`;
  const title = status === "approved" ? "You're approved" : status === "correction" ? "Fix your documents" : "Documents not accepted";
  const payload = { event: "kycReviewed", kycType: type, status };
  await notificationService.createNotification(user._id, title, text, "in_app", payload);
  await Promise.allSettled([
    notificationService.sendPushNotification(user._id, title, text, payload),
    user.phone ? sendSMS(user.phone, `MOTA: ${text}`, "kyc_reviewed") : null,
  ]);
}

async function adminReview(req, res) {
  const type = req.params.type;
  if (!['driver', 'passenger'].includes(type)) return res.status(400).json({ message: "KYC type must be driver or passenger" });
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({message:"Invalid KYC ID."});
  if (req.body.expectedUpdatedAt && !Number.isFinite(Date.parse(req.body.expectedUpdatedAt))) return res.status(400).json({message:"Invalid submission version. Refresh KYC details."});
  const status = req.body.status;
  if (!["approved", "correction", "rejected"].includes(status)) return res.status(400).json({ message: "Invalid KYC review status" });
  if (status !== "approved" && String(req.body.remarks || "").trim().length < 5) return res.status(400).json({ message: "Remarks are required for correction or rejection" });
  const Model = type === "driver" ? DriverKyc : PassengerKyc;
  const previous=await Model.findById(req.params.id);
  if(!previous)return res.status(404).json({message:'KYC record not found'});
  const fields=type==='driver'?driverFields:passengerFields;
  let reviews;
  try {
    if(req.body.fieldReviews!==undefined){
      if(!req.body.expectedUpdatedAt)return res.status(400).json({message:'Refresh KYC details before reviewing.'});
      reviews=require('../services/kycFieldReview').validateFieldReviews(fields,previous,req.body.fieldReviews,status).map(r=>({...r,reviewedAt:new Date(),reviewedBy:req.user.id}));
    } else if(status==='approved'&&previous.fieldReviews?.some(r=>r.status==='correction'))return res.status(400).json({message:'Resolve field corrections before approving KYC.'});
    if(status==='approved'&&fields.some(key=>key.endsWith('ExpiresAt')&&previous[key]&&new Date(previous[key]).getTime()<=Date.now()))return res.status(400).json({message:'Expired documents cannot be approved.'});
  }catch(error){return res.status(error.status||400).json({message:error.message});}
  const query={_id:req.params.id,...(req.body.expectedUpdatedAt||previous.updatedAt?{updatedAt:new Date(req.body.expectedUpdatedAt||previous.updatedAt)}:{})};
  const session = await mongoose.startSession();
  let record, reviewedUser;
  try {
    await session.withTransaction(async () => {
      record = await Model.findOneAndUpdate(query, {status,remarks:String(req.body.remarks || '').trim(),reviewedAt:new Date(),reviewedBy:req.user.id,...(reviews?{fieldReviews:reviews}:{})}, {returnDocument:"after",runValidators:true,session});
      if (!record) throw Object.assign(new Error('This KYC changed while you were reviewing it. Refresh the details.'), {status:409});
      reviewedUser = await User.findByIdAndUpdate(record.userId, {kycLevel:status === 'approved'?'full':'basic',...(status !== 'approved'?{isOnline:false}:{})}, {returnDocument:"after",session});
      if (!reviewedUser) throw Object.assign(new Error('The submitted account no longer exists.'), {status:409});
      if (status === 'approved') await require('../services/driverActivation').activateFullKycDriver(reviewedUser, {session});
    });
  } catch (error) {
    return res.status(error.status || 500).json({message:error.status?error.message:'Could not save KYC review. No changes were committed.'});
  } finally { await session.endSession(); }
  // Referral settlement is independent; a referral error must not report a committed review as failed.
  const warnings = [];
  if (status === 'approved') {
    try { await require('../services/referralService').trySettleReferral(record.userId); }
    catch (error) { warnings.push('KYC was saved, but referral settlement needs a retry.'); console.error('[KYC] Referral settlement:', error.message); }
  }
  await auditService.log({ actorId: req.user.id, actorRole: req.user.role, action: status === "approved" ? "kyc_verified" : "kyc_reviewed", targetType: type === "driver" ? "DriverKyc" : "PassengerKyc", targetId: record._id, ipAddress: req.ip, metadata: { kycType: type, status, remarks: req.body.remarks, fieldReviews:reviews } });
  // Tell the person straight away instead of leaving them to keep tapping "Refresh status".
  try { await notifyReviewed(reviewedUser, type, status, record.remarks); }
  catch (error) { console.error('[KYC] Review notification:', error.message); }
  res.json({ message: `${type} KYC ${status}`, data: record, warnings });
}

module.exports = { getMine, submitMine, saveDraft, updateExtras, adminList, adminDetail, adminReview, adminUpdateFields };
