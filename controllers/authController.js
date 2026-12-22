const { notifyNewSignup } = require("../services/signupAlertService");
const { cleanNationalId: cleanNationalIdNumber, isValidNationalId, NATIONAL_ID_MESSAGE } = require("../utils/nationalId");
const referralService = require('../services/referralService');
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const User = require("../models/User");
const Referral = require("../models/Referral");
const { sendSMS } = require("../services/smsService");
const authService = require("../services/authService");
const Session = require("../models/Session");
const { generateOTPToken } = require("../utils/jwt");
const paymentService = require("../services/paymentService");
const Transaction = require("../models/Transaction");
const configService = require("../services/configService");

// ─── Registration & verification ──────────────────────────────────────────

const register = async (req, res) => {
    try {
        const { firstName, lastName, phone, nationalId, email, role, referralCode, password } = req.body;

        // Sanitize inputs — trim and convert empty strings to undefined
        // Self-registration is for passengers and drivers (and legacy agents). Staff accounts are created by admins.
        if (role && !["client", "driver", "agent"].includes(role)) {
            return res.status(400).json({ message: "Choose passenger or driver." });
        }
        const cleanPhone = phone?.trim() || null;
        const cleanNationalId = cleanNationalIdNumber(nationalId);
        const cleanEmail = email?.trim() || null;
        // Passengers sign up with name, phone and password (the app also asks email and ID number).
        // They must have a confirmed email and an ID number by their first booking (VERIFY_TO_RIDE).
        // Drivers still give their ID here.
        const isPassenger = (role || "client") === "client";
        if (isPassenger && cleanNationalId && !isValidNationalId(cleanNationalId)) {
            return res.status(400).json({ message: NATIONAL_ID_MESSAGE, field: "nationalId" });
        }

        if (!firstName || !lastName || !cleanPhone || (!isPassenger && !cleanNationalId)) {
            return res.status(400).json({ message: isPassenger ? "firstName, lastName and phone are required" : "firstName, lastName, phone, and nationalId are required" });
        }

        // Only include fields in the $or query when they actually have a value
        // This prevents empty-string from causing false-positive unique index matches
        const orQuery = [{ phone: cleanPhone }];
        if (cleanNationalId) orQuery.push({ nationalId: cleanNationalId });
        if (cleanEmail) orQuery.push({ email: cleanEmail });

        const existingUser = await User.findOne({ $or: orQuery });
        if (existingUser) {
            let conflict = "phone or national ID";
            let conflictValue = "";
            if (cleanEmail && existingUser.email === cleanEmail) { conflict = "email"; conflictValue = cleanEmail; }
            else if (existingUser.phone === cleanPhone) { conflict = "phone"; conflictValue = cleanPhone; }
            else if (cleanNationalId && existingUser.nationalId === cleanNationalId) { conflict = "national ID"; conflictValue = cleanNationalId; }
            console.warn(`[register] Duplicate conflict on '${conflict}': ${conflictValue}`);
            return res.status(400).json({ message: `User with this ${conflict} already exists`, conflict, value: conflictValue });
        }

        const referral = await referralService.resolveReferral(referralCode, role || "client");
        const userReferralCode = `MOTA-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

        let hashedPassword = null;
        if (password) {
            hashedPassword = await bcrypt.hash(password, 10);
        }

        const newUser = await User.create({
            firstName: firstName.trim(),
            lastName: lastName.trim(),
            phone: cleanPhone,
            email: cleanEmail || undefined,   // store undefined so sparse index skips it
            nationalId: cleanNationalId || undefined,
            role: role || "client",
            referralCode: userReferralCode,
            referredBy: referral?.referrer._id,
            referralReward: referral?.reward,
            password: hashedPassword,
            // Passengers can ride straight away; their phone is proven by their first MoMo payment.
            // Drivers stay inactive until KYC, the registration fee and admin approval.
            isActive: ["client", "passenger"].includes(role || "client"),
        });

        // Registration first: drivers start payment only after phone verification and KYC.
        let paymentInfo = null;
        if (newUser.role === "agent") {
            const isAgent = newUser.role === "agent";
            const configKey = isAgent ? "agent_registration_fee" : "registration_fee";
            const defaultFee = isAgent ? 10000 : 5000;
            const regFee = await configService.getConfig(configKey, defaultFee);

            // Format phone for Paypack (e.g., convert +250 or 250 to 07...)
            const paypackPhone = cleanPhone.replace(/^\+?250/, '0');

            if (regFee > 0 && regFee < 100) {
                paymentInfo = { message: "Payment setup error: Fee configured below Paypack minimum (100 RWF)." };
            } else if (regFee >= 100) {
                const result = await paymentService.requestCashIn(paypackPhone, regFee, process.env.PAYPACK_ENV || "development");
                if (result.success) {
                    newUser.registrationPaypackRef = result.data?.ref;
                    await newUser.save();
                    paymentInfo = {
                        message: `Registration fee of ${regFee} RWF initiated. Please approve MoMo prompt to activate account.`,
                        ref: result.data?.ref
                    };
                } else {
                    console.error("Paypack gateway error during registration:", result.error);
                    paymentInfo = {
                        message: "Registration successful but payment gateway failed. Please retry payment later.",
                        error: result.error
                    };
                }
            } else {
                // If regFee is 0, registration is free.
                newUser.registrationPaid = true;
                newUser.registrationStatus = "pending";
                await newUser.save();
                paymentInfo = { message: "Registration is free. MOTA support will review your account." };
            }
        }

        if (referral) {
            try { await referralService.recordReferral(newUser); }
            catch { console.error("Referral record deferred; attribution is saved on the user."); }
            // Delivery failures must not report a successful registration as failed.
            try { await sendSMS(referral.referrer.phone, "Someone joined MOTA using your code. View referral status in the app.", "referral_reward"); }
            catch (error) { console.error("Referral notification delivery failed"); }
        }

        // Tell the MOTA team someone joined (not awaited; never fails the registration).
        void notifyNewSignup(newUser);

        // No phone code at sign-up: a successful MoMo payment from this number proves it
        // (services/phoneProofService.js). verify-otp/resend-otp stay for older app versions.

        // Email Verification trigger if email exists
        if (cleanEmail) {
            const emailOtp = Math.floor(100000 + Math.random() * 900000).toString();
            newUser.emailOtpToken = generateOTPToken(newUser._id, emailOtp);
            newUser.emailOtpExpiry = new Date(Date.now() + 5 * 60 * 1000); // 5 min
            await newUser.save();
            // Not awaited: a slow mail server must not hold up (or time out) the registration.
            void authService.sendVerificationEmail(newUser, emailOtp);
        }

        // Signed in straight away (no phone code). Agents still wait for review, as before.
        const session = ["client", "driver"].includes(newUser.role) ? await createLoginSession(newUser, req) : {};
        res.status(201).json({
            message: "Registered successfully.",
            userId: newUser._id,
            ...session,
            payment: paymentInfo
        });
    } catch (error) {
        res.status(error.status || 500).json({ message: error.status === 400 ? error.message : "Server error", error: error.message });
    }
};

/** Start a signed-in session (login, and registration now that sign-up needs no phone code). */
const createLoginSession = async (user, req, method = "password") => {
    await require("../services/driverSessionAvailability").beginDriverSession(user);
    const sessionId = crypto.randomUUID();
    await Session.create({ userId: user._id, sessionId, userAgent: req.get('user-agent'), ipAddress: req.ip, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) });
    const token = authService.generateToken(user, sessionId);
    await require("../services/auditService").log({actorId:user._id,actorRole:user.role,action:"authentication_succeeded",targetType:"Session",metadata:{method},ipAddress:req.ip});
    return { token, user: { id: user._id, firstName: user.firstName, lastName: user.lastName, phone: user.phone, email: user.email, role: user.role, isVerified: user.isVerified, isEmailVerified: user.isEmailVerified, isActive: user.isActive, registrationPaid: user.registrationPaid, registrationStatus: user.registrationStatus, kycLevel: user.kycLevel, permissions: user.roleId?.permissions || [] } };
};

const login = async (req, res) => {
    try {
        const { identifier, password } = req.body;

        if (!identifier || !password) {
            return res.status(400).json({ message: "identifier (phone or email) and password are required." });
        }

        // Auto-detect: if identifier contains '@' treat as email, otherwise as phone
        const isEmail = identifier.includes("@");
        const query = isEmail
            ? { email: identifier }
            : { phone: identifier };

        const user = await User.findOne(query)
            .select("+tokenVersion")
            .populate("roleId", "name permissions");

        if (!user) return res.status(401).json({ message: "Invalid credentials" });
        // An account made with Google has no password: any password used to be accepted here.
        if (!user.password) {
            return res.status(401).json({ message: user.googleId ? "This account uses Google. Tap \"Continue with Google\" to sign in." : "Invalid credentials", code: user.googleId ? "USE_GOOGLE" : undefined });
        }
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(401).json({ message: "Invalid credentials" });

        return finishSignIn(user, req, res, "password");
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/** After the password or Google check: activation rules, 2FA, then the session. */
const finishSignIn = async (user, req, res, method, status = 200) => {
        await require('../services/driverActivation').activateFullKycDriver(user);
        const onboardingDriver = user.role === "driver" && user.registrationStatus !== "approved" && !user.deletedAt;
        // Passengers left inactive only because they never got an SMS code (SMS has been down since
        // 2026-03-18) are let in: their phone is proven later by a MoMo payment. Staff deactivation
        // always sets activationBlocked (userService.updateUser), so those stay out.
        if (["client", "passenger"].includes(user.role) && !user.isActive && !user.isVerified && !user.activationBlocked && !user.deletedAt) {
            user.isActive = true;
            await user.save();
        }
        if (!user.isActive && !onboardingDriver) return res.status(403).json({ message: "Account disabled", userId: user._id });

        // Check if 2FA is active
        if (user.twoFactorEnabled) {
            return res.status(200).json({
                message: "2FA required",
                require2FA: true,
                userId: user._id
            });
        }

        const session = await createLoginSession(user, req, method);
        return res.status(status).json({ message: "Login success", ...session });
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Sign in or sign up with Google. The app sends Google's ID token. A known account (by Google ID,
 * or by the same confirmed email) signs in. A new person first gets { needsProfile } with what
 * Google told us, then sends the token again with a phone number (and role) to create the account.
 * Google already confirmed the email, so isEmailVerified is set.
 */
const googleSignIn = async (req, res) => {
    try {
        const { idToken, role, phone, firstName, lastName, referralCode, nationalId } = req.body || {};
        const google = await require("../services/googleIdToken").verifyGoogleIdToken(idToken);
        if (!google.email || !google.emailVerified) return res.status(400).json({ message: "Your Google account has no confirmed email." });

        let user = await User.findOne({ googleId: google.sub }).select("+tokenVersion").populate("roleId", "name permissions");
        if (!user) {
            user = await User.findOne({ email: { $regex: `^${escapeRegex(google.email)}$`, $options: "i" } }).select("+tokenVersion").populate("roleId", "name permissions");
            if (user) {
                if (user.googleId && user.googleId !== google.sub) return res.status(409).json({ message: "This email is linked to another Google account." });
                user.googleId = google.sub;
                user.isEmailVerified = true;
                if (!user.avatarUrl && google.picture) user.avatarUrl = google.picture;
                await user.save();
            }
        }
        if (user) return finishSignIn(user, req, res, "google");

        const cleanPhone = typeof phone === "string" ? phone.trim() : "";
        if (!cleanPhone) {
            return res.status(200).json({ needsProfile: true, profile: { email: google.email, firstName: google.firstName, lastName: google.lastName } });
        }
        const newRole = role === "driver" ? "driver" : "client";
        const first = String(firstName || google.firstName || "").trim();
        const last = String(lastName || google.lastName || "").trim();
        if (!first || !last) return res.status(400).json({ message: "Add your first and last name." });
        if (await User.exists({ phone: cleanPhone })) {
            return res.status(400).json({ message: "This phone number already has a MOTA account. Sign in with your phone and password.", conflict: "phone", value: cleanPhone });
        }
        // Passengers give their ID number on the same screen as the phone (no ID photos).
        const idNumber = cleanNationalIdNumber(nationalId);
        if (idNumber) {
            if (!isValidNationalId(idNumber)) return res.status(400).json({ message: NATIONAL_ID_MESSAGE, field: "nationalId" });
            if (await User.exists({ nationalId: idNumber })) return res.status(400).json({ message: "This ID number already has a MOTA account. Sign in, or call 0733 700 075 for help.", conflict: "national ID", field: "nationalId" });
        }

        const referral = await referralService.resolveReferral(referralCode, newRole);
        const created = await User.create({
            firstName: first,
            lastName: last,
            phone: cleanPhone,
            email: google.email,
            isEmailVerified: true,
            googleId: google.sub,
            nationalId: idNumber || undefined,
            avatarUrl: google.picture || undefined,
            role: newRole,
            referralCode: `MOTA-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
            referredBy: referral?.referrer._id,
            referralReward: referral?.reward,
            isActive: newRole === "client",
        });
        if (referral) {
            try { await referralService.recordReferral(created); } catch { console.error("Referral record deferred; attribution is saved on the user."); }
        }
        void notifyNewSignup(created);
        const fresh = await User.findById(created._id).select("+tokenVersion").populate("roleId", "name permissions");
        return finishSignIn(fresh, req, res, "google", 201);
    } catch (error) {
        if (error.status) return res.status(error.status).json({ message: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const logout = async (req, res) => {
    await require("../services/driverSessionAvailability").revokeSessionAndAvailability(req.user);
    await Session.updateMany({ userId: req.user.id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    res.status(200).json({ message: "Logged out successfully from all devices." });
};

const refreshToken = async (req, res) => {
    // Basic rotation assuming valid current token
    const token = authService.generateToken(req.user, req.sessionId);
    res.status(200).json({ token });
};

// ─── Email flows ──────────────────────────────────────────────────────────

const verifyEmail = async (req, res) => {
    try {
        const { userId, email, otp } = req.body;
        if (!otp || (!userId && !email)) {
            return res.status(400).json({ message: "userId (or email) and otp are required" });
        }

        const typed = String(email || "").trim();
        const query = userId ? { _id: userId } : { email: { $in: [typed, typed.toLowerCase()] } };
        const user = await User.findOne(query);

        if (!user || !user.emailOtpToken) {
            return res.status(400).json({ message: "Invalid state or OTP previously verified" });
        }

        const decoded = jwt.verify(user.emailOtpToken, process.env.JWT_SECRET);
        if (decoded.otp !== otp) {
            return res.status(400).json({ message: "Invalid OTP" });
        }

        user.isEmailVerified = true;
        user.emailOtpToken = undefined;
        user.emailOtpExpiry = undefined;
        await user.save();

        res.status(200).json({ message: "Email verified successfully" });
    } catch (error) {
        res.status(400).json({ message: "Invalid or expired code", error: error.message });
    }
};

const resendEmailOTP = async (req, res) => {
    try {
        const email = String(req.body.email || "").trim();
        if (!email) return res.status(400).json({ message: "Email is required." });

        const user = await User.findOne({ email: { $in: [email, email.toLowerCase()] } });
        if (!user) return res.status(404).json({ message: "User not found." });
        if (user.isEmailVerified) return res.status(400).json({ message: "Email is already verified." });

        const emailOtp = Math.floor(100000 + Math.random() * 900000).toString();
        user.emailOtpToken = generateOTPToken(user._id, emailOtp);
        user.emailOtpExpiry = new Date(Date.now() + 5 * 60 * 1000);
        await user.save();

        const sent = await authService.sendVerificationEmail(user, emailOtp);
        if (!sent) return res.status(503).json({ message: "We could not send the email right now. Please try again in a few minutes." });

        res.status(200).json({ message: "New email OTP sent successfully." });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const forgotPassword = async (req, res) => {
    try {
        const email = String(req.body.email || "").trim();
        if (!email) return res.status(400).json({ message: "Email is required" });
        // Emails are stored as typed at sign-up, so try that spelling as well as lowercase.
        const user = await User.findOne({ email: { $in: [email, email.toLowerCase()] } }).select("+passwordResetTokenHash +passwordResetExpiresAt");
        if (user) await authService.sendPasswordResetEmail(user);
        res.status(200).json({ message: "If an account exists for that email, a password reset link has been sent." });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const resetPassword = async (req, res) => {
    try {
        const { token, newPassword } = req.body;
        if (!token || typeof newPassword !== "string" || newPassword.length < 10) {
            return res.status(400).json({ message: "A valid token and password of at least 10 characters are required" });
        }
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const user = await User.findOne({ passwordResetTokenHash: tokenHash, passwordResetExpiresAt: { $gt: new Date() } })
            .select("+passwordResetTokenHash +passwordResetExpiresAt +tokenVersion");
        if (!user) return res.status(400).json({ message: "Invalid or expired reset request" });
        user.password = await bcrypt.hash(newPassword, 12);
        user.passwordResetTokenHash = undefined;
        user.passwordResetExpiresAt = undefined;
        user.tokenVersion = (user.tokenVersion || 0) + 1;
        await user.save();

        res.status(200).json({ message: "Password successfully reset" });
    } catch (error) {
        res.status(400).json({ message: "Invalid or expired request" });
    }
};

// ─── 2FA flows ────────────────────────────────────────────────────────────

const setup2FA = async (req, res) => {
    try {
        const data = await authService.setup2FA(req.user.id);
        res.status(200).json({ message: "2FA setup initiated", data });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const verify2FA = async (req, res) => {
    try {
        const { token, userId } = req.body;

        // If coming from login, we might not have req.user yet, so we pass userId
        const targetUserId = req.user ? req.user.id : userId;
        const user = await User.findById(targetUserId).select("+tokenVersion");

        const isValid = authService.verify2FA(user.twoFactorSecret, token);
        if (!isValid) return res.status(401).json({ message: "Invalid 2FA code" });

        if (!user.twoFactorEnabled) {
            user.twoFactorEnabled = true;
            await user.save();
        }

        if (!req.user) await require("../services/driverSessionAvailability").beginDriverSession(user);
        const jwtToken = authService.generateToken(user);
        res.status(200).json({ message: "2FA verified", token: jwtToken });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// Expose legacy OTP
/** The phone is proven (SMS code or WhatsApp): activate passengers and settle referrals. */
const markPhoneVerified = async (user) => {
    user.isVerified = true;
    if (["client", "passenger"].includes(user.role) && !user.deletedAt) user.isActive = true;
    user.otpToken = null;
    user.otpExpiry = null;
    await user.save();
    await referralService.trySettleReferral(user._id);
};

const verifyOTP = async (req, res) => {
    // ... Copy legacy logic easily or import existing 
    const { userId, otp } = req.body;
    const user = await User.findById(userId);
    if (!user || !user.otpToken) return res.status(400).json({ message: "Invalid state" });

    try {
        const decoded = jwt.verify(user.otpToken, process.env.JWT_SECRET);
        if (decoded.otp !== otp) return res.status(400).json({ message: "Invalid OTP" });

        user.isVerified = true;
        if (["client", "passenger"].includes(user.role) && !user.deletedAt && !user.activationBlocked) user.isActive = true;
        user.otpToken = null;
        user.otpExpiry = null;
        await user.save();
        await referralService.trySettleReferral(user._id);
        res.status(200).json({ message: "Phone verified" });
    } catch (err) {
        res.status(400).json({ message: "Code expired" });
    }
};

/**
 * Check if registration fee was paid and activate account
 */
const checkRegistrationPayment = async (req, res) => {
    try {
        const userId = req.user.id; // the signed-in driver (body userId is ignored)
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ message: "User not found" });
        await require("../services/driverActivation").activateFullKycDriver(user);
        if (user.registrationPaid) return res.status(200).json({ message: "Registration fee paid", paid: true, active: user.isActive });

        if (!user.registrationPaypackRef) {
            return res.status(400).json({ message: "No registration payment found for this user." });
        }

        // Check Paypack status
        // (paymentService has no checkTransaction; this used to throw and never confirm the fee.)
        const result = await paymentService.getTransactionStatus(user.registrationPaypackRef);
        if (result.success && result.data.status === "successful") {
            user.registrationPaid = true;
            // Removed: user.isActive = true;
            // Now we mark it as pending for admin approval
            if (user.registrationStatus !== "approved") user.registrationStatus = "pending";
            if (user.role === "agent") {
                user.kycLevel = "full";
            }
            await user.save();
            // Same as the webhook: paid from the registered number → the phone is proven.
            await require("../services/phoneProofService").markPhoneProvenByPayment(user._id, user.registrationPayerPhone || user.phone);
            if (user.registrationPromoRedemptionId) await require("../services/promoService").redeem(user.registrationPromoRedemptionId, { subsidy: 0 });

            await require("../services/driverActivation").activateFullKycDriver(user);
            return res.status(200).json({ message: user.isActive ? "Payment confirmed. Account active." : "Payment confirmed. Complete verification to continue.", paid: true, active: user.isActive, status: user.registrationStatus });
        } else {
            return res.status(200).json({ message: "Payment pending or failed.", paid: false, active: false, status: result.data?.status });
        }
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * Resend OTP for phone verification
 */
const resendOTP = async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) return res.status(400).json({ message: "Phone number is required." });

        const user = await User.findOne({ phone });
        if (!user) return res.status(404).json({ message: "User not found." });
        if (user.isVerified) return res.status(400).json({ message: "User is already verified." });

        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        user.otpToken = generateOTPToken(user._id, otp);
        user.otpExpiry = new Date(Date.now() + 5 * 60 * 1000);
        await user.save();

        await sendSMS(phone, `MOTA: Your new verification code is ${otp}.`, "registration");

        res.status(200).json({ message: "New OTP sent successfully." });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * Initiate registration fee payment manually
 */
const payRegistration = async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) return res.status(400).json({ message: "Phone number is required." });

        const user = await User.findOne({ phone });
        if (!user) return res.status(404).json({ message: "User not found." });
        if (user.registrationPaid) return res.status(400).json({ message: "Account is already active." });

        if (user.role !== "driver" && user.role !== "agent") {
            return res.status(400).json({ message: "Payment only applies to driver or agent roles." });
        }
        if (user.role === "driver") {
            const DriverKyc = require("../models/DriverKyc");
            const kyc = await DriverKyc.findOne({ userId: user._id });
            if (!kyc || !["submitted", "approved"].includes(kyc.status)) return res.status(409).json({ message: "Submit driver KYC before payment." });
        }

        const isAgent = user.role === "agent";
        const configKey = isAgent ? "agent_registration_fee" : "registration_fee";
        const defaultFee = isAgent ? 10000 : 5000;
        const regFee = await configService.getConfig(configKey, defaultFee);

        // `phone` identifies the account; `payerPhone` is the MoMo number to charge (defaults to the account's).
        // Prompting another number needs the driver's own session (the route requires sign-in when payerPhone is sent).
        if ((req.body.payerPhone || req.body.promoCode) && String(req.user?.id) !== String(user._id)) {
            return res.status(403).json({ message: "You can only pay your own registration fee." });
        }
        const { toRwandaPhone } = require("../services/phoneProofService");
        const payerPhone = req.body.payerPhone ? toRwandaPhone(req.body.payerPhone) : user.phone;
        if (!payerPhone) return res.status(400).json({ message: "Enter a valid Rwanda phone number." });
        // Format phone for Paypack (e.g., convert +250 or 250 to 07...)
        const paypackPhone = payerPhone.replace(/^\+?250/, '0');

        if (regFee > 0 && regFee < 100) {
            return res.status(400).json({ message: "System configuration error: Registration fee is below the minimum allowed by the gateway (100 RWF)." });
        } else if (regFee === 0) {
            user.registrationPaid = true;
            user.registrationStatus = "pending";
            await user.save();
            return res.status(200).json({ message: "Registration is currently free. MOTA support will now review your account." });
        }

        // Promo code (drivers only): held now, used when the fee is paid. Paying again gives back
        // the use held for the previous attempt first.
        const promoService = require("../services/promoService");
        if (user.registrationPromoRedemptionId) {
            // A promo use is held for an earlier attempt. Only the driver themself can replace it,
            // and only once that earlier MoMo prompt is no longer waiting for approval.
            if (String(req.user?.id) !== String(user._id)) {
                return res.status(409).json({ message: "Sign in to the MOTA app to pay your registration fee." });
            }
            const previous = user.registrationPaypackRef ? await paymentService.getTransactionStatus(user.registrationPaypackRef) : null;
            if (previous?.success && String(previous.data?.status || "").toLowerCase() === "pending") {
                return res.status(409).json({ message: "Your previous fee payment is still waiting for approval on your phone. Approve it, or try again in a few minutes." });
            }
            await promoService.release(user.registrationPromoRedemptionId);
            user.registrationPromoRedemptionId = undefined;
        }
        let redemption = null;
        if (req.body.promoCode) {
            if (user.role !== "driver") throw new promoService.PromoError("drivers_only");
            // A free code must not settle the fee while an earlier MoMo prompt could still charge the driver.
            const isFree = (await promoService.quote({ code: req.body.promoCode, appliesTo: "registration_fee", userId: user._id, amount: Number(regFee) })).payAmount === 0;
            if (isFree && user.registrationPaypackRef) {
                const earlier = await paymentService.getTransactionStatus(user.registrationPaypackRef);
                if (earlier?.success && String(earlier.data?.status || "").toLowerCase() === "pending") {
                    return res.status(409).json({ message: "Your previous fee payment is still waiting for approval on your phone. Approve it, or try again in a few minutes." });
                }
            }
            redemption = await promoService.reserve({ code: req.body.promoCode, appliesTo: "registration_fee", userId: user._id, amount: Number(regFee), method: isFree ? "none" : "momo" });
            if (redemption.paidAmount === 0) {
                // Nothing to charge: the fee is settled now. KYC approval is still required, and no payment means the phone isn't proven.
                const paid = await User.findOneAndUpdate(
                    { _id: user._id, registrationPaid: { $ne: true } },
                    { $set: { registrationPaid: true, registrationPromoRedemptionId: redemption._id } },
                    { returnDocument: "after" },
                );
                if (!paid) {
                    await promoService.release(redemption._id);
                    return res.status(400).json({ message: "Account is already active." });
                }
                await promoService.redeem(redemption._id, { subsidy: 0 });
                return res.status(200).json({ message: "Registration fee covered by your promo code.", paid: true, ref: null, amount: 0 });
            }
            user.registrationPromoRedemptionId = redemption._id;
        }
        const amountDue = redemption ? redemption.paidAmount : regFee;

        const result = await paymentService.requestCashIn(paypackPhone, amountDue, process.env.PAYPACK_ENV || "development");

        if (result.success) {
            user.registrationPaypackRef = result.data?.ref;
            user.registrationPayerPhone = payerPhone;
            await user.save();
            if (redemption) await promoService.attachPaymentRef(redemption._id, result.data?.ref);
            return res.status(200).json({
                message: `Payment request of ${amountDue} RWF initiated. Please approve MoMo prompt to activate account.`,
                ref: result.data?.ref,
                amount: amountDue,
            });
        } else {
            if (redemption) {
                await promoService.release(redemption._id);
                user.registrationPromoRedemptionId = undefined;
                await user.save();
            }
            return res.status(500).json({ message: "Payment gateway error. Could not initiate payment.", error: result.error });
        }
    } catch (error) {
        if (error.reason) return res.status(400).json({ reason: error.reason, message: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const submitRegistration = async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ message: "User not found" });
        if (!["driver", "agent"].includes(user.role)) {
            return res.status(400).json({ message: "Registration review is only required for drivers and agents." });
        }
        if (!user.registrationPaid) {
            return res.status(409).json({ message: "Complete the registration payment before submitting." });
        }
        user.registrationStatus = "pending";
        user.registrationSubmittedAt = user.registrationSubmittedAt || new Date();
        user.registrationRemarks = undefined;
        await user.save();
        res.status(200).json({ message: "Registration submitted for review.", data: { registrationStatus: user.registrationStatus, submittedAt: user.registrationSubmittedAt } });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getRegistrationApproval = async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select("registrationStatus registrationRemarks registrationSubmittedAt isActive registrationPaid");
        if (!user) return res.status(404).json({ message: "User not found" });
        res.status(200).json({ data: {
            status: user.registrationStatus,
            registrationStatus: user.registrationStatus,
            message: user.registrationRemarks,
            submittedAt: user.registrationSubmittedAt,
            isActive: user.isActive,
            registrationPaid: user.registrationPaid,
        } });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

module.exports = {
    register,
    login,
    googleSignIn,
    logout,
    refreshToken,
    verifyEmail,
    forgotPassword,
    resetPassword,
    setup2FA,
    verify2FA,
    verifyOTP,
    markPhoneVerified,
    checkRegistrationPayment,
    resendOTP,
    payRegistration,
    resendEmailOTP,
    submitRegistration,
    getRegistrationApproval,
};
