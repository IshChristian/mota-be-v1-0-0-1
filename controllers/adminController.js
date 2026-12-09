const { validateRoleGrant, matchesRole } = require("../services/rolePermissions");
const adminService = require("../services/adminService");
const userService = require("../services/userService");
const configService = require("../services/configService");
const SystemConfig = require("../models/SystemConfig");
const User = require("../models/User");
const Role = require("../models/Role");
const bcrypt = require("bcrypt");
const auditService = require("../services/auditService");
const { STAFF_ROLES } = require("../constants/staffRoles");
const { effectivePermissions, validateGrant, scoped: reportScopes } = require("../services/reportAccess");
const canAssignReports = (actor, role, roleRecord, reportPermissions) => {
    try { validateGrant(actor, effectivePermissions({ role, roleId: roleRecord, reportPermissions }).filter(p => reportScopes.includes(p))); return true; } catch { return false; }
};
const Ride = require("../models/Ride");
const SupportCase = require("../models/SupportCase");
const DriverProfile = require("../models/DriverProfile");
const Upload = require("../models/Upload");
const Transaction = require("../models/Transaction");
const Loan = require("../models/Loan");
const Fine = require("../models/Fine"); 
const FineRequest = require("../models/FineRequest");
const Wallet = require("../models/Wallet");
const AuditLog = require("../models/AuditLog");
const AdminWalletAdjustment = require("../models/AdminWalletAdjustment");
const PassengerKyc = require("../models/PassengerKyc");
const DriverKyc = require("../models/DriverKyc");
const mongoose = require("mongoose");
const notificationService = require("../services/notificationService");
const { sendSMS } = require("../services/smsService");

const USER_ROLES = ["driver", "agent", "admin", "superadmin", "financial", "caller_support", "client", "manager", "moderator"];
const editableUserFields = ["firstName", "lastName", "phone", "email", "nationalId", "isActive", "isVerified", "isEmailVerified", "kycLevel", "registrationStatus", "registrationRemarks", "emergencyContactName", "emergencyContactPhone", "preferredPayment"];
const pickFields = (source, allowed) => allowed.reduce((result, field) => {
    if (Object.prototype.hasOwnProperty.call(source, field)) result[field] = source[field];
    return result;
}, {});
const auditContext = (req) => ({ actorId: req.user.id, actorRole: req.user.role, ipAddress: req.ip });
const publicUser = (user) => user.toObject ? user.toObject({ transform: (_doc, ret) => { delete ret.password; delete ret.twoFactorSecret; delete ret.otpToken; delete ret.emailOtpToken; return ret; } }) : user;
// Account secrets never leave the server; identity and money fields only for staff allowed to see them.
const USER_SECRETS = ["password", "otpToken", "emailOtpToken", "twoFactorSecret", "pushTokens", "tokenVersion"];
const staffUserView = (user, viewer) => {
    const plain = user?.toObject ? user.toObject() : { ...user };
    for (const key of USER_SECRETS) delete plain[key];
    const access = effectivePermissions(viewer);
    if (!access.includes("kyc:view")) delete plain.nationalId;
    if (!access.includes("wallet:view") && !access.includes("wallet:adjust")) delete plain.fuelVouchers;
    return plain;
};

const getUserDetails = async (req, res) => {
    try {
        const user = await userService.getUserById(req.params.id);
        if (!user) return res.status(404).json({ message: "User not found" });
        res.status(200).json({ data: staffUserView(user, req.user) });
    } catch (error) { res.status(500).json({ message: "Server error", error: error.message }); }
};

const getUserOverview = async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid user ID" });
        const id = new mongoose.Types.ObjectId(req.params.id);
        const user = await User.findById(id).select("-password -otpToken -emailOtpToken -twoFactorSecret -pushTokens").populate("roleId", "name permissions").populate("avatarId", "url format");
        if (!user) return res.status(404).json({ message: "User not found" });
        const [driverProfile, passengerKyc, driverKyc, uploads, rides, transactions, loans, fines, fineRequests, wallet, auditLogs] = await Promise.all([
            DriverProfile.findOne({ driverId: id }),
            PassengerKyc.findOne({ userId: id }),
            DriverKyc.findOne({ userId: id }),
            Upload.find({ userId: id }).sort({ createdAt: -1 }),
            Ride.find({ $or: [{ passengerId: id }, { driverId: id }] }).populate("passengerId driverId", "firstName lastName phone").sort({ createdAt: -1 }).limit(100),
            Transaction.find({ $or: [{ userId: id }, { driverId: id }, { agentId: id }] }).sort({ createdAt: -1 }).limit(100),
            Loan.find({ driverId: id }).sort({ createdAt: -1 }).limit(100), Fine.find({ driverId: id }).sort({ createdAt: -1 }).limit(100),
            FineRequest.find({ driverId: id }).sort({ createdAt: -1 }).limit(100), Wallet.findOne({ driverId: id }),
            AuditLog.find({ $or: [{ actorId: id }, { targetId: id }] }).populate("actorId", "firstName lastName role").sort({ timestamp: -1 }).limit(100),
        ]);
        const access=effectivePermissions(req.user),has=(permission)=>access.includes(permission);
        res.json({data:{user:staffUserView(user,req.user),driverProfile:has('driver:view')?driverProfile:null,passengerKyc:has('kyc:view')?passengerKyc:null,driverKyc:has('kyc:view')?driverKyc:null,uploads:has('kyc:view')?uploads:[],rides:has('ride:view')?rides:[],transactions:has('transaction:view')||has('finance:view')?transactions:[],loans:has('loan:view')?loans:[],fines:has('fines:view')?fines:[],fineRequests:has('fines:view')?fineRequests:[],wallet:has('wallet:view')||has('wallet:adjust')?wallet:null,auditLogs:has('audit:view')?auditLogs.map(row=>require('../services/reportService').safe(row.toObject?row.toObject():row,has('audit:sensitive'))):[]}});
    } catch (error) { res.status(500).json({ message: "Server error", error: error.message }); }
};

