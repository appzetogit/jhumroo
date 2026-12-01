import User from '../../../models/User.model.js';
import PendingSignup from '../../../models/PendingSignup.model.js';
import jwt from 'jsonwebtoken';
import { asyncHandler } from '../../../middleware/errorHandler.js';
import { sendTokenResponse } from '../../../middleware/auth.js';
import { sendOTPSMS } from '../../../utils/smsService.js';
import { isAdult } from '../../../utils/age.js';

/**
 * @desc    Send OTP to phone number
 * @route   POST /api/auth/send-otp
 * @access  Public
 */
export const sendOTP = asyncHandler(async (req, res) => {
  const { phoneNumber, countryCode = '+91', mode = 'signup' } = req.body; // Default to India +91

  // Validate phone number
  if (!phoneNumber || phoneNumber.length < 10) {
    return res.status(400).json({
      success: false,
      message: 'Invalid phone number'
    });
  }

  // PRPSMS is India-only and sends the LAST 10 digits, so a foreign number would text a stranger's Indian number.
  // ponytail: India-only until an international SMS provider is added; then also make phone uniqueness countryCode+number.
  const smsCodes = (process.env.OTP_COUNTRY_CODES || '+91').split(',').map((c) => c.trim());
  if (!smsCodes.includes(countryCode)) {
    return res.status(400).json({
      success: false,
      message: `Login with ${countryCode} numbers is coming soon. For now please use an Indian (+91) number.`
    });
  }

  // Existing account, or a pending signup: a new number gets no User row until complete-profile.
  let user = await User.findOne({ phoneNumber });
  if (!user) {
    user = (await PendingSignup.findOne({ phoneNumber })) || new PendingSignup({ phoneNumber });
    user.countryCode = countryCode;
    user.createdAt = new Date(); // restart the 1h TTL on every resend
  }

  // Per-number cooldown: one OTP per 30s, whatever IP asks (stops SMS-bombing a victim).
  if (user.otp?.expiresAt) {
    const issuedAt = user.otp.expiresAt.getTime() - parseInt(process.env.OTP_EXPIRY_MINUTES || 10) * 60 * 1000;
    if (Date.now() - issuedAt < 30 * 1000) {
      return res.status(429).json({ success: false, message: 'Please wait 30 seconds before requesting another OTP' });
    }
  }

  // Generate OTP
  const otp = user.generateOTP();
  await user.save({ validateBeforeSave: false });

  // Whitelisted test numbers log in with TEST_OTP_CODE (see User.verifyOTP), so no SMS is needed.
  const testNumbers = (process.env.TEST_OTP_NUMBERS || '').split(',').map((n) => n.trim());
  if (testNumbers.includes(phoneNumber)) {
    return res.status(200).json({ success: true, message: 'OTP sent successfully' });
  }

  // Send OTP via SMS service
  try {
    const smsResult = await sendOTPSMS(phoneNumber, otp, countryCode);

    res.status(200).json({
      success: true,
      message: smsResult.message || 'OTP sent successfully'
    });
  } catch (error) {
    // Clear OTP if SMS sending fails
    user.clearOTP();
    await user.save({ validateBeforeSave: false });
    
    console.error('Failed to send OTP:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to send OTP. Please try again.'
    });
  }
});

/**
 * @desc    Verify OTP and login/register
 * @route   POST /api/auth/verify-otp
 * @access  Public
 */
export const verifyOTP = asyncHandler(async (req, res) => {
  const { phoneNumber, otp, fcmTokenMobile, fcmToken, token, platform } = req.body;

  const user = await User.findOne({ phoneNumber });
  const pending = user ? null : await PendingSignup.findOne({ phoneNumber });

  if (!user && !pending) {
    return res.status(404).json({
      success: false,
      message: 'User not found'
    });
  }

  // Verify OTP
  const holder = user || pending;
  if (!holder.verifyOTP(otp)) {
    await holder.save({ validateBeforeSave: false }); // persist the failed-attempt count
    return res.status(400).json({
      success: false,
      message: 'Invalid or expired OTP'
    });
  }

  // New number: nothing in users yet. Hand back a short-lived signup token; complete-profile creates the user.
  if (pending) {
    await pending.deleteOne();
    const signupToken = jwt.sign(
      { type: 'signup', phoneNumber, countryCode: pending.countryCode, fcmTokenMobile, fcmToken, token, platform },
      process.env.JWT_SECRET,
      { expiresIn: '30m' }
    );
    return res.status(200).json({
      success: true,
      message: 'OTP verified',
      isNewUser: true,
      signupToken,
      user: { phoneNumber, countryCode: pending.countryCode, isProfileCompleted: false }
    });
  }

  applyFcmTokens(user, req.body);

  // Clear OTP and update last login
  user.clearOTP();
  user.lastLoginAt = new Date();
  if (!user.isActive) {
    user.isActive = true; // Reactivate account if it was deactivated/soft-deleted
  }
  await user.save({ validateBeforeSave: false });

  // Send token response
  await sendTokenResponse(user, 200, res, 'Login successful');
});

