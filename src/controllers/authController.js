const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const { createUser } = require("../services/authService");
const { getUserByUsername } = require("../services/authService");

function createAuthToken(user) {
    return jwt.sign(
        { id: user.id, username: user.username, role: user.role || "user" },
        process.env.JWT_SECRET || "Metacore@989/"
    );
}

// REGISTER
exports.register = async (req, res) => {
    try {
        const { username, email, password } = req.body;

        if (typeof username !== "string" || !username || typeof email !== "string" || !email || typeof password !== "string" || !password) {
            return res.status(400).json({ error: "All fields required" });
        }

        if (username.length < 3 || username.length > 18 || !/^[A-Za-z0-9,._-]+$/.test(username)) {
            return res.status(400).json({
                error: "Username must be 3–18 characters and may use letters, numbers, commas, periods, hyphens, and underscores only."
            });
        }

        const normalizedEmail = email.trim();
        if (Array.from(normalizedEmail).length > 48) {
            return res.status(400).json({ error: "Email must be 48 characters or fewer." });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
            return res.status(400).json({ error: "Please enter a valid email address." });
        }

        const passwordLength = Array.from(password).length;
        if (passwordLength < 4 || passwordLength > 28) {
            return res.status(400).json({ error: "Password must be between 4 and 28 characters." });
        }

        // hash password
        const hashedPassword = await bcrypt.hash(password, 10);

        const result = await createUser(username, normalizedEmail, hashedPassword);
        const token = createAuthToken({ id: result.insertId, username, role: "user" });

        res.status(201).json({ message: "User registered successfully", token });

    } catch (err) {
        if (err.code === "ER_DUP_ENTRY") {
            return res.status(409).json({ error: "That username or email is already registered." });
        }
        res.status(500).json({ error: err.message });
    }
};

// LOGIN
exports.login = async (req, res) => {
    try {
        const { username, password } = req.body;

        //const user = await getUserByEmail(email);
        const user = await getUserByUsername(username);

        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }

        // compare password
        const isMatch = await bcrypt.compare(password, user.password);

        if (!isMatch) {
            return res.status(401).json({ error: "Invalid password" });
        }

        // generate token
        /*
        const token = jwt.sign(
            { id: user.id, username: user.username },
            JWT_SECRET,
            { expiresIn: "1h" }
        );*/
        //Added admin role to token for future use in authorization
        const token = createAuthToken(user);

        res.json({ token });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};
