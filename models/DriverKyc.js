const mongoose = require("mongoose");

const driverKycSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true, index: true },
  nationalIdNumber: { type: String, trim: true, required: true },
  nationalIdFront: { type: String, required: true, trim: true },
  nationalIdBack: { type: String, required: true, trim: true },
  selfie: { type: String, required: true, trim: true },
  drivingLicenseNumber: { type: String, required: true, trim: true },
  drivingLicenseDocument: { type: String, required: true, trim: true },
  // Only "public" drivers (taxi car, moto taxi) must send a transport permit at sign-up.
  // Private car owners may add one later. Records from before this field count as public.
  driverCategory: { type: String, enum: ["private", "public"], default: "public" },
  transportPermitNumber: { type: String, trim: true },
  transportPermitDocument: { type: String, trim: true },
  insuranceDocument: { type: String, required: true, trim: true },
  vehicleRegistrationDocument: { type: String, required: true, trim: true },
  // Added later from the driver's home screen or settings; not needed for approval.
  technicalInspectionDocument: { type: String, trim: true },
  vocationalCardDocument: { type: String, trim: true },
  plateNumber: { type: String, required: true, trim: true },
  vehicleType: { type: String, enum: ["car", "moto"], required: true },
  powertrain: { type: String, enum: ["electric", "diesel", "petrol"], required: true },
  // Optional, shown to passengers who tap the vehicle on the map (e.g. "TVS Apache", "Toyota Corolla").
  vehicleName: { type: String, trim: true, maxlength: 60 },
  vehicleColor: { type: String, trim: true, maxlength: 30 },
  cooperativeName: { type: String, trim: true },
  drivingLicenseExpiresAt: Date,
  transportPermitExpiresAt: Date,
  insuranceExpiresAt: Date,
  vehicleRegistrationExpiresAt: Date,
  technicalInspectionExpiresAt: Date,
  vocationalCardExpiresAt: Date,
  documentReviews: [{ key: String, status: { type: String, enum: ['approved', 'correction', 'rejected'] }, reason: String, reviewedAt: Date }],
  fieldReviews: [{ key: String, status: { type: String, enum: ["approved", "correction"] }, reason: String, reviewedAt: Date, reviewedBy: {type:mongoose.Schema.Types.ObjectId,ref:"User"} }],
  status: { type: String, enum: ["draft", "submitted", "approved", "correction", "rejected"], default: "draft", index: true },
  remarks: { type: String, trim: true },
  submittedAt: Date,
  reviewedAt: Date,
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  // Per-field review notes from staff (key = KYC field name).
  fieldReviews: [{ key: { type: String, required: true }, status: { type: String, trim: true }, reason: { type: String, trim: true, maxlength: 500 }, _id: false }],
}, { timestamps: true });

driverKycSchema.virtual('hasExpiredRequiredDocument').get(function () {
  const now = Date.now();
  return [this.drivingLicenseExpiresAt, this.transportPermitExpiresAt, this.insuranceExpiresAt, this.vehicleRegistrationExpiresAt, this.technicalInspectionExpiresAt].some((date) => date && date.getTime() <= now);
});

module.exports = mongoose.model("DriverKyc", driverKycSchema);
