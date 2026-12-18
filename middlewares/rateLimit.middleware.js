const ApiResponse = require('../utils/api.response');

/**
 * Self-contained sliding-window Express rate limiter for authentication & OTP endpoints.
 * Protects against password brute-forcing, 6-digit OTP guessing, and email quota bombing
 * without requiring any external Redis or third-party dependencies.
 */

function extractClientIp(req) {
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req?.ip || req?.socket?.remoteAddress || 'unknown';
}

function extractNormalizedIdentifier(req) {
  const body = req.body || {};
  const raw =
    body.email ||
    body.admin_email ||
    body.adminEmail ||
    body.identifier ||
    body.login ||
    body.admission_number ||
    body.student_id ||
    body.teacher_id ||
    '';
  return String(raw).trim().toLowerCase();
}

/**
 * Create a rate-limiting Express middleware instance.
 *
 * @param {object} options
 * @param {string} options.name - Identifier for logging/debugging
 * @param {number} options.windowMs - Rolling window duration in milliseconds
 * @param {number} options.max - Maximum requests allowed within the window
 * @param {boolean} [options.includeIdentifier=true] - Scope bucket to IP + login identifier
 * @param {string} [options.message] - Error message returned on HTTP 429
 */
function createRateLimiter({
  name = 'auth',
  windowMs = 15 * 60 * 1000,
  max = 15,
  includeIdentifier = true,
  message = 'Too many attempts. Please wait a few minutes and try again.',
} = {}) {
  // bucketKey -> number[] (timestamps in ms within the active window)
  const buckets = new Map();

  // Periodically evict stale buckets so memory remains bounded indefinitely
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of buckets.entries()) {
      const recent = timestamps.filter((ts) => ts > cutoff);
      if (recent.length === 0) {
        buckets.delete(key);
      } else {
        buckets.set(key, recent);
      }
    }
  }, Math.min(windowMs, 5 * 60 * 1000));

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  return function rateLimitMiddleware(req, res, next) {
    const ip = extractClientIp(req);
    const ident = includeIdentifier ? extractNormalizedIdentifier(req) : '';
    const bucketKey = ident ? `${name}:${ip}:${ident}` : `${name}:${ip}`;

    const now = Date.now();
    const cutoff = now - windowMs;
    const history = (buckets.get(bucketKey) || []).filter((ts) => ts > cutoff);

    if (history.length >= max) {
      const oldestTs = history[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', '0');

      return ApiResponse.error(res, message, { retryAfterSeconds: retryAfterSec }, 429);
    }

    history.push(now);
    buckets.set(bucketKey, history);

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - history.length)));

    return next();
  };
}

// Pre-configured limiters for authentication flows
const authLoginLimiter = createRateLimiter({
  name: 'login',
  windowMs: 15 * 60 * 1000,
  max: 12,
  includeIdentifier: true,
  message: 'Too many sign-in attempts. Please wait 15 minutes before trying again.',
});

const otpRequestLimiter = createRateLimiter({
  name: 'otp_request',
  windowMs: 15 * 60 * 1000,
  max: 6,
  includeIdentifier: true,
  message: 'Too many OTP requests. Please wait a few minutes before requesting another code.',
});

const otpVerifyLimiter = createRateLimiter({
  name: 'otp_verify',
  windowMs: 15 * 60 * 1000,
  max: 10,
  includeIdentifier: true,
  message: 'Too many OTP verification attempts. Please request a fresh code after waiting.',
});

const refreshTokenLimiter = createRateLimiter({
  name: 'refresh_token',
  windowMs: 15 * 60 * 1000,
  max: 40,
  includeIdentifier: false,
  message: 'Too many session refresh requests. Please wait a moment and try again.',
});

module.exports = {
  createRateLimiter,
  authLoginLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
  refreshTokenLimiter,
};
