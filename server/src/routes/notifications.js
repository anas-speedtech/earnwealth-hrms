const express = require('express');
const { authenticate } = require('../middleware/auth');
const { NotificationService } = require('../services/notification.service');

const router = express.Router();

router.get('/notifications', authenticate, async (req, res, next) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 30;
    const data = await NotificationService.listForUser(req.user.id, limit);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.post('/notifications/read-all', authenticate, async (req, res, next) => {
  try {
    const data = await NotificationService.markAllRead(req.user.id);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.post('/notifications/:id/read', authenticate, async (req, res, next) => {
  try {
    const data = await NotificationService.markRead(req.user.id, req.params.id);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
