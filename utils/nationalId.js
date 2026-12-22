// A Rwandan national ID number is 16 digits. People type it with spaces, so those are removed.
const cleanNationalId = (value) => {
    if (value === undefined || value === null) return null;
    const digits = String(value).replace(/[\s-]/g, "");
    return digits || null;
};
const isValidNationalId = (digits) => /^\d{16}$/.test(String(digits || ""));
const NATIONAL_ID_MESSAGE = "Enter the 16 digits of your national ID number.";

module.exports = { cleanNationalId, isValidNationalId, NATIONAL_ID_MESSAGE };
