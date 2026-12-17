const { sendMessage, getMessages } = require("../services/messageService");
const { consumeMessageAllowance } = require("../services/messageRateLimiter");
const { getPoolAccess } = require("../services/poolService");

function isValidPoolId(poolId) {
    const normalized = String(poolId);
    return (typeof poolId === "number" || typeof poolId === "string") &&
        /^[1-9]\d*$/.test(normalized) && Number.isSafeInteger(Number(normalized));
}

exports.sendMessage = async (req, res) => {
    try {
        const { poolId, message } = req.body;
        const senderId = req.user.id;

        if (!isValidPoolId(poolId) || typeof message !== "string" || !message.trim()) {
            return res.status(400).json({ error: "poolId and message required" });
        }

        const access = await getPoolAccess(senderId, poolId);
        if (!access.exists || !access.isMember) {
            return res.status(404).json({ error: "Pool not found or you are not a member." });
        }

        const rateLimit = await consumeMessageAllowance(senderId);
        if (!rateLimit.allowed) {
            res.set("Retry-After", String(Math.ceil(rateLimit.retryAfterMs / 1000)));
            return res.status(429).json({
                code: "RATE_LIMITED",
                error: "Message limit reached. You can send up to 5 messages every 5 seconds.",
                retryAfterMs: rateLimit.retryAfterMs
            });
        }

        const savedMessage = await sendMessage(poolId, senderId, req.user.username, message);

        res.json({ message: "Message sent", item: savedMessage });

    } catch (err) {
        if (err.code === "RATE_LIMITER_UNAVAILABLE") {
            return res.status(503).json({ error: err.message });
        }
        res.status(500).json({ error: err.message });
    }
};

exports.getMessages = async (req, res) => {
    try {
        const poolId = req.params.poolId;
        if (!isValidPoolId(poolId)) {
            return res.status(400).json({ error: "Invalid pool ID." });
        }

        const access = await getPoolAccess(req.user.id, poolId);
        if (!access.exists || !access.isMember) {
            return res.status(404).json({ error: "Pool not found or you are not a member." });
        }

        const page = await getMessages(poolId, req.query.before);
        res.json(page);

    } catch (err) {
        if (err.code === "INVALID_MESSAGE_CURSOR") {
            return res.status(400).json({ error: err.message });
        }
        res.status(500).json({ error: err.message });
    }
};