// Store FCM tokens if provided — clear stale tokens in the other field to prevent dual-push
const applyFcmTokens = (user, { fcmTokenMobile, fcmToken, token, platform }) => {
  if (fcmTokenMobile) {
    if (user.fcmToken && user.fcmToken !== fcmTokenMobile) user.fcmToken = '';
    user.fcmTokenMobile = fcmTokenMobile;
  }
  if (fcmToken) {
    if (user.fcmTokenMobile && user.fcmTokenMobile !== fcmToken) user.fcmTokenMobile = '';
    user.fcmToken = fcmToken;
  }

  if (token) {
    if (platform === 'app' || platform === 'mobile') {
      if (user.fcmToken && user.fcmToken !== token) user.fcmToken = '';
      user.fcmTokenMobile = token;
    } else {
      if (user.fcmTokenMobile && user.fcmTokenMobile !== token) user.fcmTokenMobile = '';
      user.fcmToken = token;
    }
  }
};

/**
 * @desc    Refresh Token
 * @route   POST /api/auth/refresh-token
 * @access  Public
 */
export const refreshToken = asyncHandler(async (req, res) => {
  const token = req.cookies.refreshToken || req.body.refreshToken || req.headers['x-refresh-token'];

  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Refresh token not found'
    });
  }

  // Find user with this refresh token (either in singular field or in array)
  const user = await User.findOne({
    $or: [
      { refreshToken: token },
      { 'refreshTokens.token': token }
    ]
  });

  if (!user) {
    return res.status(401).json({
      success: false,
      message: 'Invalid refresh token'
    });
  }

  // Verify token
  try {
    jwt.verify(token, process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET);
    
    // Check database-level expiration for multi-session tokens
    if (user.refreshTokens && user.refreshTokens.length > 0) {
      const tokenRecord = user.refreshTokens.find(t => t.token === token);
      if (tokenRecord) {
        // If grace period exists and is expired, return 401
        if (tokenRecord.graceExpiresAt && tokenRecord.graceExpiresAt < new Date()) {
          return res.status(401).json({
            success: false,
            message: 'Refresh token grace period expired'
          });
        }
        // If normal expiration is passed (and no active grace period), return 401
        if (!tokenRecord.graceExpiresAt && tokenRecord.expiresAt < new Date()) {
          return res.status(401).json({
            success: false,
            message: 'Refresh token expired'
          });
        }
      }
    }

    // Set grace period (e.g. 1 minute) on the old token instead of deleting it immediately,
    // to prevent concurrent request race conditions from failing
    if (user.refreshTokens) {
      user.refreshTokens = user.refreshTokens.map(t => {
        if (t.token === token && !t.graceExpiresAt) {
          t.graceExpiresAt = new Date(Date.now() + 60 * 1000); // 1-minute grace period
        }
        return t;
      });
    }

    // Issue new tokens (this will append the new token and save the user)
    await sendTokenResponse(user, 200, res, 'Token refreshed');
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Refresh token expired or invalid'
    });
  }
});

/**
 * @desc    Complete user profile after OTP verification
 * @route   POST /api/auth/complete-profile
 * @access  Private
 */
