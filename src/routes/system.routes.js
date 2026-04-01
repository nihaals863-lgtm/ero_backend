const express = require('express');
const { getSystemStatus } = require('../controllers/system.controller');
const { protect, restrictTo } = require('../middleware/auth.middleware');

const router = express.Router();

router.use(protect);

// Allow access only for authorized roles
router.get('/status', restrictTo('SUPER_ADMIN'), getSystemStatus);

module.exports = router;
