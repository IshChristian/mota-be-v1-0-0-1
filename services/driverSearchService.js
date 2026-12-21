const User = require("../models/User");
const DriverKyc = require("../models/DriverKyc");
const DriverProfile = require("../models/DriverProfile");
const Ride = require("../models/Ride");

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const plateKey = (text) => String(text || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** "Jean Claude" + "Uwimana" -> "Jean Claude U." : enough to recognise, not a full identity. */
const shortName = (first, last) => [String(first || "").trim(), last ? `${String(last).trim()[0]}.` : ""].filter(Boolean).join(" ");

/** "RAB123C" shown as "RAB 1**C" unless the passenger typed the plate themselves. */
const maskPlate = (plate) => {
    const key = plateKey(plate);
    if (key.length < 5) return null;
    return `${key.slice(0, 3)} ${key.slice(3, 4)}${"*".repeat(Math.max(0, key.length - 5))}${key.slice(-1)}`;
};

/**
 * A passenger looks up a driver they know, to book them directly.
 * - phone: the full number only (no partial matches, so numbers can't be guessed digit by digit)
 * - plate: at least 4 letters/digits of the plate
 * - name: at least 3 letters of the first or last name
 * Only approved, active drivers are returned, and never their phone number.
 */
async function searchDrivers(rawQuery, { limit = 10 } = {}) {
    const query = String(rawQuery || "").trim().slice(0, 60);
    const digits = query.replace(/\D/g, "");
    const local = digits.startsWith("250") ? digits.slice(3) : digits.startsWith("0") ? digits.slice(1) : digits;
    const looksLikePhone = /^[+\d\s-]+$/.test(query) && digits.length >= 6;
    const plate = plateKey(query);

    let ids = [];
    let matchedBy = "name";
    if (looksLikePhone) {
        if (!(local.length === 9 && local.startsWith("7"))) return { results: [], hint: "full_phone" };
        matchedBy = "phone";
        ids = await User.find({ role: "driver", phone: new RegExp(`${local}$`) }).select("_id").limit(3).lean().then((rows) => rows.map((r) => r._id));
    } else {
        const platePattern = plate.length >= 4 ? new RegExp(plate.split("").map(escape).join("[^A-Za-z0-9]*"), "i") : null;
        const plateIds = platePattern
            ? [
                ...(await DriverKyc.find({ status: "approved", plateNumber: platePattern }).select("userId").limit(limit).lean()).map((r) => r.userId),
                ...(await DriverProfile.find({ plateNumber: platePattern }).select("driverId").limit(limit).lean()).map((r) => r.driverId),
            ]
            : [];
        const words = query.split(/\s+/).filter((w) => w.length >= 3).slice(0, 3);
        const nameIds = words.length
            ? (await User.find({ role: "driver", $and: words.map((w) => ({ $or: [{ firstName: new RegExp(`^${escape(w)}`, "i") }, { lastName: new RegExp(`^${escape(w)}`, "i") }] })) }).select("_id").limit(limit * 2).lean()).map((r) => r._id)
            : [];
        if (!plateIds.length && !nameIds.length && query.length < 3) return { results: [], hint: "too_short" };
        if (plateIds.length) matchedBy = "plate";
        ids = [...plateIds, ...nameIds];
    }
    if (!ids.length) return { results: [] };

    const unique = [...new Map(ids.map((id) => [String(id), id])).values()];
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
    const drivers = await User.find({ _id: { $in: unique }, role: "driver", isActive: true, kycLevel: "full", deletedAt: null })
        .select("_id firstName lastName avatarUrl isOnline lastLocationAt").limit(limit).lean();
    if (!drivers.length) return { results: [] };
    const driverIds = drivers.map((d) => d._id);
    const [kycs, profiles, stats, busy] = await Promise.all([
        DriverKyc.find({ userId: { $in: driverIds }, status: "approved" }).select("userId vehicleType driverCategory powertrain vehicleName vehicleColor plateNumber").lean(),
        DriverProfile.find({ driverId: { $in: driverIds } }).select("driverId plateNumber").lean(),
        Ride.aggregate([
            { $match: { driverId: { $in: driverIds }, rideStatus: "completed" } },
            { $group: { _id: "$driverId", trips: { $sum: 1 }, ratingSum: { $sum: { $cond: [{ $gte: ["$passengerRating", 1] }, "$passengerRating", 0] } }, ratings: { $sum: { $cond: [{ $gte: ["$passengerRating", 1] }, 1, 0] } } } },
        ]),
        Ride.distinct("driverId", { driverId: { $in: driverIds }, rideStatus: { $in: ["accepted", "approaching", "arrived", "start_requested", "in_progress", "stop_requested", "awaiting_payment"] } }),
    ]);
    const kycBy = new Map(kycs.map((k) => [String(k.userId), k]));
    const plateBy = new Map(profiles.map((p) => [String(p.driverId), p.plateNumber]));
    const statBy = new Map(stats.map((s) => [String(s._id), s]));
    const busySet = new Set(busy.map(String));

    const results = drivers.filter((d) => kycBy.has(String(d._id))).map((d) => {
        const id = String(d._id);
        const kyc = kycBy.get(id);
        const s = statBy.get(id) || { trips: 0, ratingSum: 0, ratings: 0 };
        const fullPlate = kyc.plateNumber || plateBy.get(id) || "";
        const online = d.isOnline === true && d.lastLocationAt && new Date(d.lastLocationAt) >= fiveMinAgo;
        return {
            id,
            name: shortName(d.firstName, d.lastName),
            avatarUrl: d.avatarUrl || null,
            vehicleType: kyc.vehicleType === "car" ? "car" : "moto",
            category: kyc.driverCategory || "public",
            powertrain: kyc.powertrain || null,
            vehicleName: kyc.vehicleName || null,
            vehicleColor: kyc.vehicleColor || null,
            // The full plate only when the passenger typed it: they already know it.
            plate: matchedBy === "plate" && plateKey(fullPlate).includes(plate) ? plateKey(fullPlate) : maskPlate(fullPlate),
            status: !online ? "offline" : busySet.has(id) ? "busy" : "available",
            rating: s.ratings ? Math.round((s.ratingSum / s.ratings) * 10) / 10 : null,
            ratingCount: s.ratings,
            trips: s.trips,
        };
    });
    const order = { available: 0, busy: 1, offline: 2 };
    results.sort((a, b) => order[a.status] - order[b.status] || b.trips - a.trips);
    return { results };
}

module.exports = { searchDrivers, maskPlate, shortName };
