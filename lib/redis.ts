import { Redis } from '@upstash/redis';

/**
 * Singleton Redis client setup with Upstash Redis.
 * Supports graceful fallback to direct database operations if environment variables are missing.
 */

const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

const isRedisConfigured = Boolean(redisUrl && redisToken);

export const redis = isRedisConfigured
  ? new Redis({
      url: redisUrl!,
      token: redisToken!,
    })
  : null;

// In-memory fallback cache for development when Upstash credentials are not configured
const inMemoryCache = new Map<string, { value: unknown; expiresAt: number }>();

/**
 * Retrieves cached data by key.
 * 
 * @template T
 * @param {string} key Cache key
 * @returns {Promise<T | null>}
 */
export async function getCache<T>(key: string): Promise<T | null> {
  if (redis) {
    try {
      const data = await redis.get<T>(key);
      return data;
    } catch (err) {
      console.warn(`[Redis Cache Warning] Failed to get key "${key}":`, err);
      return null;
    }
  }

  // Fallback in-memory lookup
  const cached = inMemoryCache.get(key);
  if (cached) {
    if (Date.now() > cached.expiresAt) {
      inMemoryCache.delete(key);
      return null;
    }
    return cached.value as T;
  }

  return null;
}

/**
 * Stores data in cache with a Time-To-Live (TTL) in seconds.
 * 
 * @template T
 * @param {string} key Cache key
 * @param {T} data Data payload
 * @param {number} [ttlSeconds=3600] Expiry in seconds (default: 1 hour)
 */
export async function setCache<T>(key: string, data: T, ttlSeconds: number = 3600): Promise<void> {
  if (redis) {
    try {
      await redis.set(key, JSON.stringify(data), { ex: ttlSeconds });
      return;
    } catch (err) {
      console.warn(`[Redis Cache Warning] Failed to set key "${key}":`, err);
      return;
    }
  }

  // Fallback in-memory storage
  inMemoryCache.set(key, {
    value: data,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

/**
 * Deletes one or more keys from the cache.
 * 
 * @param {string | string[]} keys Key or array of keys to delete
 */
export async function deleteCache(keys: string | string[]): Promise<void> {
  const targetKeys = Array.isArray(keys) ? keys : [keys];
  if (targetKeys.length === 0) return;

  if (redis) {
    try {
      await redis.del(...targetKeys);
      return;
    } catch (err) {
      console.warn(`[Redis Cache Warning] Failed to delete keys:`, err);
      return;
    }
  }

  // Fallback in-memory deletion
  for (const key of targetKeys) {
    inMemoryCache.delete(key);
  }
}

/**
 * Invalidates cache keys matching a prefix.
 * 
 * @param {string} prefix Key prefix to purge
 */
export async function invalidatePrefix(prefix: string): Promise<void> {
  if (redis) {
    try {
      const keys = await redis.keys(`${prefix}*`);
      if (keys && keys.length > 0) {
        await redis.del(...keys);
      }
      return;
    } catch (err) {
      console.warn(`[Redis Cache Warning] Failed to invalidate prefix "${prefix}":`, err);
      return;
    }
  }

  // Fallback in-memory prefix deletion
  for (const key of inMemoryCache.keys()) {
    if (key.startsWith(prefix)) {
      inMemoryCache.delete(key);
    }
  }
}
