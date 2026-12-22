const express = require("express");
const router = express.Router();
const authController = require("../controllers/authController");
const { recoverRegistration } = require("../controllers/registrationRecoveryController");
const { rateLimit } = require("express-rate-limit");
const { protect, protectOnboarding } = require("../middleware/authMiddleware");

// Public routes
/**
 * @swagger
 * tags:
 *   name: Auth
 *   description: User authentication and account management
 */

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     summary: Register a new user (Driver, Agent, or Client)
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [firstName, lastName, phone, nationalId]
 *             properties:
 *               firstName: { type: string }
 *               lastName: { type: string }
 *               phone: { type: string, example: "+250700000000" }
 *               email: { type: string }
 *               nationalId: { type: string }
 *               role: { type: string, enum: [driver, agent, user], default: user }
 *               password: { type: string }
 *               referralCode: { type: string }
 *     responses:
 *       201:
 *         description: User registered. MoMo payment initiated if driver or agent.
 */
router.post("/register", authController.register);
router.post("/recover-registration", rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false }), recoverRegistration);

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: Login with phone number or email
 *     description: Use a single identifier field that accepts either a phone number or email address
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [identifier, password]
 *             properties:
 *               identifier:
 *                 type: string
 *                 description: "Phone number or email address"
 *                 example: "+250788123456"
 *               password:
 *                 type: string
 *                 example: "mypassword123"
 *     responses:
 *       200:
 *         description: Login successful, returns JWT
 *       401:
 *         description: Invalid credentials
 *       403:
 *         description: Account disabled
 */
router.post("/login", authController.login);

/**
 * @swagger
 * /api/auth/google:
 *   post:
 *     summary: Sign in or sign up with a Google ID token
 *     tags: [Auth]
 *     description: Known account → session. New person → { needsProfile, profile }; send again with phone (and role) to create the account.
 */
router.post("/google", authController.googleSignIn); // /api/auth rate limits in app.js apply

/**
 * @swagger
 * /api/auth/verify-otp:
 *   post:
 *     summary: Verify phone via OTP
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               userId: { type: string }
 *               otp: { type: string }
 *     responses:
 *       200:
 *         description: Phone verified
 */
router.post("/verify-otp", authController.verifyOTP);

/**
 * @swagger
 * /api/auth/resend-otp:
 *   post:
 *     summary: Resend OTP for phone verification
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               phone: { type: string }
 *     responses:
 *       200:
 *         description: New OTP sent successfully
 *       400:
 *         description: User already verified or missing phone
 *       404:
 *         description: User not found
 */
router.post("/resend-otp", authController.resendOTP);

// Free fallback while SMS is down: the user sends "MOTA verify <code>" to MOTA's WhatsApp number.
const whatsappVerify = require("../controllers/whatsappVerifyController");
router.post("/whatsapp/start", whatsappVerify.start);
// Polled every few seconds while the user is in WhatsApp (15 min code life ≈ 180–300 polls).
router.get("/whatsapp/status", rateLimit({ windowMs: 15 * 60 * 1000, limit: 600, standardHeaders: "draft-8", legacyHeaders: false }), whatsappVerify.status);

/**
 * @swagger
 * /api/auth/pay-registration:
 *   post:
 *     summary: Initiate registration fee payment manually via MoMo
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               phone: { type: string }
 *     responses:
 *       200:
 *         description: Payment successfully initiated
 *       400:
 *         description: Already active or role does not require payment
 *       404:
 *         description: User not found
 */
// Paying from another MoMo number needs the driver's own session; the plain form stays open for older apps.
// The app always sends its session, so check it whenever one is present (it tells us who is asking).
const signedInForOtherPayer = (req, res, next) => (req.body?.payerPhone || req.body?.promoCode || req.headers.authorization ? protectOnboarding(req, res, next) : next());
router.post("/pay-registration", signedInForOtherPayer, authController.payRegistration);

router.post("/forgot-password", authController.forgotPassword);
router.post("/reset-password", authController.resetPassword);

/**
 * @swagger
 * /api/auth/verify-email:
 *   post:
 *     summary: Verify email address via OTP
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               userId: { type: string }
 *               email: { type: string }
 *               otp: { type: string }
 *     responses:
 *       200:
 *         description: Email verified
 */
router.post("/verify-email", authController.verifyEmail);
router.post("/verify-email-otp", authController.verifyEmail);

/**
 * @swagger
 * /api/auth/resend-email-otp:
 *   post:
 *     summary: Resend OTP for email verification
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               email: { type: string }
 *     responses:
 *       200:
 *         description: New OTP sent successfully
 */
router.post("/resend-email-otp", authController.resendEmailOTP);

/**
 * @swagger
 * /api/auth/2fa/verify:
 *   post:
 *     summary: Verify 2FA code during login
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               userId: { type: string }
 *               token: { type: string }
 *     responses:
 *       200:
 *         description: 2FA verified, returns JWT
 */
router.post("/2fa/verify", authController.verify2FA);

// Protected routes
router.post("/submit-registration", protectOnboarding, authController.submitRegistration);
router.get("/registration-approval", protectOnboarding, authController.getRegistrationApproval);
// Drivers check their fee *before* it is paid, so this needs the onboarding session, not the full one
// (under `protect` it answered every unpaid driver "Complete your registration fee to continue").
router.post("/registration-status", protectOnboarding, authController.checkRegistrationPayment);
router.use(protect);

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     summary: Logout (invalidate session)
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Logged out
 */
router.post("/logout", authController.logout);

router.post("/refresh-token", authController.refreshToken);

/**
 * @swagger
 * /api/auth/2fa/setup:
 *   post:
 *     summary: Initiate 2FA setup (returns QR code)
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: 2FA secret and QR code generated
 */
router.post("/2fa/setup", protect, authController.setup2FA);

/**
 * @swagger
 * /api/auth/registration-status:
 *   post:
 *     summary: Check activation status after paying registration fee
 *     tags: [Auth]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               userId: { type: string }
 *     responses:
 *       200:
 *         description: Returns account status (active/inactive)
 */


module.exports = router;
