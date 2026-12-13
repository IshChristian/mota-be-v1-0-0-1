const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const speakeasy = require("speakeasy");
const qrcode = require("qrcode");
const User = require("../models/User");
const { sendEmail } = require("../services/notificationService");
const { brandedEmail, paragraphs, button, codeBox } = require("./emailLayout");

const generateToken = (user, sessionId) => {
    return jwt.sign(
        { id: user._id, role: user.role, phone: user.phone, tokenVersion: user.tokenVersion || 0, ...(sessionId ? { sid: sessionId } : {}) },
        process.env.JWT_SECRET,
        { expiresIn: "7d" }
    );
};

const sendVerificationEmail = async (user, otp) => {
    if (!user.email) return false;

    const html = brandedEmail({
        eyebrow: "Verify your email",
        heading: `Welcome to MOTA, ${user.firstName || "there"}`,
        preheader: `Your MOTA code is ${otp}. It expires in 5 minutes.`,
        bodyHtml: paragraphs(`Thank you for joining MOTA. To finish setting up your account, enter this 6-digit code in the app:`)
            + codeBox(otp, "This code expires in 5 minutes and can be used once.")
            + paragraphs(`Once your email is verified you can book rides, pay with mobile money and get your receipts by email.\n\nDidn't create a MOTA account? You can ignore this email; nobody can use your address without this code.`),
    });
    return await sendEmail(user.email, "Your MOTA verification code", `Your MOTA verification code is ${otp}. It expires in 5 minutes.`, html);
};

const sendPasswordResetEmail = async (user) => {
    if (!user.email) return false;

    const token = crypto.randomBytes(32).toString("hex");
    user.passwordResetTokenHash = crypto.createHash("sha256").update(token).digest("hex");
    user.passwordResetExpiresAt = new Date(Date.now() + 30 * 60 * 1000);
    await user.save();
    const resetUrl = `${process.env.MOBILE_DEEP_LINK || "mota://reset-password"}?token=${token}`;

    const html = brandedEmail({
        eyebrow: "Account security",
        heading: "Reset your MOTA password",
        preheader: "Use this link within 30 minutes to choose a new password.",
        bodyHtml: paragraphs(`Hi ${user.firstName || "there"},\n\nWe received a request to reset the password of your MOTA account. Tap the button below on your phone to choose a new one.`)
            + button("Reset password", resetUrl)
            + paragraphs(`This link works once and expires in 30 minutes.\n\nDidn't ask for this? Ignore this email: your password stays the same. If you keep getting these emails, contact MOTA support.`),
    });
    return await sendEmail(user.email, "Reset your MOTA password", `Reset your MOTA password (valid 30 minutes): ${resetUrl}`, html);
};

const setup2FA = async (userId) => {
    const secret = speakeasy.generateSecret({ name: `MOTA (${userId})` });

    const user = await User.findById(userId);
    user.twoFactorSecret = secret.base32;
    await user.save();

    const qrCodeUrl = await qrcode.toDataURL(secret.otpauth_url);

    return {
        secret: secret.base32,
        qrCodeUrl,
    };
};

const verify2FA = (secret, token) => {
    return speakeasy.totp.verify({
        secret,
        encoding: "base32",
        token,
        window: 1 // allow 30 seconds drift
    });
};

module.exports = {
    generateToken,
    sendVerificationEmail,
    sendPasswordResetEmail,
    setup2FA,
    verify2FA,
};
