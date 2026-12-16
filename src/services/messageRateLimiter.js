const { randomUUID } = require("crypto");

const MESSAGE_LIMIT = 5;
const WINDOW_MS = 5000;
const localAttempts = new Map();
let redisClient = null;
let lastLocalCleanup = 0;

const consumeRedisWindowScript = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - windowMs)
local count = redis.call('ZCARD', key)

if count >= limit then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    local retryAfterMs = math.max(1, tonumber(oldest[2]) + windowMs - now)
    return {0, retryAfterMs}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, windowMs)
return {1, 0}
`;

function setRedisClient(client) {
    redisClient = client;
}

function consumeLocalWindow(userId, now) {
    if (now - lastLocalCleanup >= 60_000) {
        lastLocalCleanup = now;
        for (const [attemptUserId, timestamps] of localAttempts) {
            if (timestamps.every((timestamp) => timestamp <= now - WINDOW_MS)) {
                localAttempts.delete(attemptUserId);
            }
        }
    }

    const key = String(userId);
    const recentAttempts = (localAttempts.get(key) || [])
        .filter((timestamp) => timestamp > now - WINDOW_MS);

    if (recentAttempts.length >= MESSAGE_LIMIT) {
        return {
            allowed: false,
            retryAfterMs: Math.max(1, recentAttempts[0] + WINDOW_MS - now)
        };
    }

    recentAttempts.push(now);
    localAttempts.set(key, recentAttempts);

    return { allowed: true, retryAfterMs: 0 };
}

async function consumeMessageAllowance(userId) {
    const now = Date.now();

    if (!redisClient) {
        return consumeLocalWindow(userId, now);
    }

    if (!redisClient.isReady) {
        const error = new Error("Message rate limiter is temporarily unavailable.");
        error.code = "RATE_LIMITER_UNAVAILABLE";
        throw error;
    }

    const result = await redisClient.eval(consumeRedisWindowScript, {
        keys: [`weconnect:message-rate:${String(userId)}`],
        arguments: [String(now), String(WINDOW_MS), String(MESSAGE_LIMIT), randomUUID()]
    });

    return {
        allowed: Number(result[0]) === 1,
        retryAfterMs: Number(result[1]) || 0
    };
}

module.exports = {
    MESSAGE_LIMIT,
    WINDOW_MS,
    consumeMessageAllowance,
    setRedisClient
};