const updateDriverProfile = async (req, res) => {
    try {
        const allowed = pickFields(req.body, ["plateNumber", "cooperativeName", "nid", "insuranceAttachment", "permitAttachment", "permitId", "code"]);
        const profile = await DriverProfile.findOneAndUpdate({ driverId: req.params.id }, allowed, { returnDocument: "after", runValidators: true });
        if (!profile) return res.status(404).json({ message: "Driver profile not found" });
        await auditService.log({ ...auditContext(req), action: "driver_profile_updated", targetType: "DriverProfile", targetId: profile._id, metadata: { changes: allowed, driverId: req.params.id } });
        res.json({ message: "Driver profile updated", data: profile });
    } catch (error) { res.status(error.code === 11000 ? 409 : 400).json({ message: error.code === 11000 ? "Plate, NID or permit already exists" : error.message }); }
};

const adjustDriverWallet = async (req, res) => {
    const amount = Number(req.body.amount); const reason = String(req.body.reason || "").trim(); const idempotencyKey = String(req.get("Idempotency-Key") || req.body.idempotencyKey || "").trim();
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10000000) return res.status(400).json({ message: "Amount must be non-zero and within 10,000,000 RWF" });
    if (reason.length < 5) return res.status(400).json({ message: "A reason of at least 5 characters is required" });
    if (idempotencyKey.length < 16 || idempotencyKey.length > 128) return res.status(400).json({ message: "A valid idempotency key is required" });
    const existing = await AdminWalletAdjustment.findOne({ idempotencyKey }); if (existing) return res.json({ message: "Adjustment already processed", data: existing, idempotent: true });
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            const driver = await User.findById(req.params.id).session(session); if (!driver) throw Object.assign(new Error("User not found"), { status: 404 });
            let wallet = await Wallet.findOne({ driverId: driver._id }).session(session); if (!wallet) [wallet] = await Wallet.create([{ driverId: driver._id, balance: 0 }], { session });
            if (wallet.balance + amount < 0) throw Object.assign(new Error("Adjustment would make the wallet balance negative"), { status: 409 });
            wallet.balance += amount; await wallet.save({ session });
            const [transaction] = await Transaction.create([{ driverId: driver._id, amount, type: amount > 0 ? "admin_credit" : "admin_debit", status: "successful", reference: idempotencyKey, description: reason }], { session });
            [result] = await AdminWalletAdjustment.create([{ idempotencyKey, driverId: driver._id, actorId: req.user.id, amount, reason, transactionId: transaction._id, balanceAfter: wallet.balance }], { session });
        });
        await auditService.log({ ...auditContext(req), action: "wallet_adjusted", targetType: "User", targetId: req.params.id, metadata: { amount, reason, idempotencyKey, balanceAfter: result.balanceAfter } });
        res.status(201).json({ message: "Wallet adjusted", data: result });
    } catch (error) {
        if (error.code === 11000) { const item = await AdminWalletAdjustment.findOne({ idempotencyKey }); return res.json({ message: "Adjustment already processed", data: item, idempotent: true }); }
        res.status(error.status || 500).json({ message: error.message });
    } finally { await session.endSession(); }
};

const createUserAccount = async (req, res) => {
    try {
        const { firstName, lastName, phone, email, password, role = "client", roleId } = req.body;
        if (!firstName || !lastName || !phone || !password) return res.status(400).json({ message: "First name, last name, phone and password are required" });
        if (!USER_ROLES.includes(role)) return res.status(400).json({ message: "Invalid role" });
        if (password.length < 8) return res.status(400).json({ message: "Password must contain at least 8 characters" });
        if (role === "superadmin" && req.user.role !== "superadmin") return res.status(403).json({ message: "Only a superadmin can create another superadmin" });
        if (await User.exists({ $or: [{ phone }, ...(email ? [{ email: email.toLowerCase() }] : [])] })) return res.status(409).json({ message: "Phone or email is already registered" });
        let selectedRole = null;
        if (roleId) {
            if (!mongoose.isValidObjectId(roleId)) return res.status(400).json({message:"Invalid role ID"});
            selectedRole = await Role.findById(roleId);
            if (!matchesRole(selectedRole, role)) return res.status(400).json({ message: "Role record does not match the selected role" });
        } else if (STAFF_ROLES.includes(role)) selectedRole = await Role.findOne({ name: role });
        validateRoleGrant(req.user, effectivePermissions({role,roleId:selectedRole}));
        if (!canAssignReports(req.user, role, selectedRole)) return res.status(403).json({ message: "You cannot grant this role’s reporting access. Ask superadmin to assign it." });
        const user = await User.create({ ...pickFields(req.body, editableUserFields), firstName, lastName, phone, email: email?.toLowerCase(), role, roleId: selectedRole?._id, password: await bcrypt.hash(password, 12) });
        await auditService.log({ ...auditContext(req), action: "user_created", targetType: "User", targetId: user._id, metadata: { after: publicUser(user) } });
        res.status(201).json({ message: "User created", data: publicUser(user) });
    } catch (error) { res.status(error.status || (error.code === 11000 ? 409 : 500)).json({ message: error.status ? error.message : error.code === 11000 ? "Phone, email or national ID already exists" : "Server error", error: error.message }); }
};

/** "full" comes from approving the submitted KYC, never from editing the account around that review. */
const assertKycReviewed = async (user, kycLevel) => {
    if (kycLevel !== "full" || user.kycLevel === "full") return;
    const Kyc = user.role === "driver" ? DriverKyc : ["client", "passenger"].includes(user.role) ? PassengerKyc : null;
    const kyc = Kyc && await Kyc.findOne({ userId: user._id }).select("status").lean();
    // A driver with no KYC record has sent nothing: there is nothing to approve yet.
    if ((kyc && kyc.status !== "approved") || (!kyc && user.role === "driver")) throw Object.assign(new Error("This person's KYC hasn't been approved. Review it on the KYC page."), { status: 409 });
};

/** A driver's registration is approved only after their KYC is approved, never before. */
const assertDriverVerified = async (user, registrationStatus) => {
    if (user.role !== "driver" || registrationStatus !== "approved" || user.registrationStatus === "approved") return;
    const kyc = await DriverKyc.findOne({ userId: user._id }).select("status").lean();
    if (!["submitted", "approved"].includes(kyc?.status)) throw Object.assign(new Error("This driver hasn't finished verification yet. They are approved automatically when they send it."), { status: 409 });
};

