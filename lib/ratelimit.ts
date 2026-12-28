import { Ratelimit } from '@upstash/ratelimit';
import { redis } from './redis';

/**
 * Upstash Rate Limiter instance for protecting API routes and Server Actions against abuse.
 */
export const uploadRatelimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(10, '1 h'), // 10 uploads per hour
      analytics: true,
      prefix: 'ratelimit:upload',
    })
  : null;

export const aiQueryRatelimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(20, '1 m'), // 20 questions per minute
      analytics: true,
      prefix: 'ratelimit:ai_query',
    })
  : null;

// Fallback sliding window counter for local development when Redis credentials are not present
const localHitTracker = new Map<string, { count: number; resetAt: number }>();

/**
 * Checks rate limit for a given identifier (e.g., userId or IP address).
 * 
 * @param {('upload' | 'ai_query')} limitType Type of limit to check
 * @param {string} identifier User ID or IP address
 * @returns {Promise<{ success: boolean; limit: number; remaining: number; reset: number }>}
 */
export async function checkRateLimit(
  limitType: 'upload' | 'ai_query',
  identifier: string
): Promise<{ success: boolean; limit: number; remaining: number; reset: number }> {
  const limiter = limitType === 'upload' ? uploadRatelimit : aiQueryRatelimit;

  if (limiter) {
    try {
      const result = await limiter.limit(identifier);
      return {
        success: result.success,
        limit: result.limit,
        remaining: result.remaining,
        reset: result.reset,
      };
    } catch (err) {
      console.warn(`[RateLimit Warning] Failed to enforce Upstash rate limit:`, err);
      // Fall through to allow request in case of Redis connection failure
      return { success: true, limit: 100, remaining: 100, reset: Date.now() + 60000 };
    }
  }

  // Fallback in-memory rate limiting logic
  const now = Date.now();
  const maxHits = limitType === 'upload' ? 10 : 20;
  const windowMs = limitType === 'upload' ? 3600 * 1000 : 60 * 1000;
  const key = `${limitType}:${identifier}`;

  const entry = localHitTracker.get(key);
  if (!entry || now > entry.resetAt) {
    localHitTracker.set(key, { count: 1, resetAt: now + windowMs });
    return { success: true, limit: maxHits, remaining: maxHits - 1, reset: now + windowMs };
  }

  if (entry.count >= maxHits) {
    return { success: false, limit: maxHits, remaining: 0, reset: entry.resetAt };
  }

  entry.count += 1;
  return { success: true, limit: maxHits, remaining: maxHits - entry.count, reset: entry.resetAt };
}
