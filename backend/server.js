import 'dotenv/config'; // first: env must be loaded before any module reads it
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer } from 'http';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import { sanitizeInput } from './middleware/sanitize.js';
import dotenv from 'dotenv';
import connectDB from './config/database.js';
import { errorHandler } from './middleware/errorHandler.js';
import { rateLimiter } from './middleware/rateLimiter.js';
import { initSocket } from './config/socket.js';

// Import Routes from Modules
import authRoutes from './modules/auth/routes/auth.routes.js';
import userRoutes from './modules/user/routes/user.routes.js';
import reelRoutes from './modules/reel/routes/reel.routes.js';
import followRoutes from './modules/follow/routes/follow.routes.js';
import commentRoutes from './modules/comment/routes/comment.routes.js';
import messageRoutes from './modules/message/routes/message.routes.js';
import audioRoutes from './modules/audio/routes/audio.routes.js';
import notificationRoutes from './modules/notification/routes/notification.routes.js';
import problemReportRoutes from './modules/problemReport/problemReport.routes.js';
import supportRoutes from './modules/support/support.routes.js';
import staticPageRoutes from './modules/staticPage/staticPage.routes.js';
import adRoutes from './modules/ad/routes/ad.routes.js';
import liveRoutes from './modules/live/routes/live.routes.js';
import premiumRoutes from './modules/premium/routes/premium.routes.js';
import { expireAds } from './cron/ad_expiry.js';

// Import Admin Routes
import adminAuthRoutes from './modules/admin/routes/auth.routes.js';
import adminUsersRoutes from './modules/admin/routes/users.routes.js';
import adminContentRoutes from './modules/admin/routes/content.routes.js';
import adminAnalyticsRoutes from './modules/admin/routes/analytics.routes.js';
import adminAdminsRoutes from './modules/admin/routes/admins.routes.js';
import adminReportRoutes from './modules/admin/routes/report.routes.js';
import adminInterestRoutes from './modules/admin/routes/interest.routes.js';
import adminNotificationRoutes from './modules/admin/routes/notification.routes.js';

// Load environment variables
dotenv.config();

// Initialize Express app
const app = express();
app.set('trust proxy', 1); // Trust reverse proxy (Nginx, Cloudflare, PM2, etc.) for rate limiters
const server = createServer(app);
const PORT = process.env.PORT || 5000;

// Connect to MongoDB
connectDB();

// Initialize Socket.io
initSocket(server);

// Schedule cron: expire ads every hour. With REDIS_URL the single worker.js process owns it
// (otherwise every PM2 instance would run it).
if (!process.env.REDIS_URL) {
  expireAds(); // run immediately on startup
  setInterval(expireAds, 60 * 60 * 1000); // then every 1 hour
  console.log('⏰ Ad expiry cron scheduled (every 1 hour)');
}

// Multer temp files are left behind whenever a controller returns early (validation error, etc.).
// Sweep ./uploads hourly so the disk can't slowly fill up and take the server down.
const sweepUploads = () => {
  const dir = './uploads';
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  fs.promises.readdir(dir).then((names) => Promise.all(names.map(async (n) => {
    const p = path.join(dir, n);
    const st = await fs.promises.stat(p);
    if (st.isFile() && st.mtimeMs < cutoff) await fs.promises.unlink(p);
  }))).catch(() => {});
};
setInterval(sweepUploads, 60 * 60 * 1000);

// Middleware
app.use(helmet()); // Security headers
// CORS Configuration
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:5003',
  'http://localhost:3000',
  'https://jhumroo.in',
  'https://www.jhumroo.in',
  process.env.CLIENT_URL
].filter(origin => origin); // Remove undefined/null

app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps or curl requests)
    if (!origin) return callback(null, true);
    
    const isDevelopment = process.env.NODE_ENV === 'development';
    const isLocalIp = /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)(:\d+)?$/.test(origin);
    
    if (
      allowedOrigins.indexOf(origin) !== -1 || 
      allowedOrigins.includes(origin) ||
      (isDevelopment && isLocalIp)
    ) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));
app.use(compression()); // Compress responses
app.use(express.json({ limit: '2mb' })); // Parse JSON bodies
app.use(express.urlencoded({ extended: true, limit: '2mb' })); // Parse URL-encoded bodies
app.use(cookieParser()); // Parse cookies
app.use(sanitizeInput); // Strip `$` operator keys from body/query (NoSQL injection)
if (process.env.NODE_ENV === 'development') app.use(morgan('dev')); // Logging (off in prod: per-request stdout is costly)

// Rate limiting
app.use('/api/', rateLimiter);

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Server is running',
    timestamp: new Date().toISOString()
  });
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/reels', reelRoutes);
app.use('/api/follows', followRoutes);
app.use('/api', commentRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/audios', audioRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/problem-reports', problemReportRoutes);
app.use('/api/support-requests', supportRoutes);
app.use('/api/static-pages', staticPageRoutes);
app.use('/api/interests', adminInterestRoutes);
app.use('/api/ads', adRoutes);
app.use('/api/live', liveRoutes);
app.use('/api/premium', premiumRoutes);

// Admin API Routes
app.use('/api/admin/auth', adminAuthRoutes);
app.use('/api/admin/users', adminUsersRoutes);
app.use('/api/admin/content', adminContentRoutes);
app.use('/api/admin/analytics', adminAnalyticsRoutes);
app.use('/api/admin/admins', adminAdminsRoutes);
app.use('/api/admin/reports', adminReportRoutes);
app.use('/api/admin/problem-reports', problemReportRoutes);
app.use('/api/admin/support-requests', supportRoutes);
app.use('/api/admin/static-pages', staticPageRoutes);
app.use('/api/admin/interests', adminInterestRoutes);
app.use('/api/admin/notifications', adminNotificationRoutes);

// 404 handler
app.use('*', (req, res) => {
  res.status(404).json({
    success: false,
    message: 'Route not found'
  });
});

// Error handler (should be last)
app.use(errorHandler);

// Outlive nginx's upstream keepalive, else nginx reuses a socket Node just closed → random 502s under load.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

// Start server
server.listen(PORT, () => {
  console.log(`Server running in ${process.env.NODE_ENV} mode on port ${PORT}`);
  console.log('Socket.io ready for real-time messaging');
});

// Handle unhandled promise rejections
// A failed background promise (push notification, stats sync, etc.) must not kill every user's
// connection — log it and keep serving. (Node would otherwise crash the process by default.)
process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err);
});