const updateUserAccount = async (req, res) => {
    try {
        const before = await User.findById(req.params.id);
        if (!before) return res.status(404).json({ message: "User not found" });
        const updates = pickFields(req.body, editableUserFields);
        await assertKycReviewed(before, updates.kycLevel);
        await assertDriverVerified(before, updates.registrationStatus);
        if (updates.email) updates.email = updates.email.toLowerCase();
        // A new number hasn't been paid from: it must prove itself again, unless staff verify it explicitly.
        // (The admin panel sends the whole form, so an unchanged isVerified is not an explicit choice.)
        const verifiedByStaff = updates.isVerified === true && before.isVerified !== true;
        if (updates.phone && !verifiedByStaff && !require("../services/phoneProofService").samePhone(updates.phone, before.phone)) updates.isVerified = false;
        if (req.params.id === req.user.id && updates.isActive === false) return res.status(400).json({ message: "You cannot deactivate your own account" });
        if (before.role === "superadmin" && updates.isActive === false && await User.countDocuments({ role: "superadmin", isActive: true }) <= 1) return res.status(409).json({ message: "The last active superadmin cannot be deactivated" });
        const user = await userService.updateUser(req.params.id, updates);
        await auditService.log({ ...auditContext(req), action: "user_updated", targetType: "User", targetId: user._id, metadata: { before: publicUser(before), changes: updates } });
        res.status(200).json({ message: "User updated", data: publicUser(user) });
    } catch (error) { res.status(error.status || (error.code === 11000 ? 409 : 500)).json({ message: error.status ? error.message : error.code === 11000 ? "Phone, email or national ID already exists" : "Server error", error: error.message }); }
};

const assignUserRole = async (req, res) => {
    try {
        const { role, roleId } = req.body;
        if (!USER_ROLES.includes(role)) return res.status(400).json({ message: "Invalid role" });
        if (role === "superadmin" && req.user.role !== "superadmin") return res.status(403).json({ message: "Only a superadmin can assign the superadmin role" });
        const before = await User.findById(req.params.id);
        if (!before) return res.status(404).json({ message: "User not found" });
        if (before.role === "superadmin" && req.user.role !== "superadmin") return res.status(403).json({ message: "Only superadmin can change another superadmin." });
        if (req.params.id === req.user.id && before.role !== role) return res.status(400).json({ message: "You cannot change your own role" });
        if (before.role === "superadmin" && role !== "superadmin" && await User.countDocuments({ role: "superadmin", isActive: true }) <= 1) return res.status(409).json({ message: "The last active superadmin cannot be demoted" });
        let selectedRole = null;
        if (roleId) {
            if (!mongoose.isValidObjectId(roleId)) return res.status(400).json({message:"Invalid role ID"});
            selectedRole = await Role.findById(roleId);
            if (!selectedRole) return res.status(400).json({message:"Role record not found"});
        }
        else if (STAFF_ROLES.includes(role)) selectedRole = await Role.findOne({ name: role });
        if (STAFF_ROLES.includes(role) && (!matchesRole(selectedRole, role))) return res.status(400).json({ message: "A matching staff role record is required" });
        if (selectedRole && !matchesRole(selectedRole, role)) return res.status(400).json({ message: "Role record does not match the selected role." });
        validateRoleGrant(req.user, effectivePermissions({role,roleId:selectedRole,reportPermissions:before.reportPermissions}));
        if (!canAssignReports(req.user, role, selectedRole, before.reportPermissions)) return res.status(403).json({ message: "You cannot grant this role’s reporting access. Ask superadmin to assign it." });
        const user = await userService.updateUser(req.params.id, { role, roleId: selectedRole?._id || null });
        await auditService.log({ ...auditContext(req), action: "user_role_assigned", targetType: "User", targetId: user._id, metadata: { before: before.role, after: role } });
        res.status(200).json({ message: "Role assigned", data: publicUser(user) });
    } catch (error) { res.status(error.status || 500).json({ message: error.status ? error.message : "Server error", error: error.message }); }
};