export const completeProfile = asyncHandler(async (req, res) => {
  const { username, fullName, email, country, state, district, dateOfBirth } = req.body;

  // Validate Full Name format
  if (fullName !== undefined) {
    const cleanFullName = fullName.trim();
    const nameRegex = /^[a-zA-Z.\-']{2,}(?:\s+[a-zA-Z.\-']+)*$/;
    if (!cleanFullName || !nameRegex.test(cleanFullName)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid full name (letters and spaces only, min 2 characters)'
      });
    }
  }

  // Validate Email format
  if (email !== undefined && email !== '') {
    const cleanEmail = email.trim();
    if (cleanEmail) {
      const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.(com|co|in|net|org|edu|gov|mil|info|biz)$/i;
      if (!emailRegex.test(cleanEmail)) {
        return res.status(400).json({
          success: false,
          message: 'Please provide a valid email address (e.g. name@domain.com)'
        });
      }
      const domain = cleanEmail.split('@')[1].toLowerCase();
      const typos = {
        'gamil.com': 'gmail.com',
        'gamil.co': 'gmail.com',
        'yaho.com': 'yahoo.com',
        'hotmal.com': 'hotmail.com'
      };
      if (typos[domain]) {
        return res.status(400).json({
          success: false,
          message: `Did you mean ${typos[domain]}?`
        });
      }
    }
  }

  // Validate Username format and check if already taken
  if (username) {
    const cleanUsername = username.trim().toLowerCase();
    if (cleanUsername.length < 3) {
      return res.status(400).json({
        success: false,
        message: 'Username must be at least 3 characters'
      });
    }
    if (!/^[a-z0-9._]+$/.test(cleanUsername)) {
      return res.status(400).json({
        success: false,
        message: 'Username can only contain lowercase letters, numbers, dots, and underscores'
      });
    }
    if (!/[0-9._]/.test(cleanUsername)) {
      return res.status(400).json({
        success: false,
        message: 'Username must contain at least one number or special character (e.g. . or _)'
      });
    }
    const existingUser = await User.findOne({ 
      username: cleanUsername,
      _id: { $ne: req.user._id }
    });

    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'Username already taken'
      });
    }
    req.user.username = cleanUsername;
  }

  // Validate State (mandatory)
  if (!state || state.trim() === '') {
    return res.status(400).json({
      success: false,
      message: 'State is a mandatory field'
    });
  }

  // 18+ only. New users must give a birthday; existing ones already have one stored.
  if (dateOfBirth) {
    if (!isAdult(dateOfBirth)) {
      return res.status(400).json({ success: false, message: 'You must be 18 or older to use Jhumroo' });
    }
  } else if (!req.user.dateOfBirth) {
    return res.status(400).json({ success: false, message: 'Please enter your birthday' });
  }

  // Update user profile fields
  if (fullName !== undefined) req.user.fullName = fullName.trim();
  if (email !== undefined) req.user.email = email ? email.trim() : '';
  // Location drives ad targeting. District is optional here so older app builds (no district field) still sign up.
  if (country) req.user.country = String(country).trim();
  if (state) req.user.state = String(state).trim();
  if (district) req.user.district = String(district).trim();
  if (dateOfBirth) req.user.dateOfBirth = dateOfBirth;

  // New signup: this is the first time the user is written to the database.
  if (req.signup) {
    if (await User.exists({ phoneNumber: req.user.phoneNumber })) {
      return res.status(409).json({ success: false, message: 'An account with this number already exists. Please log in.' });
    }
    applyFcmTokens(req.user, req.signup);
    req.user.lastLoginAt = new Date();
    await req.user.validate();
    return sendTokenResponse(req.user, 201, res, 'Signup successful');
  }

  await req.user.save();

  res.status(200).json({
    success: true,
    message: 'Profile completed successfully',
    user: req.user
  });
});

/**
 * @desc    Get current user
 * @route   GET /api/auth/me
 * @access  Private
 */
export const getMe = asyncHandler(async (req, res) => {
  res.status(200).json({
    success: true,
    user: req.user
  });
});

/**
 * @desc    Logout user
 * @route   POST /api/auth/logout
 * @access  Private
 */
export const logout = asyncHandler(async (req, res) => {
  const token = req.cookies?.refreshToken || req.body?.refreshToken || req.headers?.['x-refresh-token'];

  // Clear refresh token in database if user is present
  if (req.user) {
    if (token) {
      if (req.user.refreshTokens) {
        req.user.refreshTokens = req.user.refreshTokens.filter(t => t.token !== token);
      }
    } else {
      req.user.refreshTokens = [];
    }
    req.user.refreshToken = undefined;
    req.user.fcmToken = undefined;
    req.user.fcmTokenMobile = undefined;
    await req.user.save({ validateBeforeSave: false }).catch(() => {});
  }

  // Clear refresh token cookie
  res.cookie('refreshToken', 'none', {
    expires: new Date(Date.now() + 10 * 1000),
    httpOnly: true
  });

  res.status(200).json({
    success: true,
    message: 'Logged out successfully'
  });
});

/**
 * @desc    Check username availability
 * @route   GET /api/auth/check-username/:username
 * @access  Public
 */
export const checkUsername = asyncHandler(async (req, res) => {
  const { username } = req.params;

  const user = await User.findOne({ username: username.toLowerCase() });

  res.status(200).json({
    success: true,
    available: !user
  });
});
/**
 * @desc    Update user interests
 * @route   POST /api/auth/interests
 * @access  Private
 */
export const updateInterests = asyncHandler(async (req, res) => {
  const { interests } = req.body;

  if (!interests || !Array.isArray(interests)) {
    return res.status(400).json({
      success: false,
      message: 'Please provide an array of interests'
    });
  }

  req.user.interests = interests;
  req.user.isOnboarded = true;
  await req.user.save();

  res.status(200).json({
    success: true,
    message: 'Interests updated successfully',
    user: req.user
  });
});
