const userService = require("../services/userService");
const uploadService = require("../services/uploadService");
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const User = require("../models/User");
const Ride = require("../models/Ride");
const Transaction = require("../models/Transaction");
const Wallet = require("../models/Wallet");
const Loan = require("../models/Loan");
const { sendSMS } = require("../services/smsService");
const { sendEmail } = require("../services/notificationService");

const getUsers = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;

        const result = await userService.getUsers({}, page, limit);
        res.status(200).json(result);
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getUser = async (req, res) => {
    try {
        const user = await userService.getUserById(req.params.id);
        if (!user) return res.status(404).json({ message: "User not found" });

        res.status(200).json({ data: user });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getMe = async (req, res) => {
    try {
        const account = await User.findById(req.user.id).select("firstName lastName phone email nationalId avatarUrl avatarId role roleId tier isVerified isEmailVerified isActive activationBlocked kycLevel registrationPaid registrationStatus registrationRemarks registrationSubmittedAt emergencyContactName emergencyContactPhone preferredPayment passengerProfileCompleted isOnline availabilityManuallyOffline lastLocation lastLocationAt referralCode referredBy createdAt updatedAt twoFactorEnabled notificationPreferences").populate("avatarId", "url format").populate("roleId", "name permissions");
        if (!account) return res.status(404).json({message:"Account not found"});
        const driver = account.role === "driver";
        const [kyc, profile] = await Promise.all([
            (driver ? require('../models/DriverKyc') : require('../models/PassengerKyc')).findOne({userId:account._id}).select("status remarks submittedAt reviewedAt").lean(),
            driver ? require('../models/DriverProfile').findOne({driverId:account._id}).select("plateNumber cooperativeName permitId code").lean() : Promise.resolve(null)
        ]);
        res.json({data:{...account.toObject(),id:String(account._id),hasDriverProfile:!!profile,driverProfile:profile,onboarding:{phoneVerified:account.isVerified===true,emailVerified:account.isEmailVerified===true,emailOptional:true,kycStatus:kyc?.status || (account.kycLevel==='full'?'approved':'not_submitted'),kycRemarks:kyc?.remarks || '',registrationPaid:driver?account.registrationPaid===true:true,registrationFeeRequired:driver,isActive:account.isActive===true}}});
    } catch (error) {
        res.status(500).json({ message: "Could not refresh your account. Please retry." });
    }
};

const updateMe = async (req, res) => {
    try {
        const {
            firstName, lastName, emergencyContactName,
            emergencyContactPhone, preferredPayment, preferredLanguage, avatarUrl, nationalId,
        } = req.body;
        if (preferredLanguage !== undefined && !["en", "rw", "fr", "sw"].includes(preferredLanguage)) {
            return res.status(400).json({ message: "preferredLanguage must be en, rw, fr or sw" });
        }
        if (preferredPayment && !["CASH", "MOMO", "CARD"].includes(preferredPayment)) {
            return res.status(400).json({ message: "preferredPayment must be CASH, MOMO, or CARD" });
        }
        if (avatarUrl !== undefined) {
            const cloud = uploadService.cloudinary.config().cloud_name;
            let parsed;
            try { parsed = new URL(avatarUrl); } catch { /* invalid URL */ }
            if (!cloud || typeof avatarUrl !== "string" || !parsed || parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com" || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash || !parsed.pathname.startsWith(`/${cloud}/image/upload/`)) {
                return res.status(400).json({ message: "Use a confirmed Cloudinary profile image URL." });
            }
        }
        // Don't allow updating sensitive fields here directly
        const updates = {
            firstName, lastName, emergencyContactName,
            emergencyContactPhone, preferredPayment, preferredLanguage, avatarUrl,
        };
        if (emergencyContactName && emergencyContactPhone && preferredPayment) {
            updates.passengerProfileCompleted = true;
        }
        // A passenger adds their national ID number once (needed to book). Changing it afterwards
        // goes through support, so a lost phone can't be used to swap the identity on an account.
        if (nationalId !== undefined) {
            const { cleanNationalId, isValidNationalId, NATIONAL_ID_MESSAGE } = require("../utils/nationalId");
            const idNumber = cleanNationalId(nationalId);
            if (!["client", "passenger"].includes(req.user.role)) return res.status(400).json({ message: "Drivers change their ID through driver verification." });
            if (!isValidNationalId(idNumber)) return res.status(400).json({ message: NATIONAL_ID_MESSAGE, field: "nationalId" });
            const User = require("../models/User");
            const current = await User.findById(req.user.id).select("nationalId").lean();
            if (current?.nationalId && current.nationalId !== idNumber) return res.status(409).json({ message: "Your ID number is already saved. Call 0733 700 075 to change it.", field: "nationalId" });
            if (await User.exists({ nationalId: idNumber, _id: { $ne: req.user.id } })) return res.status(409).json({ message: "This ID number is used by another MOTA account. Call 0733 700 075 for help.", field: "nationalId" });
            updates.nationalId = idNumber;
        }
        Object.keys(updates).forEach((key) => updates[key] === undefined && delete updates[key]);
        const user = await userService.updateUser(req.user.id, updates);
        res.status(200).json({ message: "Profile updated", data: user });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const uploadAvatar = async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ message: "Avatar file required" });

        // Multer-storage-cloudinary directly processes and returns the URL in req.file.path
        const avatarUrl = req.file.path;

        // Update User profile with just the avatar link (pure URL)
        const user = await userService.updateUser(req.user.id, { avatarUrl });

        res.status(200).json({ message: "Avatar uploaded successfully", data: user });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const deleteAccount = async (req, res) => {
    try {
        const password = String(req.body.password || "");
        const user = await User.findById(req.user.id).select("+password +tokenVersion");
        if (!user?.password || !await bcrypt.compare(password, user.password)) return res.status(401).json({ message: "Password confirmation failed" });
        const [activeRide, activeLoan, wallet] = await Promise.all([
            Ride.exists({ $or: [{ passengerId: user._id }, { driverId: user._id }], rideStatus: { $nin: ["completed", "cancelled", "expired"] } }),
            Loan.exists({ driverId: user._id, loanStatus: { $in: ["pending", "active", "defaulted"] } }),
            Wallet.findOne({ driverId: user._id }).lean(),
        ]);
        if (activeRide) return res.status(409).json({ message: "Complete or cancel your active ride before deleting the account" });
        if (activeLoan) return res.status(409).json({ message: "Resolve active loans before deleting the account" });
        if ((wallet?.balance || 0) > 0 || (wallet?.heldBalance || 0) > 0) return res.status(409).json({ message: "Withdraw available funds and resolve held funds before deleting the account" });
        const suffix = `${user._id}.${Date.now()}`;
        user.firstName = "Deleted"; user.lastName = "User";
        user.phone = `deleted.${suffix}`; user.email = `deleted.${suffix}@invalid.local`;
        user.nationalId = undefined; user.avatarUrl = undefined; user.password = undefined;
        user.pushTokens = []; user.isActive = false; user.deletedAt = new Date();
        user.tokenVersion = (user.tokenVersion || 0) + 1;
        await user.save();
        res.status(200).json({ message: "Account deleted and personal profile anonymized" });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const changePassword = async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;
        if (typeof newPassword !== "string" || newPassword.length < 10) return res.status(400).json({ message: "New password must contain at least 10 characters" });
        const user = await User.findById(req.user.id).select("+password +tokenVersion");
        if (!user?.password || !await bcrypt.compare(String(currentPassword || ""), user.password)) return res.status(401).json({ message: "Current password is incorrect" });
        if (await bcrypt.compare(newPassword, user.password)) return res.status(400).json({ message: "New password must be different" });
        user.password = await bcrypt.hash(newPassword, 12); user.tokenVersion = (user.tokenVersion || 0) + 1; await user.save();
        res.json({ message: "Password changed. Please sign in again on all devices." });
    } catch (error) { res.status(500).json({ message: "Unable to change password" }); }
};

const exportMyData = async (req, res) => {
    try {
        const [user, rides, transactions] = await Promise.all([
            User.findById(req.user.id).select("-password -otpToken -emailOtpToken -twoFactorSecret -pushTokens").lean(),
            Ride.find({ $or: [{ passengerId: req.user.id }, { driverId: req.user.id }] }).sort({ createdAt: -1 }).lean(),
            Transaction.find({ $or: [{ userId: req.user.id }, { driverId: req.user.id }, { agentId: req.user.id }] }).sort({ createdAt: -1 }).lean(),
        ]);
        res.setHeader("Content-Disposition", `attachment; filename=mota-data-${req.user.id}.json`);
        res.json({ exportedAt: new Date().toISOString(), user, rides, transactions });
    } catch (error) { res.status(500).json({ message: "Unable to export account data" }); }
};

const requestContactChange = async (req, res) => {
    try {
        const type = req.body.type; const value = String(req.body.value || "").trim().toLowerCase();
        if (!['phone','email'].includes(type) || !value) return res.status(400).json({ message: "Valid type and value are required" });
        if (await User.exists(type === 'phone' ? { phone: value } : { email: value })) return res.status(409).json({ message: `That ${type} is already registered` });
        const otp = String(crypto.randomInt(100000, 1000000)); const user = await User.findById(req.user.id).select("+pendingPhone +pendingEmail +contactChangeOtpHash +contactChangeExpiresAt");
        user.pendingPhone = type === 'phone' ? value : undefined; user.pendingEmail = type === 'email' ? value : undefined;
        user.contactChangeOtpHash = crypto.createHash('sha256').update(otp).digest('hex'); user.contactChangeExpiresAt = new Date(Date.now() + 10 * 60 * 1000); await user.save();
        if (type === 'phone') await sendSMS(value, `MOTA contact change code: ${otp}`, 'contact_change'); else { const sent = await sendEmail(value, 'Confirm your MOTA email', `Your MOTA confirmation code is ${otp}`, `<p>Your MOTA confirmation code is <strong>${otp}</strong>. It expires in 10 minutes.</p>`);
            if (!sent) return res.status(503).json({ message: "We could not send the email right now. Please try again in a few minutes." });
        }
        res.json({ message: `Confirmation code sent to the new ${type}` });
    } catch (error) { res.status(500).json({ message: "Unable to request contact change" }); }
};

const verifyContactChange = async (req, res) => {
    try {
        const hash = crypto.createHash('sha256').update(String(req.body.otp || '')).digest('hex');
        const user = await User.findById(req.user.id).select("+pendingPhone +pendingEmail +contactChangeOtpHash +contactChangeExpiresAt");
        if (!user || user.contactChangeOtpHash !== hash || !user.contactChangeExpiresAt || user.contactChangeExpiresAt <= new Date()) return res.status(400).json({ message: "Invalid or expired confirmation code" });
        // The new number is proven by its first MoMo payment, like any other.
        if (user.pendingPhone) { user.phone = user.pendingPhone; user.isVerified = false; }
        if (user.pendingEmail) { user.email = user.pendingEmail; user.isEmailVerified = true; }
        user.pendingPhone = undefined; user.pendingEmail = undefined; user.contactChangeOtpHash = undefined; user.contactChangeExpiresAt = undefined; await user.save();
        res.json({ message: "Contact information updated", data: await userService.getUserById(user._id) });
    } catch (error) { res.status(error.code === 11000 ? 409 : 500).json({ message: error.code === 11000 ? "That contact is already registered" : "Unable to update contact information" }); }
};

const assignRole = async (req, res) => {
    // Preserve the legacy roleId-only API, but use the validated and audited admin path.
    if (!req.body.role && req.body.roleId) {
        try {
            const role = await require('../models/Role').findById(req.body.roleId);
            if (!role) return res.status(400).json({ message: 'Select an existing role.' });
            req.body.role = role.name;
        } catch { return res.status(400).json({ message: 'Invalid role ID.' }); }
    }
    return require('./adminController').assignUserRole(req, res);
};

module.exports = {
    getUsers,
    getUser,
    getMe,
    updateMe,
    uploadAvatar,
    deleteAccount,
    changePassword,
    exportMyData,
    requestContactChange,
    verifyContactChange,
    assignRole,
};