const getRidesList = async (req, res) => {
    try {
        const page = Math.max(parseInt(req.query.page) || 1, 1); const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
        const filter = req.query.status ? { rideStatus: req.query.status } : {};
        const [data, total] = await Promise.all([Ride.find(filter).populate("passengerId driverId", "firstName lastName phone").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit), Ride.countDocuments(filter)]);
        res.json({ data, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (error) { res.status(500).json({ message: "Server error", error: error.message }); }
};
const cancelRideAsAdmin = async (req, res) => {
    try {
        const ride = await Ride.findById(req.params.id); if (!ride) return res.status(404).json({ message: "Ride not found" });
        if (["completed", "cancelled", "expired"].includes(ride.rideStatus)) return res.status(409).json({ message: `A ${ride.rideStatus} ride cannot be cancelled` });
        const before = ride.rideStatus; ride.rideStatus = "cancelled"; ride.status = "cancelled"; ride.cancelledBy = req.user.id; ride.cancellationReason = String(req.body.reason || "Cancelled by administrator").slice(0, 500); ride.cancelledAt = new Date(); await ride.save();
        await auditService.log({ ...auditContext(req), action: "ride_admin_cancelled", targetType: "Ride", targetId: ride._id, metadata: { before, reason: ride.cancellationReason } });
        res.json({ message: "Ride cancelled", data: ride });
    } catch (error) { res.status(500).json({ message: "Server error", error: error.message }); }
};
const getSupportCases = async (req, res) => { try { const filter = req.query.status ? { status: req.query.status } : {}; const data = await SupportCase.find(filter).populate("customerId driverId assignedTo createdBy", "firstName lastName phone email role").populate("rideId").sort({ createdAt: -1 }).limit(200); res.json({ data }); } catch (error) { res.status(500).json({ message: "Server error", error: error.message }); } };
const getSupportCaseDetails = async (req, res) => { try { const item = await SupportCase.findById(req.params.id).populate("customerId driverId assignedTo createdBy contactHistory.createdBy", "firstName lastName phone email role").populate("rideId"); if (!item) return res.status(404).json({ message: "Support case not found" }); res.json({ data: item }); } catch (error) { res.status(500).json({ message: "Server error", error: error.message }); } };
const createSupportCase = async (req, res) => { try { const { customerId, rideId, driverId, category, subject, description, priority = "normal", assignedTo } = req.body; if (!subject || !description) return res.status(400).json({ message: "Subject and description are required" }); const item = await SupportCase.create({ customerId, rideId, driverId, category, subject, description, priority, assignedTo, createdBy: req.user.id }); await auditService.log({ ...auditContext(req), action: "support_case_created", targetType: "SupportCase", targetId: item._id, metadata: { subject, priority, rideId } }); res.status(201).json({ message: "Support case created", data: item }); } catch (error) { res.status(400).json({ message: error.message }); } };
const updateSupportCase = async (req, res) => { try { const allowed = pickFields(req.body, ["subject", "description", "priority", "status", "assignedTo", "resolution", "rideId", "customerId", "driverId", "category", "escalated"]); const before = await SupportCase.findById(req.params.id); if (!before) return res.status(404).json({ message: "Support case not found" }); if (["resolved", "closed"].includes(allowed.status) && !allowed.resolution && !before.resolution) return res.status(400).json({ message: "Resolution is required before resolving or closing a case" }); const item = await SupportCase.findByIdAndUpdate(req.params.id, allowed, { returnDocument: "after", runValidators: true }); await auditService.log({ ...auditContext(req), action: "support_case_updated", targetType: "SupportCase", targetId: item._id, metadata: { changes: allowed } }); res.json({ message: "Support case updated", data: item }); } catch (error) { res.status(400).json({ message: error.message }); } };
const deleteSupportCase = async (req, res) => { try { const item = await SupportCase.findByIdAndDelete(req.params.id); if (!item) return res.status(404).json({ message: "Support case not found" }); await auditService.log({ ...auditContext(req), action: "support_case_deleted", targetType: "SupportCase", targetId: item._id, metadata: { subject: item.subject } }); res.json({ message: "Support case deleted" }); } catch (error) { res.status(500).json({ message: "Server error", error: error.message }); } };
const getSupportOperations = async (req, res) => { try { const activeStatuses = ["requested", "searching", "accepted", "approaching", "arrived", "start_requested", "in_progress", "stop_requested", "awaiting_payment"]; const [cases, rides, drivers] = await Promise.all([SupportCase.find({ status: { $in: ["open", "in_progress"] } }).populate("customerId driverId assignedTo", "firstName lastName phone email role").populate("rideId").sort({ priority: -1, createdAt: -1 }).limit(100), Ride.find({ rideStatus: { $in: activeStatuses } }).populate("passengerId driverId", "firstName lastName phone email isOnline lastLocation lastLocationAt").sort({ requestedAt: -1 }).limit(100), User.find({ role: "driver", isActive: true, isOnline: true, lastLocationAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) } }).select("firstName lastName phone isOnline lastLocation lastLocationAt")]); res.json({ data: { cases, rides, drivers } }); } catch (error) { res.status(500).json({ message: "Server error", error: error.message }); } };
const logSupportContact = async (req, res) => { try { const { channel, direction = "outbound", outcome, note } = req.body; const allowedChannels = ["call", "sms", "email", "push", "in_app"]; const allowedOutcomes = ["answered", "no_answer", "sent", "failed", "callback_requested", "resolved"]; if (!allowedChannels.includes(channel) || !allowedOutcomes.includes(outcome) || !note) return res.status(400).json({ message: "Valid channel, outcome and note are required" }); const item = await SupportCase.findByIdAndUpdate(req.params.id, { $push: { contactHistory: { channel, direction, outcome, note, createdBy: req.user.id } }, $set: { status: outcome === "resolved" ? "resolved" : "in_progress" } }, { returnDocument: "after", runValidators: true }); if (!item) return res.status(404).json({ message: "Support case not found" }); await auditService.log({ ...auditContext(req), action: "support_contact_logged", targetType: "SupportCase", targetId: item._id, metadata: { channel, direction, outcome } }); res.json({ message: "Contact logged", data: item }); } catch (error) { res.status(400).json({ message: error.message }); } };
const notifySupportPassenger = async (req, res) => { try { const item = await SupportCase.findById(req.params.id); if (!item?.rideId) return res.status(404).json({ message: "Support case or linked ride not found" }); const ride = await Ride.findById(item.rideId).populate("driverId", "firstName lastName phone"); const passenger = await User.findById(ride?.passengerId).select("firstName phone email +pushTokens"); if (!ride || !passenger) return res.status(404).json({ message: "Ride passenger not found" }); const driverName = ride.driverId ? `${ride.driverId.firstName} ${ride.driverId.lastName}` : "your MOTA driver"; const message = `MOTA: ${driverName} accepted your ride. Current status: ${ride.rideStatus}. Fare: ${ride.fare || ride.offeredFare} RWF.`; await notificationService.createNotification(passenger._id, "Ride update", message, "in_app", { rideId: ride._id, rideStatus: ride.rideStatus }); const results = await Promise.allSettled([sendSMS(passenger.phone, message, "support_ride_update"), passenger.email ? notificationService.sendEmail(passenger.email, "MOTA ride update", message) : Promise.resolve(false), notificationService.sendPushNotification(passenger._id, "Ride update", message, { rideId: String(ride._id), rideStatus: ride.rideStatus })]); item.lastPassengerNotificationAt = new Date(); item.contactHistory.push({ channel: "in_app", direction: "outbound", outcome: "sent", note: `Ride notification resent for ${ride.rideStatus}`, createdBy: req.user.id }); await item.save(); await auditService.log({ ...auditContext(req), action: "passenger_renotified", targetType: "Ride", targetId: ride._id, metadata: { supportCaseId: item._id, results: results.map(result => result.status) } }); res.json({ message: "Passenger notification attempted on all configured channels", data: { statuses: results.map(result => result.status), notifiedAt: item.lastPassengerNotificationAt } }); } catch (error) { res.status(500).json({ message: error.message }); } };
/** Live map: text a driver from MOTA's SMS sender. The audit log records the attempt either way. */
const smsDriver = async (req, res) => {
    try {
        const message = String(req.body?.message || "").trim();
        if (!message || message.length > 320) return res.status(400).json({ message: "Write a message of up to 320 characters." });
        const driver = mongoose.isValidObjectId(req.params.id) ? await User.findOne({ _id: req.params.id, role: "driver" }).select("phone") : null;
        if (!driver) return res.status(404).json({ message: "Driver not found" });
        const sent = await sendSMS(driver.phone, message, "system_alert");
        await auditService.log({ ...auditContext(req), action: "driver_sms_sent", targetType: "User", targetId: driver._id, metadata: { message, sent } });
        if (!sent) return res.status(502).json({ message: "The SMS provider did not accept the message. Call the driver or text from your phone." });
        res.json({ message: "SMS sent" });
    } catch (error) { res.status(500).json({ message: "Unable to send the SMS" }); }
};
const assignRideBySupport = async (req, res) => { try { const { driverId, supportCaseId } = req.body; if (!mongoose.isValidObjectId(driverId)) return res.status(400).json({ message: "Valid driverId is required" }); const driver = await User.findOne({ _id: driverId, role: "driver", isActive: true, isOnline: true, lastLocationAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) } }); if (!driver) return res.status(409).json({ message: "Driver is unavailable or location is stale" }); const engine = require("../services/rideEngineService"); let ride; try { ride = await engine.claimForDriver(driverId, req.params.id, () => Ride.findOneAndUpdate({ _id: req.params.id, rideStatus: { $in: ["requested", "searching"] }, driverId: null }, { $set: { driverId, rideStatus: "approaching", acceptedAt: new Date() }, $addToSet: { notifiedDrivers: driverId } }, { returnDocument: "after" })); } catch (error) { if (error.status === 409) return res.status(409).json({ message: error.code === "DRIVER_BUSY" ? "Driver already has an active ride" : error.message }); throw error; } if (!ride) return res.status(409).json({ message: "Ride is no longer assignable" }); engine.closeOffers(ride, driverId); engine.sendLater(() => engine.releaseOtherOffers(driverId, ride._id)); const passenger = await User.findById(ride.passengerId); if (!passenger) return res.status(409).json({ message: "Ride passenger account is unavailable; assignment was saved but no notification was sent", data: ride }); const message = `MOTA support assigned driver ${driver.firstName} ${driver.lastName} to your ride. Fare: ${ride.fare || ride.offeredFare} RWF.`; await Promise.allSettled([notificationService.createNotification(passenger._id, "Driver assigned", message, "in_app", { rideId: ride._id, driverId }), sendSMS(passenger.phone, message, "support_driver_assigned"), notificationService.sendPushNotification(passenger._id, "Driver assigned", message, { rideId: String(ride._id), driverId: String(driverId) })]); if (supportCaseId) await SupportCase.findByIdAndUpdate(supportCaseId, { rideId: ride._id, customerId: ride.passengerId, driverId, assignedTo: req.user.id, status: "in_progress", $push: { contactHistory: { channel: "in_app", outcome: "sent", note: "Driver manually assigned by support", createdBy: req.user.id } } }); await auditService.log({ ...auditContext(req), action: "support_ride_assigned", targetType: "Ride", targetId: ride._id, metadata: { driverId, supportCaseId } }); res.json({ message: "Driver assigned and passenger notified", data: ride }); } catch (error) { res.status(500).json({ message: error.message }); } };

