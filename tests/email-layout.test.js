const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const L = require(path.join(__dirname, "..", "services/emailLayout.js"));
const { renderEmail, TEMPLATES } = require(path.join(__dirname, "..", "services/emailTemplates.js"));

test("branded emails carry both logos and the footer as embedded images", () => {
    const html = L.wrapFragment("<p>Your fine was approved.</p>", "Fine approved");
    for (const cid of ["mota-logo", "tian-logo", "mota-footer"]) assert.ok(html.includes(`cid:${cid}`), cid);
    const files = L.brandAttachments(html);
    assert.deepEqual(files.map((f) => f.cid).sort(), ["mota-footer", "mota-logo", "tian-logo"]);
    assert.ok(files.every((f) => f.content.length > 1000 && f.contentDisposition === "inline"));
    assert.ok(!/Move with MOTA/i.test(html));
});

test("text is escaped and the admin preview gets data: images", () => {
    const { html } = renderEmail({ ...TEMPLATES.find((t) => t.id === "custom"), subject: "Hi", heading: "<b>x</b>", body: "Hi {{firstName}}" }, { firstName: "<script>" });
    assert.ok(!html.includes("<script>") && html.includes("&lt;script&gt;"));
    const preview = L.forBrowser(html);
    assert.ok(!preview.includes("cid:") && preview.includes("data:image/png;base64,"));
});

test("emails without the layout need no images", () => {
    assert.deepEqual(L.brandAttachments("<p>plain</p>"), []);
});
