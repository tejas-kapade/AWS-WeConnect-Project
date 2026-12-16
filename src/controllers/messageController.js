const { sendMessage, getMessages } = require("../services/messageService");
const { consumeMessageAllowance } = require("../services/messageRateLimiter");

exports.sendMessage = async (req, res) => {
    try {
        const { poolId, message } = req.body;
        const senderId = req.user.id;

        if (!poolId || typeof message !== "string" || !message.trim()) {
            return res.status(400).json({ error: "poolId and message required" });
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

        const page = await getMessages(poolId, req.query.before);
        res.json(page);

    } catch (err) {
        if (err.code === "INVALID_MESSAGE_CURSOR") {
            return res.status(400).json({ error: err.message });
        }
        res.status(500).json({ error: err.message });
    }
};