const createRideBySupport = async (req, res) => { try {
    const { passengerId, pickup, destination, offeredFare, passengers = 1, paymentMethod = "cash", scheduledDate, scheduledTime } = req.body;
    if (!mongoose.isValidObjectId(passengerId)) return res.status(400).json({ message: "Valid passengerId is required" });
    const passenger = await User.findOne({ _id: passengerId, role: { $in: ["client", "passenger"] }, isActive: true });
    if (!passenger) return res.status(404).json({ message: "Active passenger not found" });
    const validPoint = point => Number.isFinite(point?.latitude) && Number.isFinite(point?.longitude);
    if (!validPoint(pickup) || !validPoint(destination)) return res.status(400).json({ message: "Valid pickup and destination coordinates are required" });
    const fare = Number(offeredFare); if (!Number.isFinite(fare) || fare <= 0) return res.status(400).json({ message: "A positive offeredFare is required" });
    const ride = await Ride.create({ passengerId, pickup, destination, offeredFare: fare, fare, passengers, paymentMethod, scheduledDate, scheduledTime, rideStatus: "searching", requestedAt: new Date(), expiresAt: new Date(Date.now() + 15 * 60 * 1000) });
    await notificationService.createNotification(passenger._id, "Ride requested by support", "MOTA support created a ride request for you.", "in_app", { rideId: ride._id });
    await auditService.log({ ...auditContext(req), action: "support_ride_created", targetType: "Ride", targetId: ride._id, metadata: { passengerId, offeredFare: fare } });
    res.status(201).json({ message: "Ride request created", data: ride });
} catch (error) { res.status(400).json({ message: error.message }); } };

const updateRideBySupport = async (req, res) => { try {
    const allowed = pickFields(req.body, ["pickup", "destination", "offeredFare", "fare", "passengers", "paymentMethod", "paymentStatus", "rideStatus", "scheduledDate", "scheduledTime"]);
    const statuses = ["requested", "searching", "accepted", "approaching", "arrived", "start_requested", "in_progress", "stop_requested", "awaiting_payment", "completed", "cancelled", "expired"];
    if (allowed.rideStatus && !statuses.includes(allowed.rideStatus)) return res.status(400).json({ message: "Invalid ride status" });
    const ride = await Ride.findByIdAndUpdate(req.params.id, allowed, { returnDocument: "after", runValidators: true }).populate("passengerId driverId", "firstName lastName phone email lastLocation lastLocationAt");
    if (!ride) return res.status(404).json({ message: "Ride not found" });
    await auditService.log({ ...auditContext(req), action: "support_ride_updated", targetType: "Ride", targetId: ride._id, metadata: { changes: allowed } });
    res.json({ message: "Ride updated", data: ride });
} catch (error) { res.status(400).json({ message: error.message }); } };

