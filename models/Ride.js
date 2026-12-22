const mongoose = require("mongoose");

const rideSchema = new mongoose.Schema({
    // ── Actors ─────────────────────────────────────────────────────────
    passengerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        index: true,
    },
    driverId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        index: true,
    },
    passengerPhone: { type: String, trim: true },
    passengers: { type: Number, default: 1 },
    // Car or moto; drivers are matched on their approved KYC vehicle type.
    vehicleType: { type: String, enum: ["motor", "car"], default: "motor" },
    rideType: { type: String, enum: ["ride", "parcel"], default: "ride" },
    parcel: {
        recipientName: { type: String, trim: true, maxlength: 80 },
        recipientPhone: { type: String, trim: true },
        description: { type: String, trim: true, maxlength: 200 },
        size: { type: String, enum: ["small", "medium", "large"] },
        deliveryPinHash: { type: String, select: false },
        deliveredAt: { type: Date },
    },
    suggestedFare: { type: Number },
    // Driver price proposals while the passenger is still searching.
    counterOffers: [{
        driverId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        amount: { type: Number, required: true, min: 0 },
        status: { type: String, enum: ["pending", "accepted", "expired"], default: "pending" },
        createdAt: { type: Date, default: Date.now },
    }],
    dispatchRound: { type: Number, default: 0 },
    lastDispatchAt: { type: Date },
    tipAmount: { type: Number, default: 0, min: 0 },
    // Public read-only trip link for family/friends.
    shareToken: { type: String },
    shareExpiresAt: { type: Date },
    scheduledDate: { type: String },
    scheduledTime: { type: String },
    scheduledAt: { type: Date, index: true },
    reminderSentAt: { type: Date },

    // ── Locations ──────────────────────────────────────────────────────
    pickup: {
        latitude: { type: Number },
        longitude: { type: Number },
        lat: { type: Number }, // Alias for latitude
        lng: { type: Number }, // Alias for longitude
        address: { type: String, trim: true },
        name: { type: String, trim: true },
    },
    destination: {
        latitude: { type: Number },
        longitude: { type: Number },
        lat: { type: Number },
        lng: { type: Number },
        address: { type: String, trim: true },
        name: { type: String, trim: true },
    },
    // Legacy string fields for backward compat with driver-logged rides
    pickupLocation: { type: String },
    dropoffLocation: { type: String },

    // ── Distance & Duration ────────────────────────────────────────────
    estimatedDistanceKm: { type: Number },
    estimatedDurationMin: { type: Number },
    actualDistanceKm: { type: Number },
    actualDurationMin: { type: Number },

    // ── Fare ───────────────────────────────────────────────────────────
    minimumFare: { type: Number },
    maximumFare: { type: Number },
    offeredFare: { type: Number },          // Passenger's fare offer
    fare: { type: Number, min: 0 },         // Final agreed fare
    commissionRate: { type: Number, default: 0.10 },
    commissionAmount: { type: Number },
    driverEarning: { type: Number },

    // ── Payment ────────────────────────────────────────────────────────
    paymentMethod: {
        type: String,
        enum: ["cash", "momo", "ussd", "wallet"],
    },
    paymentStatus: {
        type: String,
        enum: ["pending", "held", "successful", "failed"],
        default: "pending",
    },
    paypackRef: { type: String },

    // ── Ride Lifecycle ─────────────────────────────────────────────────
    rideStatus: {
        type: String,
        enum: [
            "scheduled",      // Booking awaits its dispatch window
            "requested",      // Passenger submitted request
            "searching",      // Finding drivers (renamed from matching)
            "accepted",       // Driver accepted
            "approaching",    // Driver navigating to passenger (renamed from arriving)
            "arrived",        // Driver at pickup
            "start_requested",// Driver requested passenger confirmation
            "in_progress",    // Ride started
            "stop_requested", // Driver requested passenger confirmation
            "awaiting_payment", // Passenger confirmed stop; payment pending
            "completed",      // Ride finished
            "cancelled",      // Cancelled by either party
            "expired",        // No driver accepted in time
            "driver_logged",  // Legacy: driver-logged rides (backward compat)
        ],
        default: "driver_logged",
        index: true,
    },
    // The spec defines "status", so we alias it to rideStatus via a virtual later or just accept it as rideStatus in code but map to status in output
    status: { type: String },

    // ── Matching ───────────────────────────────────────────────────────
    backupDriverCount: { type: Number, default: 1, min: 1, max: 5 },
    notifiedDrivers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    declinedDrivers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    // ── Ride PIN (OTP for passenger to confirm correct driver) ──────
    ridePin: { type: String },

    // ── Ratings ─────────────────────────────────────────────────────────
    passengerRating: { type: Number, min: 1, max: 5 },
    passengerComment: { type: String, trim: true },
    driverRating: { type: Number, min: 1, max: 5 },
    driverComment: { type: String, trim: true },

    // ── Cancellation ───────────────────────────────────────────────────
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    cancellationReason: { type: String, trim: true },
    cancellationRequiresReview: { type: Boolean, default: false },
    // "passenger_no_show": the driver waited at pickup and the passenger never came; not held against the driver.
    cancellationCode: { type: String, enum: ["passenger_no_show", "driver_other", null], default: null },
    // A passenger can book one driver they know (searched by name, plate or phone): only that driver gets the request.
    requestedDriverId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    requestedDriverDeclinedAt: { type: Date },
    // The passenger never confirmed the end of the trip, so the driver finished it after waiting.
    finishedWithoutPassengerConfirmation: { type: Boolean, default: false },
    // A MoMo or wallet payment failed or never came, and the driver collected cash instead.
    switchedToCashAt: { type: Date },
    heldAmount: { type: Number, default: 0, min: 0 },
    supportCaseId: { type: mongoose.Schema.Types.ObjectId, ref: "SupportCase" },

    // ── Timestamps ─────────────────────────────────────────────────────
    requestedAt: { type: Date },
    matchedAt: { type: Date },
    acceptedAt: { type: Date },
    arrivedAt: { type: Date },
    approachAlertSentAt: { type: Date },
    // The passenger's live position while the driver is on the way (shared only with the assigned driver).
    passengerLocation: {
        latitude: { type: Number },
        longitude: { type: Number },
        at: { type: Date },
    },
    startedAt: { type: Date },
    startRequestedAt: { type: Date },
    startConfirmedAt: { type: Date },
    stopRequestedAt: { type: Date },
    stopConfirmedAt: { type: Date },
    fareClaimedAt: { type: Date },
    completedAt: { type: Date },
    cancelledAt: { type: Date },
    expiresAt: { type: Date },
    expiredAt: { type: Date },

    // ── Distance & Duration for legacy rides ───────────────────────────
    distance: { type: Number },
    createdAt: { type: Date, default: Date.now },
});

rideSchema.index({ driverId: 1, createdAt: -1 });
rideSchema.index({ passengerId: 1, createdAt: -1 });
rideSchema.index({ rideStatus: 1, createdAt: -1 });
rideSchema.index({ "pickup.latitude": 1, "pickup.longitude": 1 });
rideSchema.index({ shareToken: 1 }, { unique: true, sparse: true });
rideSchema.index({ rideStatus: 1, lastDispatchAt: 1 });
rideSchema.index({ notifiedDrivers: 1, rideStatus: 1 });
rideSchema.index({ driverId: 1, rideStatus: 1 });
rideSchema.index({ passengerId: 1, rideStatus: 1 });

const Ride = mongoose.model("Ride", rideSchema);

module.exports = Ride;
