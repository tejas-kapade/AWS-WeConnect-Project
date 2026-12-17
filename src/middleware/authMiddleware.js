const jwt = require("jsonwebtoken");
const { secret } = require("../config/jwt");

module.exports = (req, res, next) => {
    try {
        const authHeader = req.headers.authorization || "";
        const match = authHeader.match(/^Bearer\s+([^\s]+)$/i);

        if (!match) {
            return res.status(401).json({ error: "No token provided" });
        }

        const decoded = jwt.verify(match[1], secret);

        req.user = decoded; // 👈 IMPORTANT

        next();

    } catch (err) {
        return res.status(401).json({ error: "Invalid token" });
    }
};