const getUsersList = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;

        const result = await userService.getUsers({}, page, limit);
        res.status(200).json({ ...result, data: result.data.map((user) => staffUserView(user, req.user)) });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const banUserAccount = async (req, res) => {
    try {
        const user = await adminService.banUser(req.params.id);
        if (!user) return res.status(404).json({ message: "User not found" });

        res.status(200).json({ message: "User banned successfully", data: user });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const unbanUserAccount = async (req, res) => {
    try {
        const user = await adminService.unbanUser(req.params.id);
        if (!user) return res.status(404).json({ message: "User not found" });

        res.status(200).json({ message: "User unbanned successfully", data: user });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const deleteUserAccount = async (req, res) => {
    try {
        if (req.params.id === req.user.id) return res.status(400).json({ message: "You cannot delete your own account" });
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ message: "User not found" });
        if (user.role === "superadmin" && await User.countDocuments({ role: "superadmin", isActive: true }) <= 1) return res.status(409).json({ message: "The last active superadmin cannot be deleted" });
        await userService.deleteUser(req.params.id);
        await auditService.log({ ...auditContext(req), action: "user_deleted", targetType: "User", targetId: user._id, metadata: { before: publicUser(user) } });
        res.status(200).json({ message: "User account deleted entirely" });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getStats = async (req, res) => {
    try {
        const stats = await adminService.getSystemStats();
        res.status(200).json({ data: stats });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/** Returns an error message for values the app can't use, else null. */
function validateSetting(key, value) {
    if (key === "fuel_stations") {
        try {
            const list = JSON.parse(value);
            if (!Array.isArray(list) || list.some((s) => !s || !s.name)) return "fuel_stations must be a JSON list of stations, each with a name.";
        } catch { return "fuel_stations must be valid JSON."; }
    }
    if (key === "fuel_voucher_min_tier" && !["Bronze", "Silver", "Gold", "Platinum"].includes(value)) return "Tier must be Bronze, Silver, Gold or Platinum.";
    if (["fuel_voucher_amount", "fuel_voucher_daily_limit", "ride_base_fare", "ride_per_km_rate", "ride_minimum_fare", "car_ride_base_fare", "car_ride_per_km_rate", "car_ride_minimum_fare", "parcel_surcharge"].includes(key) && (!Number.isFinite(Number(value)) || Number(value) < 0)) return `${key} must be a number of 0 or more.`;
    if (key === "mobile_release") {
        if (!value || typeof value !== "object" || Array.isArray(value)) return "App version settings must be an object.";
        const semver = /^\d+\.\d+\.\d+$/;
        for (const field of ["version", "minVersion"]) if (value[field] && !semver.test(value[field])) return `${field === "version" ? "Latest version" : "Minimum version"} must look like 1.2.0.`;
        if (value.minVersion && !value.version) return "Set the latest version too.";
        const n = (v) => v.split(".").map(Number);
        if (value.minVersion && value.version) {
            const [a, b] = [n(value.minVersion), n(value.version)];
            const firstDiff = a.findIndex((x, i) => x !== b[i]);
            if (firstDiff >= 0 && a[firstDiff] > b[firstDiff]) return "Minimum version can't be newer than the latest version.";
        }
        for (const field of ["playStoreUrl", "appStoreUrl", "downloaderUrl", "websiteUrl"]) if (value[field] && !/^https:\/\/\S+$/.test(value[field])) return "Store links must start with https://";
        if (value.message && String(value.message).length > 300) return "Keep the update message under 300 characters.";
    }
    return null;
}

const updateSystemConfig = async (req, res) => {
    try {
        const { key, value, description } = req.body;
        if (!key || value === undefined) {
            return res.status(400).json({ message: "Key and value are required" });
        }
        // Financial settings (fees, commission, rewards, fuel) need settings:financial, not just settings:update.
        const existing = await SystemConfig.findOne({ key }).select("category").lean();
        const category = existing?.category || (/fee|commission|reward|fuel_voucher|loan|fare|cash_out|price|amount/.test(key) ? "financial" : "general");
        if (category === "financial" && !require("../services/accessService").can(req.user, "settings:financial")) {
            return res.status(403).json({ message: "Changing financial settings requires the settings:financial permission." });
        }
        const invalid = validateSetting(key, value);
        if (invalid) return res.status(400).json({ message: invalid });
        const config = await configService.setConfig(key, value, description, req.user.id);
        res.status(200).json({ message: "System configuration updated", data: config });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getSystemConfigs = async (req, res) => {
    try {
        const configs = await SystemConfig.find({}).populate("updatedBy", "firstName lastName");
        res.status(200).json({ data: configs });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// ─── NEW ADMIN ROUTES ─────────────────────────────────────────────────────

const getDriversList = async (req, res) => {
    try {
        const { page = 1, limit = 20, search } = req.query;
        const filters = search ? { $or: [{ firstName: new RegExp(search, "i") }, { lastName: new RegExp(search, "i") }, { phone: new RegExp(search, "i") }] } : {};
        const result = await adminService.getDrivers(filters, parseInt(page), parseInt(limit));
        res.status(200).json(result);
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getDriverDetails = async (req, res) => {
    try {
        const driver = await userService.getUserById(req.params.id);
        const DriverProfile = require("../models/DriverProfile");
        const profile = await DriverProfile.findOne({ driverId: req.params.id });
        res.status(200).json({ user: driver, profile });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updateUserStatus = async (req, res) => {
    try {
        const { isActive } = req.body;
        const user = await User.findByIdAndUpdate(req.params.id, { isActive, activationBlocked:!isActive }, { returnDocument: "after" });
        res.status(200).json({ message: "User status updated", data: user });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const verifyUser = async (req, res) => {
    try {
        const user = await User.findByIdAndUpdate(req.params.id, { isVerified: true }, { returnDocument: "after" });
        res.status(200).json({ message: "User verified manually", data: user });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updateKYC = async (req, res) => {
    try {
        const { kycLevel } = req.body;
        if (!["basic", "full"].includes(kycLevel)) return res.status(400).json({ message: "KYC level must be basic or full" });
        const before = await User.findById(req.params.id);
        if (!before) return res.status(404).json({ message: "User not found" });
        await assertKycReviewed(before, kycLevel);
        const user = await User.findByIdAndUpdate(req.params.id, { kycLevel }, { returnDocument: "after" });
        await auditService.log({ ...auditContext(req), action: "user_updated", targetType: "User", targetId: user._id, metadata: { before: { kycLevel: before.kycLevel }, changes: { kycLevel } } });
        res.status(200).json({ message: "KYC level updated", data: user });
    } catch (error) {
        res.status(error.status || 500).json({ message: error.status ? error.message : "Server error", error: error.message });
    }
};

const getAgentsRegistrations = async (req, res) => {
    try {
        const stats = await adminService.getAgentsStats();
        res.status(200).json({ data: stats });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const approveFine = async (req, res) => {
    try {
        const { id, status, amount } = req.body; // id = fine _id, status = 'approved' or 'rejected'
        const Fine = require("../models/Fine");
        const User = require("../models/User");
        const { sendSMS } = require("../services/smsService");

        const fine = await Fine.findById(id);
        if (!fine) return res.status(404).json({ message: "Fine not found" });

        let smsMessage = "";

        if (status === "approved") {
            const finalAmount = amount || fine.amount;
            if (finalAmount <= 0) return res.status(400).json({ message: "Amount must be greater than 0 for approval" });

            const interestRate = await configService.getConfig("fine_interest_rate", 0.05);
            const totalWithInterest = Math.round(finalAmount * (1 + interestRate));

            fine.status = "approved";
            fine.amount = finalAmount;
            fine.interestRate = interestRate;
            fine.totalAmountWithInterest = totalWithInterest;
            fine.reviewedBy = req.user.id;
            fine.reviewedAt = Date.now();
            await fine.save();
            smsMessage = `MOTA: Fine ${fine.fineId} approved. Amount: ${finalAmount} RWF. Total with interest: ${totalWithInterest} RWF.`;
        } else {
            fine.status = status;
            fine.reviewedBy = req.user.id;
            fine.reviewedAt = Date.now();
            await fine.save();
            smsMessage = `MOTA: Your fine request ${fine.fineId} was rejected by admin.`;
        }

        const driverUser = await User.findById(fine.driverId);
        if (driverUser && driverUser.phone) {
            await sendSMS(driverUser.phone, smsMessage, "fine_review");
        }

        res.status(200).json({ message: `Fine ${status}`, data: fine });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getPendingFineRequests = async (req, res) => {
    try {
        const Fine = require("../models/Fine");
        const pendingFines = await Fine.find({ status: "pending" })
            .populate("driverId", "firstName lastName phone nationalId")
            .sort({ createdAt: -1 });

        res.status(200).json({ data: pendingFines });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updateFinancialSettings = async (req, res) => {
    try {
        const {
            registration_fee, agent_registration_fee, ride_commission_percentage,
            cash_out_fee_percentage, agent_cash_in_fee_percentage,
            referral_reward_amount, fine_loan_interest_rate,
            fine_loan_max_amount, fine_loan_auto_repayment_percentage,
            fine_loan_max_duration_days,
            tier_bronze_rides, tier_silver_rides, tier_gold_rides,
            tier_platinum_rides, tier_gorilla_rides
        } = req.body;
        const updates = [];

        // Financial settings
        if (registration_fee !== undefined) updates.push(configService.setConfig("registration_fee", registration_fee, "Driver registration fee", req.user.id));
        if (agent_registration_fee !== undefined) updates.push(configService.setConfig("agent_registration_fee", agent_registration_fee, "Agent registration fee", req.user.id));
        if (ride_commission_percentage !== undefined) updates.push(configService.setConfig("ride_commission_percentage", ride_commission_percentage, "Ride commission %", req.user.id));
        if (cash_out_fee_percentage !== undefined) updates.push(configService.setConfig("cash_out_fee_percentage", cash_out_fee_percentage, "Cash-out fee %", req.user.id));
        if (agent_cash_in_fee_percentage !== undefined) updates.push(configService.setConfig("agent_cash_in_fee_percentage", agent_cash_in_fee_percentage, "Agent cash-in fee %", req.user.id));
        if (referral_reward_amount !== undefined) updates.push(configService.setConfig("referral_reward_amount", referral_reward_amount, "Referral reward amount", req.user.id));

        // Loan settings
        if (fine_loan_interest_rate !== undefined) updates.push(configService.setConfig("fine_loan_interest_rate", fine_loan_interest_rate, "Fine loan interest rate %", req.user.id));
        if (fine_loan_max_amount !== undefined) updates.push(configService.setConfig("fine_loan_max_amount", fine_loan_max_amount, "Max loan amount", req.user.id));
        if (fine_loan_auto_repayment_percentage !== undefined) updates.push(configService.setConfig("fine_loan_auto_repayment_percentage", fine_loan_auto_repayment_percentage, "Loan auto-repayment %", req.user.id));
        if (fine_loan_max_duration_days !== undefined) updates.push(configService.setConfig("fine_loan_max_duration_days", fine_loan_max_duration_days, "Max loan duration days", req.user.id));

        // Tier thresholds
        if (tier_bronze_rides !== undefined) updates.push(configService.setConfig("tier_bronze_rides", tier_bronze_rides, "Bronze tier rides required (lifetime)", req.user.id));
        if (tier_silver_rides !== undefined) updates.push(configService.setConfig("tier_silver_rides", tier_silver_rides, "Silver tier rides required (lifetime)", req.user.id));
        if (tier_gold_rides !== undefined) updates.push(configService.setConfig("tier_gold_rides", tier_gold_rides, "Gold tier rides required (lifetime)", req.user.id));
        if (tier_platinum_rides !== undefined) updates.push(configService.setConfig("tier_platinum_rides", tier_platinum_rides, "Platinum tier rides required (lifetime)", req.user.id));
        if (tier_gorilla_rides !== undefined) updates.push(configService.setConfig("tier_gorilla_rides", tier_gorilla_rides, "Gorilla tier rides required (lifetime)", req.user.id));

        if (updates.length === 0) {
            return res.status(400).json({ message: "No valid settings provided" });
        }

        await Promise.all(updates);
        res.status(200).json({ message: `${updates.length} financial settings updated successfully` });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updateGeneralSettings = async (req, res) => {
    try {
        const { app_name, support_phone, support_email, maintenance_mode } = req.body;
        const updates = [];

        if (app_name !== undefined) updates.push(configService.setConfig("app_name", app_name, "Platform name", req.user.id));
        if (support_phone !== undefined) updates.push(configService.setConfig("support_phone", support_phone, "Support telephone number", req.user.id));
        if (support_email !== undefined) updates.push(configService.setConfig("support_email", support_email, "Support email address", req.user.id));
        if (maintenance_mode !== undefined) updates.push(configService.setConfig("maintenance_mode", maintenance_mode, "System maintenance status", req.user.id));

        await Promise.all(updates);
        res.status(200).json({ message: "General settings updated successfully" });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getPendingRegistrations = async (req, res) => {
    try {
        const { page = 1, limit = 20, status = "pending" } = req.query;
        const skip = (parseInt(page) - 1) * parseInt(limit);

        const users = await User.find({ registrationStatus: status, role: { $in: ["driver", "agent"] } })
            .skip(skip)
            .limit(parseInt(limit))
            .sort({ createdAt: -1 });

        const total = await User.countDocuments({ registrationStatus: status, role: { $in: ["driver", "agent"] } });

        res.status(200).json({
            data: users,
            pagination: {
                total,
                page: parseInt(page),
                pages: Math.ceil(total / parseInt(limit))
            }
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getRegistrationDetails = async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ message: "User not found" });

        const DriverProfile = require("../models/DriverProfile");
        const profile = await DriverProfile.findOne({ driverId: user._id });

        res.status(200).json({
            user,
            profile: profile || null
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const reviewRegistration = async (req, res) => {
    try {
        const { status, remarks, rejectionReason } = req.body;
        const validStatuses = ["pending", "correction", "approved"];

        if (!validStatuses.includes(status)) {
            return res.status(400).json({ message: "Invalid status" });
        }

        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ message: "User not found" });
        try { await assertDriverVerified(user, status); }
        catch (error) { return res.status(error.status || 409).json({ message: error.message }); }

        user.registrationStatus = status;
        user.registrationRemarks = status === "approved" ? undefined : (remarks || rejectionReason);

        if (status === "approved") {
            user.isActive = true;
            user.activationBlocked = false;


        } else {
            user.isActive = false; // suspend/pending if not approved
            user.activationBlocked = true;
        }

        await user.save();
        if (status === "approved") await require("../services/referralService").trySettleReferral(user._id);

        // Optionally send sms to driver using notificationService
        const { sendSMS } = require("../services/smsService");
        if (status === "approved") {
            await sendSMS(user.phone, `MOTA: Your account has been approved! You can now start using the platform.`, "registration_review");
        } else if (status === "correction") {
            await sendSMS(user.phone, `MOTA: Your registration needs correction. Remarks: ${remarks || 'Please check your app.'}`, "registration_review");
        }

        res.status(200).json({ message: `Registration status updated to ${status}`, data: user });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getPaypackEvents = async (req, res) => {
    try {
        const paymentService = require("../services/paymentService");
        const result = await paymentService.getEvents(req.query);
        if (!result.success) {
            return res.status(500).json({ message: "Paypack API error", error: result.error });
        }
        res.status(200).json(result.data);
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getPaypackTransactions = async (req, res) => {
    try {
        const paymentService = require("../services/paymentService");
        const result = await paymentService.getTransactions(req.query);
        if (!result.success) {
            return res.status(500).json({ message: "Paypack API error", error: result.error });
        }
        res.status(200).json(result.data);
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const syncTransactionsWithPaypack = async (req, res) => {
    try {
        const { ref } = req.body;
        const Transaction = require("../models/Transaction");
        const User = require("../models/User");
        const paymentService = require("../services/paymentService");
        const paymentController = require("./paymentController");

        let pendingRefs = [];
        
        if (ref) {
            const tx = await Transaction.findOne({ paypackRef: ref });
            const user = await User.findOne({ registrationPaypackRef: ref });
            if (!tx && !user) return res.status(404).json({ message: "Transaction/Registration not found locally." });
            
            if (tx) pendingRefs.push({ ref: tx.paypackRef, status: tx.status });
            if (user && !user.registrationPaid) pendingRefs.push({ ref: user.registrationPaypackRef, status: "pending" });
        } else {
            // Find all pending wallet transactions
            const pendingTxs = await Transaction.find({ status: "pending", paypackRef: { $ne: null } });
            for (const t of pendingTxs) pendingRefs.push({ ref: t.paypackRef, status: t.status });

            // Find all pending registration payments
            const pendingUsers = await User.find({ registrationPaid: false, registrationPaypackRef: { $ne: null } });
            for (const u of pendingUsers) pendingRefs.push({ ref: u.registrationPaypackRef, status: "pending" });
        }

        let syncedCount = 0;
        const results = [];

        for (const item of pendingRefs) {
            const ppStatusResult = await paymentService.getTransactionStatus(item.ref);
            
            if (ppStatusResult.success && ppStatusResult.data) {
                const realStatus = ppStatusResult.data.status;
                
                // If Paypack status is terminal (successful or failed) and local is still pending
                if (item.status !== realStatus && (realStatus === "successful" || realStatus === "failed")) {
                    const fakeEvent = {
                        ref: ppStatusResult.data.ref,
                        status: realStatus,
                        amount: ppStatusResult.data.amount,
                        kind: ppStatusResult.data.kind
                    };
                    
                    const fakeReq = { body: fakeEvent };
                    const fakeRes = { status: () => ({ json: () => {} }) };
                    
                    // Route it through the official webhook handler so wallet/streak/registration updates run identically
                    await paymentController.handleWebhook(fakeReq, fakeRes);
                    syncedCount++;
                    results.push({ ref: item.ref, previous: item.status, new: realStatus });
                } else {
                    results.push({ ref: item.ref, status: "in_sync" });
                }
            } else {
                results.push({ ref: item.ref, status: "paypack_fetch_error" });
            }
        }

        res.status(200).json({ 
            message: `Synchronization complete. Updated ${syncedCount} out-of-sync transactions.`,
            syncedCount,
            results 
        });

    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

module.exports = {
    getUsersList,
    getUserDetails,
    getUserOverview,
    createUserAccount,
    updateUserAccount,
    assignUserRole,
    getRidesList,
    cancelRideAsAdmin,
    getSupportCases,
    getSupportCaseDetails,
    createSupportCase,
    updateSupportCase,
    deleteSupportCase,
    getSupportOperations,
    logSupportContact,
    notifySupportPassenger,
    smsDriver,
    assignRideBySupport,
    createRideBySupport,
    updateRideBySupport,
    getDriversList,
    getDriverDetails,
    updateDriverProfile,
    adjustDriverWallet,
    updateUserStatus,
    verifyUser,
    updateKYC,
    deleteUserAccount,
    getStats,
    getAgentsRegistrations,
    approveFine,
    banUserAccount,
    unbanUserAccount,
    updateSystemConfig,
    getSystemConfigs,
    updateFinancialSettings,
    updateGeneralSettings,
    getPendingFineRequests,
    getPendingRegistrations,
    getRegistrationDetails,
    reviewRegistration,
    getPaypackEvents,
    getPaypackTransactions,
    syncTransactionsWithPaypack,
};
