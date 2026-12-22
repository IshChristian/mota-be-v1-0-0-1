const Wallet = require("../models/Wallet");
const Transaction = require("../models/Transaction");
const walletService = require("../services/walletService");
const bcrypt = require("bcrypt");
const paymentService = require("../services/paymentService");
const User = require("../models/User");
const { sendSMS } = require("../services/smsService");
const WithdrawalRequest = require("../models/WithdrawalRequest");
const withdrawalService = require("../services/withdrawalService");

/**
 * GET /api/wallet/balance
 * Get driver's full wallet summary: balance, today, fines, all-time, recent transactions
 */
const getBalance = async (req, res) => {
    try {
        const driverId = req.user.id;
        const summary = await walletService.getWalletSummary(driverId);

        res.status(200).json(summary);
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * GET /api/wallet/summary
 * Alias — full wallet summary with all calculated amounts
 */
const getSummary = async (req, res) => {
    try {
        const driverId = req.user.id;
        const summary = await walletService.getWalletSummary(driverId);

        res.status(200).json({
            message: "Wallet summary retrieved",
            data: summary,
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * POST /api/wallet/cash-in
 * Driver digital cash-in via Paypack
 */
const cashIn = async (req, res) => {
    try {
        const driverId = req.user.id;
        const { amount, phone } = req.body;
        const idempotencyKey = req.get("Idempotency-Key");

        if (!Number.isInteger(Number(amount)) || Number(amount) < 100) {
            return res.status(400).json({ message: "Cash-in amount must be a whole number of at least 100 RWF." });
        }
        if (!idempotencyKey || idempotencyKey.length < 12 || idempotencyKey.length > 32) {
            return res.status(400).json({ message: "A valid Idempotency-Key header is required." });
        }

        const user = await User.findById(driverId);
        if (!user) return res.status(404).json({ message: "User not found." });
        const recipientPhone = phone || user.phone;
        const existing = await Transaction.findOne({ idempotencyKey, driverId, type: "cash_in" });
        if (existing) {
            return res.status(existing.paypackRef ? 200 : 409).json({
                message: existing.paypackRef
                    ? "Cash-in request already initiated."
                    : "The previous cash-in attempt did not reach Paypack. Submit again to create a new request.",
                ref: existing.paypackRef,
                amount: existing.amount,
                status: existing.status,
                replayed: true,
            });
        }

        const pending = await Transaction.create({
            driverId,
            amount: Number(amount),
            type: "cash_in",
            status: "pending",
            idempotencyKey,
            senderPhone: recipientPhone,
            receiverPhone: "MOTA",
            description: `Digital cash-in request. Amount: ${amount} RWF`,
        });

        const result = await paymentService.requestCashIn(
            recipientPhone,
            Number(amount),
            process.env.PAYPACK_ENV || "development"
        );

        if (!result.success) {
            pending.status = "failed";
            pending.description = `Cash-in initiation failed. Amount: ${amount} RWF`;
            await pending.save();
            return res.status(502).json({ message: "Payment gateway error", error: result.error });
        }

        pending.paypackRef = result.data?.ref;
        await pending.save();

        return res.status(200).json({
            message: "Cash-in request initiated. Complete payment on your phone.",
            ref: result.data?.ref,
            amount,
        });
    } catch (error) {
        if (error?.code === 11000) {
            const existing = await Transaction.findOne({
                idempotencyKey: req.get("Idempotency-Key"),
                driverId: req.user.id,
                type: "cash_in",
            });
            if (existing) {
                return res.status(200).json({
                    message: "Cash-in request already initiated.",
                    ref: existing.paypackRef,
                    amount: existing.amount,
                    status: existing.status,
                    replayed: true,
                });
            }
        }
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * POST /api/wallet/cash-out
 * Driver withdrawal request — goes to admin for approval
 */
const requestCashOut = async (req, res) => {
    try {
        const driverId = req.user.id;
        const { amount, phone, password } = req.body;
        const idempotencyKey = req.get("Idempotency-Key");

        if (!idempotencyKey || idempotencyKey.length < 12 || idempotencyKey.length > 32) {
            return res.status(400).json({ message: "A valid Idempotency-Key header is required." });
        }

        const user = await User.findById(driverId).select("+password");
        if (!user) return res.status(404).json({ message: "User not found." });
        // Money can go to any number the user types, so every withdrawal re-checks the password.
        if (!user.password) return res.status(409).json({ message: "Set a password in your account first." });
        if (typeof password !== "string" || !(await bcrypt.compare(password, user.password))) {
            // 403, not 401: clients treat 401 as "session expired" and sign the user out.
            return res.status(403).json({ message: "Incorrect password." });
        }
        const { toRwandaPhone, samePhone } = require("../services/phoneProofService");
        const payoutPhone = toRwandaPhone(phone);
        if (!payoutPhone) return res.status(400).json({ message: "Enter a valid Rwanda phone number." });

        // Commission owed from cash rides is MOTA's money: pay it before anything leaves the wallet.
        await walletService.settleOwedCommissionQuietly(driverId);
        const result = await withdrawalService.requestWithdrawal({
            driverId: driverId.toString(),
            amount,
            phone: payoutPhone,
            idempotencyKey,
        });
        if (!result.replayed) {
            const notificationService = require("../services/notificationService");
            const reviewers = await User.find({ role: { $in: ["admin", "superadmin"] }, isActive: true }).select("_id").lean();
            const notice = `Withdrawal request ${result.request._id} from ${user.firstName} ${user.lastName} (${user.phone}). Requested: ${result.request.totalHeld} RWF; fee: ${result.request.fee} RWF; paid to MoMo: ${result.request.amount} RWF; payout phone: ${result.request.phone}; status: ${result.dispatch.status}. Open Withdrawal requests to review and download CSV.`;
            // A withdrawal to someone else's number is the first sign of a stolen password.
            const otherNumberAlert = samePhone(payoutPhone, user.phone) ? [] : [notificationService.createNotification(user._id, "Withdrawal to another number", `Withdrawal of ${result.request.totalHeld} RWF to ${payoutPhone} requested.`, "in_app", { requestId: String(result.request._id) })];
            await Promise.allSettled([
                ...otherNumberAlert,
                notificationService.createNotification(user._id, "Withdrawal request received", `Your ${result.request.totalHeld} RWF request was received. You will get ${result.request.amount} RWF on MoMo after the ${result.request.fee} RWF cash-out fee. Payout usually arrives within 2 hours, depending on the provider. Track its status in your wallet.`, "in_app", { requestId: String(result.request._id) }),
                ...reviewers.map(reviewer => notificationService.createNotification(reviewer._id, "Driver withdrawal request", notice, "in_app", { requestId: String(result.request._id) })),
            ]);
        }
        // Same message whatever Paypack said: refusals are handled by MOTA staff.
        return res.status(202).json({
            message: `Withdrawal of ${result.request.totalHeld} RWF received. You will get ${result.request.amount} RWF on MoMo after the ${result.request.fee} RWF cash-out fee. Payout usually arrives within 2 hours, depending on the provider.`,
            data: {
                requestId: result.request._id,
                requestedAmount: result.request.totalHeld,
                fee: result.request.fee,
                payoutAmount: result.request.amount,
                // Users see "processing" while MOTA staff handle a refused payout.
                status: result.dispatch.status === "manual_required" ? "processing" : result.dispatch.status,
                replayed: result.replayed,
            },
        });
    } catch (error) {
        const clientError = /amount|balance|idempotency|Paypack|queue changed/i.test(error.message);
        res.status(clientError ? 400 : 500).json({
            message: clientError ? error.message : "Server error",
            ...(clientError ? {} : { error: error.message }),
        });
    }
};

const publicWithdrawal = (item) => {
    const { attempts, alertedAt, alertedStaff, manual, failureReason, providerEvent, reviewNote, reviewedBy, ...rest } = item.toObject ? item.toObject() : item;
    return { ...rest, status: rest.status === "manual_required" ? "processing" : rest.status };
};

const getWithdrawals = async (req, res) => {
    const items = await WithdrawalRequest.find({ driverId: req.user.id }).sort({ createdAt: -1 }).limit(50);
    // Staff-only details (attempts, alerts, manual handling) stay out of the user's view.
    res.status(200).json({ data: items.map(publicWithdrawal) });
};

/**
 * GET /api/wallet/transactions
 * Driver transaction history (paginated, with optional type filter)
 */
const getTransactions = async (req, res) => {
    try {
        const driverId = req.user.id;
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const skip = (page - 1) * limit;
        const typeFilter = req.query.type; // optional filter by transaction type

        const query = { driverId };
        if (typeFilter) {
            query.type = typeFilter;
        }

        const transactions = await Transaction.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate("driverId", "firstName lastName phone profilePicture email");

        const total = await Transaction.countDocuments(query);

        res.status(200).json({
            transactions,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

module.exports = {
    getBalance,
    getSummary,
    cashIn,
    requestCashOut,
    getWithdrawals,
    getTransactions,
};
