import express from 'express';
import { 
  createSupportRequest, 
  getAllSupportRequests, 
  updateSupportRequestStatus,
  getMySupportRequests
} from './support.controller.js';
import { protect } from '../../middleware/auth.js';
import { protectAdmin } from '../../middleware/adminAuth.js';
import { supportFormRateLimiter } from '../../middleware/rateLimiter.js';

const router = express.Router();

// Website support form (no login)
router.post('/public', supportFormRateLimiter, createSupportRequest);

// User routes
router.post('/', protect, createSupportRequest);
router.get('/me', protect, getMySupportRequests);

// Admin routes
router.get('/all', protectAdmin, getAllSupportRequests);
router.patch('/:id/status', protectAdmin, updateSupportRequestStatus);

export default router;
