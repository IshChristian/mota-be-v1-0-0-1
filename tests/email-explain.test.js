const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { explainEmailProblem } = require(path.join(__dirname, "..", "services/emailService.js"));

test("blocked email ports on the host point staff to Gmail over HTTPS", () => {
    const text = explainEmailProblem([
        { route: "smtp smtp.gmail.com:587", code: "ETIMEDOUT", message: "Connection timeout" },
        { route: "smtp smtp.gmail.com:465", code: "ESOCKET", message: "connect ECONNREFUSED" },
    ]);
    assert.match(text, /cannot reach the email server/);
    assert.match(text, /GMAIL_REFRESH_TOKEN/);
});

test("a wrong Gmail password is named as such", () => {
    assert.match(explainEmailProblem([{ route: "smtp smtp.gmail.com:587", code: "EAUTH", message: "Invalid login" }]), /app password/);
});

test("a Gmail HTTPS refusal is passed on", () => {
    assert.match(explainEmailProblem([{ route: "gmail https", code: "", message: "Gmail sign-in refused (400 invalid_grant)." }]), /invalid_grant/);
});

test("nothing tried means nothing to explain", () => {
    assert.equal(explainEmailProblem([]), "");
});
