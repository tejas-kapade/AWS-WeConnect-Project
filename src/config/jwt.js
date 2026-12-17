const jwt = require("jsonwebtoken");

const secret = process.env.JWT_SECRET;
const expiresIn = process.env.JWT_EXPIRES_IN;

if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("JWT_SECRET must be set to at least 32 bytes in the environment.");
}

if (!expiresIn) {
    throw new Error("JWT_EXPIRES_IN must be set in the environment.");
}

try {
    jwt.sign({ configurationCheck: true }, secret, { expiresIn });
} catch (error) {
    throw new Error(`JWT_EXPIRES_IN is invalid: ${error.message}`);
}

module.exports = { secret, expiresIn };
