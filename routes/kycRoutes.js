const router = require("express").Router();
const { protectOnboarding } = require("../middleware/authMiddleware");
const controller = require("../controllers/kycController");

router.use(protectOnboarding);
router.get("/me", controller.getMine);
router.put("/me", controller.submitMine);
router.patch("/me/draft", controller.saveDraft);
router.patch("/me/extra", controller.updateExtras);

module.exports = router;
