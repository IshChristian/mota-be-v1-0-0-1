const express = require("express");
const router = express.Router();
const adminController = require("../controllers/adminController");
const { protect, authorize } = require("../middleware/authMiddleware");
const financialWriteGuard = require("../middleware/financialWriteGuard");
const kycController = require("../controllers/kycController");
const operationsInsightsController = require("../controllers/operationsInsightsController");

// Require authentication and RBAC for all admin routes, forcing them to have "admin:access"
router.use(protect);
router.use(authorize("admin:access"));

router.get("/kyc", authorize("kyc:view"), kycController.adminList);

// ── Fuel vouchers ───────────────────────────────────────────────────────────
// ── Payment status corrections (status only; no money moves) ────────────────
router.patch("/users/:id/registration-payment", authorize("registration:review"), async (req, res) => {
    try { res.json(await require("../services/paymentAdminService").setRegistrationPayment(req.user, req.params.id, req.body || {}, req.ip)); }
    catch (error) { res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Unable to update the payment status" }); }
});
router.patch("/rides/:id/payment", authorize("ride:manage"), async (req, res) => {
    try { res.json(await require("../services/paymentAdminService").setRidePayment(req.user, req.params.id, req.body || {}, req.ip)); }
    catch (error) { res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Unable to update the payment status" }); }
});

// MOTA HomeMove (house moving): the team quotes, schedules visits and assigns partner trucks.
{
    const moving = require("../services/movingService");
    const send = (fn, fallback) => async (req, res) => {
        try { res.json({ data: await fn(req) }); }
        catch (error) { if (!error.status) console.error(fallback, error); res.status(error.status || 500).json({ message: error.status ? error.message : fallback }); }
    };
    router.get("/moves", authorize("support:view"), send((req) => moving.adminList(req.query), "Unable to load moves"));
    router.get("/moves/trucks", authorize("support:view"), send(() => moving.adminTrucks(), "Unable to load trucks"));
    router.patch("/moves/trucks/:key", authorize("settings:general"), send(async (req) => {
        const truck = await moving.adminUpdateTruck(req.params.key, req.body);
        await require("../services/auditService").log({ actorId: req.user._id, actorRole: req.user.role, action: "moving_truck_updated", targetType: "MovingTruck", targetId: truck._id, metadata: { key: truck.key, changes: Object.keys(req.body || {}) }, ipAddress: req.ip }).catch(() => {});
        return truck;
    }, "Unable to update this truck"));
    router.get("/moves/:id", authorize("support:view"), send((req) => moving.adminGet(req.params.id), "Unable to load this move"));
    router.patch("/moves/:id", authorize("support:update"), send((req) => moving.adminUpdate(req.user, req.params.id, req.body), "Unable to update this move"));
}

// Promo codes: create, edit, switch off, delete (archive when used) and monitor.
const adminPromos = require("../controllers/adminPromoController");
router.get("/promos", authorize("promo:view"), adminPromos.list);
router.get("/promos/:id", authorize("promo:view"), adminPromos.get);
router.post("/promos", authorize("promo:manage"), adminPromos.create);
router.patch("/promos/:id", authorize("promo:manage"), adminPromos.update);
router.delete("/promos/:id", authorize("promo:manage"), adminPromos.remove);

router.get("/fuel-vouchers", authorize("fuel_voucher:view"), async (req, res) => {
    try {
        const User = require("../models/User");
        const status = String(req.query.status || "");
        const rows = await User.aggregate([
            { $match: { role: "driver", "fuelVouchers.0": { $exists: true } } },
            { $unwind: "$fuelVouchers" },
            ...(status ? [{ $match: { "fuelVouchers.status": status } }] : []),
            { $sort: { "fuelVouchers.issuedAt": -1 } },
            { $limit: 300 },
            { $project: { _id: 0, id: "$fuelVouchers._id", code: "$fuelVouchers.code", type: "$fuelVouchers.type", source: "$fuelVouchers.source", amount: "$fuelVouchers.amount", status: "$fuelVouchers.status", issuedAt: "$fuelVouchers.issuedAt", expiresAt: "$fuelVouchers.expiresAt", redeemedAt: "$fuelVouchers.redeemedAt", station: "$fuelVouchers.station", driver: { id: "$_id", firstName: "$firstName", lastName: "$lastName", phone: "$phone" } } },
        ]);
        res.json({ data: rows });
    } catch (error) { res.status(500).json({ message: "Unable to load fuel vouchers" }); }
});
router.post("/fuel-vouchers/redeem", authorize("fuel_voucher:manage"), async (req, res) => {
    try {
        const result = await require("../services/fuelVoucherService").redeemByCode(req.body.code, req.user.id, req.body.station);
        try { await require("../services/auditService").log({ actorId: req.user.id, actorRole: req.user.role, action: "fuel_voucher_redeemed", targetType: "User", targetId: result.driver.id, metadata: { code: result.voucher.code, station: req.body.station } }); } catch { /* audit enum may not include this action */ }
        res.json({ message: "Voucher redeemed", data: result });
    } catch (error) { res.status(error.statusCode || 400).json({ message: error.message }); }
});
router.get("/withdrawals", authorize("withdrawal:view"), async (req, res) => {
    try {
        const WithdrawalRequest = require("../models/WithdrawalRequest");
        const status = String(req.query.status || "");
        const allowed = ["queued", "processing", "provider_pending", "manual_required", "successful", "failed"];
        if (status && !allowed.includes(status)) return res.status(400).json({ message: "Invalid withdrawal status" });
        const rows = await WithdrawalRequest.find(status ? { status } : {})
            .select("driverId amount fee totalHeld phone status batchId paypackRef failureReason reviewStatus reviewNote reviewedAt attempts alertedAt manual createdAt updatedAt")
            .populate("driverId", "firstName lastName phone")
            .populate("manual.by", "firstName lastName")
            .sort({ createdAt: -1 }).limit(250).lean();
        res.json({ data: rows });
    } catch (error) { res.status(500).json({ message: "Unable to load withdrawals" }); }
});
// Staff handling of withdrawals Paypack refused (status manual_required).
const withdrawalAction = (handler) => async (req, res) => {
    try {
        if (!require("mongoose").isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid withdrawal ID" });
        const data = await handler(req);
        res.json({ message: "Withdrawal updated", data });
    } catch (error) {
        res.status(error.status || 500).json({ message: error.status ? error.message : "Unable to update this withdrawal" });
    }
};
const withdrawalAudit = (req, action, metadata) => require("../services/auditService").log({ actorId: req.user.id, actorRole: req.user.role, action, targetType: "WithdrawalRequest", targetId: req.params.id, ipAddress: req.ip, metadata });
router.post("/withdrawals/:id/manual-paid", authorize("withdrawal:manage"), withdrawalAction(async (req) => {
    const reference = String(req.body.reference || "").trim();
    const note = String(req.body.note || "").trim();
    if (reference.length < 3) throw Object.assign(new Error("Enter the MoMo reference of the manual payout"), { status: 400 });
    const done = await require("../services/withdrawalService").markPaidManually(req.params.id, req.user.id, { reference, note });
    await withdrawalAudit(req, "withdrawal_manual_paid", { reference, note, amount: done.amount, userId: String(done.driverId) });
    return { id: done._id, status: done.status };
}));
router.post("/withdrawals/:id/return", authorize("withdrawal:manage"), withdrawalAction(async (req) => {
    const note = String(req.body.note || "").trim();
    if (note.length < 5) throw Object.assign(new Error("Add a note of at least 5 characters"), { status: 400 });
    const done = await require("../services/withdrawalService").returnToWallet(req.params.id, req.user.id, { note });
    await withdrawalAudit(req, "withdrawal_returned", { note, amount: done.amount, userId: String(done.driverId) });
    return { id: done._id, status: done.status };
}));
router.post("/withdrawals/:id/retry", authorize("withdrawal:manage"), withdrawalAction(async (req) => {
    const result = await require("../services/withdrawalService").retryPayout(req.params.id);
    await withdrawalAudit(req, "withdrawal_retry", result);
    return result;
}));
router.patch("/withdrawals/:id/review", authorize("withdrawal:manage"), async (req, res) => {
    try {
        const mongoose = require("mongoose");
        const WithdrawalRequest = require("../models/WithdrawalRequest");
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid withdrawal ID" });
        const { reviewStatus, reviewNote } = req.body;
        if (!["new", "in_review", "resolved"].includes(reviewStatus)) return res.status(400).json({ message: "Invalid review status" });
        if (reviewStatus !== "new" && String(reviewNote || "").trim().length < 5) return res.status(400).json({ message: "Add a review note of at least 5 characters" });
        const record = await WithdrawalRequest.findById(req.params.id);
        if (!record) return res.status(404).json({ message: "Withdrawal request not found" });
        if (reviewStatus === "resolved" && !["successful", "failed"].includes(record.status)) return res.status(409).json({ message: "Wait for the provider's final payout status before resolving this review" });
        const previous = record.reviewStatus || "new";
        record.reviewStatus = reviewStatus;
        record.reviewNote = String(reviewNote || "").trim();
        record.reviewedBy = req.user.id;
        record.reviewedAt = new Date();
        await record.save();
        await require("../services/auditService").log({ actorId: req.user.id, actorRole: req.user.role, action: "withdrawal_reviewed", targetType: "WithdrawalRequest", targetId: record._id, ipAddress: req.ip, metadata: { previous, reviewStatus, reviewNote: record.reviewNote } });
        res.json({ message: "Withdrawal review updated", data: { id: record._id, reviewStatus: record.reviewStatus, reviewNote: record.reviewNote } });
    } catch { res.status(500).json({ message: "Unable to update withdrawal review" }); }
});
router.get("/kyc/:type/:id", authorize("kyc:view"), kycController.adminDetail);
router.patch("/kyc/:type/:id/review", authorize("kyc:approve"), kycController.adminReview);
router.patch("/kyc/:type/:id/fields", authorize("kyc:approve"), kycController.adminUpdateFields);

/**
 * @swagger
 * tags:
 *   name: Admin
 *   description: System administration and configuration
 */

/**
 * @swagger
 * /api/admin/users:
 *   get:
 *     summary: Get list of all users
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of users
 */
router.get("/users", authorize("user:view"), adminController.getUsersList);
router.post("/users", authorize("user:create"), adminController.createUserAccount);
router.get("/users/:id", authorize("user:view"), adminController.getUserDetails);
router.get("/users/:id/overview", authorize("user:view"), adminController.getUserOverview);
router.patch("/users/:id", authorize("user:update"), adminController.updateUserAccount);
router.patch("/users/:id/role", authorize("user:assign_role"), adminController.assignUserRole);

/**
 * @swagger
 * /api/admin/users/{id}/ban:
 *   patch:
 *     summary: Ban a user account
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User banned
 */
router.patch("/users/:id/ban", authorize("user:update"), adminController.banUserAccount);

/**
 * @swagger
 * /api/admin/users/{id}/unban:
 *   patch:
 *     summary: Unban a user account
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User unbanned
 */
router.patch("/users/:id/unban", authorize("user:update"), adminController.unbanUserAccount);

/**
 * @swagger
 * /api/admin/users/{id}:
 *   delete:
 *     summary: Delete a user account permanently
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User deleted
 */
router.delete("/users/:id", authorize("user:delete"), adminController.deleteUserAccount);

/**
 * @swagger
 * /api/admin/stats:
 *   get:
 *     summary: Get system statistics
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: System stats
 */
router.get("/stats", authorize("analytics:view"), adminController.getStats);
router.get("/operations-insights", authorize("analytics:view"), operationsInsightsController.getOperationsInsights);
// Daily backup: status (also in operations-insights) and "send it now". The run happens in the
// background (a big database can take minutes); the overview shows the result when it finishes.
router.get("/backups/status", authorize("analytics:view"), async (_req, res) => {
    try { res.json({ data: await require("../services/backupService").backupStatus() }); }
    catch (error) { res.status(500).json({ message: "Unable to load backup status" }); }
});
router.post("/reports/daily/run", authorize("analytics:view"), async (_req, res) => {
    const DailyReportRun = require("../models/DailyReportRun");
    const { dateKey } = require("../services/backupService");
    const running = await DailyReportRun.findOne({ dateKey: dateKey(), status: "running" }).lean().catch(() => null);
    if (running) return res.status(409).json({ message: "The daily report is being sent right now." });
    void require("../services/dailyReportService").runDailyReport({ trigger: "manual" }).catch(() => {});
    res.status(202).json({ message: "Daily report started. It will arrive by email in a minute." });
});
router.post("/backups/run", authorize("settings:general"), async (req, res) => {
    const BackupRun = require("../models/BackupRun");
    const backup = require("../services/backupService");
    const running = await BackupRun.findOne({ dateKey: backup.dateKey(), status: "running" }).lean().catch(() => null);
    if (running) return res.status(409).json({ message: "A backup is being made right now." });
    void backup.runBackup({ trigger: "manual" }).catch(() => {});
    await require("../services/auditService").log({ actorId: req.user._id, actorRole: req.user.role, action: "backup_requested", targetType: "BackupRun", metadata: {}, ipAddress: req.ip }).catch(() => {});
    res.status(202).json({ message: "Backup started. It will be emailed in a few minutes." });
});

/**
 * @swagger
 * /api/admin/configs:
 *   get:
 *     summary: Get all system configurations
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of configs
 */
router.get("/configs", authorize("settings:view"), adminController.getSystemConfigs);

/**
 * @swagger
 * /api/admin/configs:
 *   post:
 *     summary: Update or create a system configuration
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               key:
 *                 type: string
 *               value:
 *                 type: object
 *               description:
 *                 type: string
 *     responses:
 *       200:
 *         description: Config updated
 */
router.post("/configs", authorize("settings:update"), adminController.updateSystemConfig);

/**
 * @swagger
 * /api/admin/configs/financial:
 *   patch:
 *     summary: Update financial and loan system settings
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               registration_fee: { type: number, description: "Driver registration fee (RWF)" }
 *               agent_registration_fee: { type: number, description: "Agent registration fee (RWF)" }
 *               ride_commission_percentage: { type: number, description: "Ride commission %" }
 *               cash_out_fee_percentage: { type: number, description: "Cash-out fee %" }
 *               agent_cash_in_fee_percentage: { type: number, description: "Agent cash-in fee %" }
 *               referral_reward_amount: { type: number, description: "Referral reward (RWF)" }
 *               fine_loan_interest_rate: { type: number, description: "Loan interest rate %" }
 *               fine_loan_max_amount: { type: number, description: "Max loan amount (RWF)" }
 *               fine_loan_auto_repayment_percentage: { type: number, description: "Auto-repayment % from rides" }
 *               fine_loan_max_duration_days: { type: number, description: "Max loan duration (days)" }
 *               tier_bronze_rides: { type: number, description: "Bronze tier total rides" }
 *               tier_silver_rides: { type: number, description: "Silver tier total rides" }
 *               tier_gold_rides: { type: number, description: "Gold tier total rides" }
 *               tier_platinum_rides: { type: number, description: "Platinum tier total rides" }
 *               tier_gorilla_rides: { type: number, description: "Gorilla tier total rides" }
 *     responses:
 *       200:
 *         description: Financial and tier settings updated
 */
router.patch("/configs/financial", authorize("settings:financial"), adminController.updateFinancialSettings);

/**
 * @swagger
 * /api/admin/configs/general:
 *   patch:
 *     summary: Update general platform settings
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               app_name: { type: string }
 *               support_phone: { type: string }
 *               support_email: { type: string }
 *               maintenance_mode: { type: boolean }
 *     responses:
 *       200:
 *         description: General settings updated
 */
router.patch("/configs/general", authorize("settings:general"), adminController.updateGeneralSettings);

/**
 * @swagger
 * /api/admin/drivers:
 *   get:
 *     summary: Get all drivers (paginated, searchable)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: List of drivers
 */
router.get("/drivers", authorize("driver:view"), adminController.getDriversList);

/**
 * @swagger
 * /api/admin/drivers/{id}:
 *   get:
 *     summary: Get driver detail by ID
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Driver details
 */
router.get("/drivers/:id", authorize("driver:view"), adminController.getDriverDetails);
router.patch("/drivers/:id/profile", authorize("driver:update"), adminController.updateDriverProfile);
// Manual staff adjustments use the transactional ledger in adjustDriverWallet and
// do not call Paypack. Keep permission, idempotency and audit protections, while
// allowing this audited operation when external financial integrations are paused.
router.post("/drivers/:id/wallet-adjust", authorize("wallet:adjust"), adminController.adjustDriverWallet);
router.post("/users/:id/wallet-adjust", authorize("wallet:adjust"), adminController.adjustDriverWallet);
router.get("/rides", authorize("ride:view"), adminController.getRidesList);
router.patch("/rides/:id/cancel", authorize("ride:cancel"), adminController.cancelRideAsAdmin);
router.get("/support-summary", authorize("support:view"), require("../controllers/supportController").staffSummary);
router.get("/support-cases", authorize("support:view"), require("../controllers/supportController").staffList);
router.post("/support-cases", authorize("support:update"), adminController.createSupportCase);
router.post("/support-cases/:id/messages", authorize("support:update"), require("../controllers/supportController").staffReply);
router.get("/support-cases/:id", authorize("support:view"), adminController.getSupportCaseDetails);
router.patch("/support-cases/:id", authorize("support:update"), adminController.updateSupportCase);
router.delete("/support-cases/:id", authorize("support:update"), adminController.deleteSupportCase);
router.get("/support-operations", authorize("support:view"), adminController.getSupportOperations);
// Which email routes the running server can reach (sends nothing, shows no credentials).
router.get("/email/status", authorize("notification:send"), async (_req, res) => {
    try { res.json({ data: await require("../services/emailService").emailStatus() }); }
    catch (error) { res.status(500).json({ message: error.message }); }
});
// Email delivery: ready-made templates sent to one or many users.
const emailDelivery = require("../controllers/emailDeliveryController");
router.get("/email/templates", authorize("notification:send"), emailDelivery.templates);
router.get("/email/recipients", authorize("notification:send"), emailDelivery.recipients);
router.get("/email/campaigns", authorize("notification:send"), emailDelivery.history);
router.post("/email/preview", authorize("notification:send"), emailDelivery.preview);
router.post("/email/send", authorize("notification:send"), emailDelivery.send);
router.post("/drivers/:id/sms", authorize("notification:send"), adminController.smsDriver);
router.post("/support-cases/:id/contact", authorize("call_log:create"), adminController.logSupportContact);
router.post("/support-cases/:id/notify-passenger", authorize("notification:send"), adminController.notifySupportPassenger);
router.post("/support-rides/:id/assign-driver", authorize("ride:manage"), adminController.assignRideBySupport);
router.post("/support-rides", authorize("ride:manage"), adminController.createRideBySupport);
router.patch("/support-rides/:id", authorize("ride:manage"), adminController.updateRideBySupport);

/**
 * @swagger
 * /api/admin/analytics:
 *   get:
 *     summary: Get platform analytics
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Platform analytics
 */
router.get("/analytics", authorize("analytics:view"), adminController.getStats);

/**
 * @swagger
 * /api/admin/users/{id}/status:
 *   put:
 *     summary: Activate or deactivate a user
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               isActive: { type: boolean }
 *     responses:
 *       200:
 *         description: User status updated
 */
router.put("/users/:id/status", authorize("user:update"), adminController.updateUserStatus);

/**
 * @swagger
 * /api/admin/users/{id}/verify:
 *   put:
 *     summary: Manually verify a user
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: User verified
 */
router.put("/users/:id/verify", authorize("user:update"), adminController.verifyUser);

/**
 * @swagger
 * /api/admin/users/{id}/kyc:
 *   put:
 *     summary: Update KYC level for a user
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               kycLevel: { type: string, enum: [basic, full] }
 *     responses:
 *       200:
 *         description: KYC level updated
 */
router.put("/users/:id/kyc", authorize("user:update"), adminController.updateKYC);

/**
 * @swagger
 * /api/admin/agents:
 *   get:
 *     summary: Get all agents with registration counts
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of agents with stats
 */
router.get("/agents", authorize("user:view"), adminController.getAgentsRegistrations);

/**
 * @swagger
 * /api/admin/fines/pending:
 *   get:
 *     summary: Get all pending fine requests
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of pending fines
 *       500:
 *         description: Server error
 */
router.get("/fines/pending", authorize("fines:view"), adminController.getPendingFineRequests);

/**
 * @swagger
 * /api/admin/fines/approve:
 *   post:
 *     summary: Approve or Reject a fine
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               id: { type: string }
 *               status: { type: string, enum: [approved, rejected] }
 *               amount: { type: number, description: "Set or override fine amount (RWF)" }
 *     responses:
 *       200:
 *         description: Fine status updated
 */
router.post("/fines/approve", authorize("fines:update"), adminController.approveFine);

/**
 * @swagger
 * /api/admin/registrations/pending:
 *   get:
 *     summary: Get all pending user registrations (drivers, agents)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: status
 *         schema: { type: string, default: "pending" }
 *     responses:
 *       200:
 *         description: List of pending registrations
 *       500:
 *         description: Server error
 */
router.get("/registrations/pending", authorize("registration:view"), adminController.getPendingRegistrations);
router.get("/registrations", authorize("registration:view"), adminController.getPendingRegistrations);

/**
 * @swagger
 * /api/admin/registrations/{id}:
 *   get:
 *     summary: Get full details of a specific registration by user ID
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Full registration details including User and DriverProfile
 *       404:
 *         description: User not found
 */
router.get("/registrations/:id", authorize("registration:view"), adminController.getRegistrationDetails);

/**
 * @swagger
 * /api/admin/registrations/{id}/status:
 *   put:
 *     summary: Review a registration to update its status
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status: { type: string, enum: [pending, correction, approved] }
 *               remarks: { type: string }
 *     responses:
 *       200:
 *         description: Registration status updated
 */
router.put("/registrations/:id/status", authorize("registration:review"), adminController.reviewRegistration);

/**
 * @swagger
 * /api/admin/paypack/transactions:
 *   get:
 *     summary: Fetch all transactions directly from Paypack
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: kind
 *         schema: { type: string }
 *         description: "CASHIN or CASHOUT"
 *       - in: query
 *         name: client
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: offset
 *         schema: { type: integer, default: 0 }
 *     responses:
 *       200:
 *         description: List of Paypack transactions
 *       500:
 *         description: Server error
 */
router.get("/paypack/transactions", authorize("transaction:view"), adminController.getPaypackTransactions);

/**
 * @swagger
 * /api/admin/paypack/events:
 *   get:
 *     summary: Fetch all transaction events from Paypack
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string }
 *       - in: query
 *         name: client
 *         schema: { type: string }
 *       - in: query
 *         name: ref
 *         schema: { type: string }
 *       - in: query
 *         name: kind
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: offset
 *         schema: { type: integer, default: 0 }
 *     responses:
 *       200:
 *         description: List of Paypack events
 *       500:
 *         description: Server error
 */
router.get("/paypack/events", authorize("transaction:view"), adminController.getPaypackEvents);

/**
 * @swagger
 * /api/admin/paypack/sync:
 *   post:
 *     summary: Sync pending transactions with Paypack and trigger wallet updates
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               ref: 
 *                 type: string
 *                 description: Optional specific transaction reference to sync. If omitted, syncs all pending transactions.
 *     responses:
 *       200:
 *         description: Sync results
 *       500:
 *         description: Server error
 */
router.post("/paypack/sync", authorize("transaction:sync"), adminController.syncTransactionsWithPaypack);

module.exports = router;
