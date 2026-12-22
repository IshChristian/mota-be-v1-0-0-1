const express = require("express");
const { guestOrUser } = require("../middleware/guestAccess");
const router = express.Router();
const sseService = require("../services/sseService");
const { protect: authMiddleware } = require("../middleware/authMiddleware");
const User = require("../models/User");
const rideEngineService = require("../services/rideEngineService");
const mongoose = require("mongoose");
const DriverKyc = require("../models/DriverKyc");
const Ride = require("../models/Ride");

/**
 * @swagger
 * /api/realtime/driver-events:
 *   get:
 *     summary: Subscribe to real-time driver events (SSE)
 *     description: Server-Sent Events channel for drivers to receive instant ride requests and updates. Must send Bearer token in query string or header.
 *     tags: [Realtime]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: SSE stream connected
 */
router.get("/driver-events", authMiddleware, (req, res) => {
    // Add this client to the SSE manager
    sseService.addClient(req.user.id, res, req);
});

// One live stream for every signed-in app (passengers and drivers): ride
// updates, offers, counter-offers, chat, payments and driver location.
router.get("/events", authMiddleware, (req, res) => {
    sseService.addClient(req.user.id, res, req);
});

router.post("/location", authMiddleware, async (req, res) => {
    try {
        const { latitude, longitude, heading, speed } = req.body;
        if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
            !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
            return res.status(400).json({ message: "Valid latitude and longitude are required." });
        }
        if (req.user.role === "driver") {
            // Same path as PUT /api/driver/location, so the passenger's map updates live.
            await rideEngineService.updateDriverLocation(req.user.id, latitude, longitude, heading, speed);
            return res.status(200).json({ message: "Location updated." });
        }
        // Passengers: shared with the assigned driver until pickup, never stored otherwise.
        const result = await rideEngineService.updatePassengerLocation(req.user.id, latitude, longitude);
        res.status(200).json({ message: result.shared ? "Location shared with your driver." : "No driver is on the way.", shared: result.shared });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
});

router.get("/nearby-drivers", guestOrUser, async (req, res) => {
    try {
        const lat = Number(req.query.lat);
        const lng = Number(req.query.lng);
        const radius = Math.min(Math.max(Number(req.query.radius) || 3, 0.5), 20);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            return res.status(400).json({ message: "Valid lat and lng query parameters are required." });
        }
        const vehicleType = req.query.vehicleType ? rideEngineService.normalizeVehicleType(req.query.vehicleType) : undefined;
        const drivers = await rideEngineService.findNearbyDrivers(lat, lng, radius, 25, { vehicleType, exclude: req.user ? [req.user.id] : [] });
        // Positions are rounded (~11 m) so drivers can be seen moving; names and contacts are never sent.
        // Vehicle type only, so the map can draw a car or a moto.
        const kyc = drivers.length ? await DriverKyc.find({ userId: { $in: drivers.map((d) => d._id) }, status: "approved" }).select("userId vehicleType").lean() : [];
        const typeByDriver = new Map(kyc.map((row) => [String(row.userId), row.vehicleType]));
        res.status(200).json({ data: drivers.map((driver) => ({
            id: driver._id,
            vehicleType: typeByDriver.get(String(driver._id)) || null,
            latitude: Math.round(driver.lastLocation.latitude * 10000) / 10000,
            longitude: Math.round(driver.lastLocation.longitude * 10000) / 10000,
            heading: driver.lastLocation.heading,
            distanceKm: Math.round(driver.distanceKm * 10) / 10,
        })) });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
});

// What a passenger sees on tapping a vehicle on the map: the vehicle and its rating, never the
// driver's name, phone, photo or plate. Only for drivers online right now.
router.get("/nearby-drivers/:id/vehicle", guestOrUser, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Vehicle not found." });
        const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
        const driver = await User.findOne({ _id: req.params.id, role: "driver", isOnline: true, isActive: true, lastLocationAt: { $gte: fiveMinAgo } }).select("_id").lean();
        if (!driver) return res.status(404).json({ message: "This vehicle is no longer available." });
        const [kyc, stats] = await Promise.all([
            DriverKyc.findOne({ userId: driver._id, status: "approved" }).select("vehicleType driverCategory powertrain vehicleName vehicleColor").lean(),
            Ride.aggregate([
                { $match: { driverId: driver._id, rideStatus: "completed" } },
                { $group: { _id: null, trips: { $sum: 1 }, ratingSum: { $sum: { $cond: [{ $gte: ["$passengerRating", 1] }, "$passengerRating", 0] } }, ratings: { $sum: { $cond: [{ $gte: ["$passengerRating", 1] }, 1, 0] } } } },
            ]),
        ]);
        const s = stats[0] || { trips: 0, ratingSum: 0, ratings: 0 };
        res.status(200).json({ data: {
            vehicleType: kyc?.vehicleType || null,
            category: kyc ? (kyc.driverCategory || "public") : null,
            powertrain: kyc?.powertrain || null,
            name: kyc?.vehicleName || null,
            color: kyc?.vehicleColor || null,
            rating: s.ratings ? Math.round((s.ratingSum / s.ratings) * 10) / 10 : null,
            ratingCount: s.ratings,
            trips: s.trips,
        } });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
});

module.exports = router;
