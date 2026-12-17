require("dotenv").config();

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");
const db = require("./config/db");
const { getPoolAccess } = require("./services/poolService");

const { sendMessage } = require("./services/messageService");
const {
    consumeMessageAllowance,
    setRedisClient: setMessageRateLimitRedisClient
} = require("./services/messageRateLimiter");

//const { connectDB } = require("./config/db");

const jwt = require("jsonwebtoken");
const { secret: JWT_SECRET } = require("./config/jwt");
const PORT = Number(process.env.PORT);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error("PORT must be set to a valid TCP port in the environment.");
}
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS);
if (!Number.isInteger(SHUTDOWN_TIMEOUT_MS) || SHUTDOWN_TIMEOUT_MS < 1000) {
    throw new Error("SHUTDOWN_TIMEOUT_MS must be at least 1000 milliseconds.");
}

const redisClients = [];
let shutdownStarted = false;

function isValidPoolId(poolId) {
    const normalized = String(poolId || "");
    return /^[1-9]\d*$/.test(normalized) && Number.isSafeInteger(Number(normalized));
}

function socketTokenIsValid(socket) {
    return Number.isSafeInteger(socket.user?.exp) &&
        socket.user.exp > Math.floor(Date.now() / 1000);
}

function scheduleSocketExpiry(socket) {
    const expireSocket = () => {
        const remainingMs = socket.user.exp * 1000 - Date.now();
        if (remainingMs <= 0) {
            socket.disconnect(true);
            return;
        }

        socket.data.jwtExpiryTimer = setTimeout(expireSocket, Math.min(remainingMs, 2_147_000_000));
        socket.data.jwtExpiryTimer.unref?.();
    };

    expireSocket();
}

// const poolUsers = {}; // { poolId: Set(userIds) }

const app = express();

// Middleware
app.use(express.json());

app.use(express.static("public"));

// Test route
/*
app.get("/", (req, res) => {
    res.send("WeConnect Backend Running 🚀");
});
*/

const path = require("path");

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "../public/login.html"));
});

//For routing requests to user routes
//const userRoutes = require("./routes/userRoutes");
//app.use("/user", userRoutes);

//For routing requests to pool routes
const poolRoutes = require("./routes/poolRoutes");
app.use("/pools", poolRoutes);

//For routing requests to message routes
const messageRoutes = require("./routes/messageRoutes");
app.use("/messages", messageRoutes);

//For Auth routes
app.use("/auth", require("./routes/authRoutes"));
app.use("/admin", require("./routes/adminRoutes"));

// Create HTTP server
const server = http.createServer(app);

// Attach Socket.IO
const allowedOrigins = (process.env.SOCKET_ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

if (!allowedOrigins.length || allowedOrigins.some((origin) => {
    try {
        const parsedOrigin = new URL(origin);
        return !["http:", "https:"].includes(parsedOrigin.protocol) || parsedOrigin.origin !== origin;
    } catch {
        return true;
    }
})) {
    throw new Error("SOCKET_ALLOWED_ORIGINS must list valid HTTP(S) origins without wildcards.");
}

const io = new Server(server, {
    cors: {
        origin: allowedOrigins
    }
});

async function configureSocketAdapter() {
    const redisUrl = process.env.REDIS_URL;

    if (!redisUrl) {
        if (process.env.NODE_ENV === "production") {
            throw new Error("REDIS_URL is required in production for shared Socket.IO and message rate limiting.");
        }
        console.log("Socket.IO Redis adapter disabled; using in-memory adapter");
        return;
    }

    const pubClient = createClient({ url: redisUrl });
    const subClient = pubClient.duplicate();
    const rateLimitClient = pubClient.duplicate();
    redisClients.push(pubClient, subClient, rateLimitClient);

    pubClient.on("error", (err) => console.error("Redis pub client error:", err));
    subClient.on("error", (err) => console.error("Redis sub client error:", err));
    rateLimitClient.on("error", (err) => console.error("Redis rate limit client error:", err));

    await Promise.all([
        pubClient.connect(),
        subClient.connect(),
        rateLimitClient.connect()
    ]);

    io.adapter(createAdapter(pubClient, subClient));
    setMessageRateLimitRedisClient(rateLimitClient);
    console.log("Socket.IO Redis adapter connected");
}

//MIDDLEWARE FOR SOCKET.IO AUTHENTICATION
io.use((socket, next) => {
    try {
        const token = socket.handshake.auth.token;

        if (!token) {
            return next(new Error("No token"));
        }

        const decoded = jwt.verify(token, JWT_SECRET);
        if (!Number.isSafeInteger(decoded.exp)) {
            return next(new Error("Token expiration is required"));
        }

        socket.user = decoded; 

        next();

    } catch (err) {
        next(new Error("Invalid token"));
    }
});

async function broadcastOnlineUserCount() {
    const sockets = await io.fetchSockets();
    const onlineUserIds = new Set(
        sockets
            .map((connectedSocket) => connectedSocket.data.userId)
            .filter((userId) => userId !== undefined)
    );
    io.emit("online_count", onlineUserIds.size);
}

//Socket Logic
io.on("connection", (socket) => {
    console.log("User connected:", socket.id);
    scheduleSocketExpiry(socket);
    socket.data.userId = String(socket.user.id);
    broadcastOnlineUserCount().catch((err) => console.error("Failed to count online users:", err));

    // Join pool room
    socket.on("join_pool", async (poolId, acknowledge) => {
        const respond = (result) => {
            if (typeof acknowledge === "function") acknowledge(result);
        };

        try {
            if (!socketTokenIsValid(socket)) {
                respond({ ok: false, error: "Your session has expired. Please log in again." });
                socket.disconnect(true);
                return;
            }

            if (!isValidPoolId(poolId)) {
                respond({ ok: false, error: "Invalid pool ID." });
                return;
            }

            const access = await getPoolAccess(socket.user.id, poolId);
            if (!access.exists || !access.isMember) {
                respond({ ok: false, error: "Pool not found or you are not a member." });
                return;
            }

            await socket.join(`pool_${poolId}`);
            respond({ ok: true });
            console.log(`User joined pool_${poolId}`);
        } catch (err) {
            console.error("Pool room authorization failed:", err);
            respond({ ok: false, error: "Could not join this pool." });
        }
        /*
        if (!poolUsers[poolId]) {
        poolUsers[poolId] = new Set();
        }

        poolUsers[poolId].add(userId);
        console.log(`Pool ${poolId} users:`, poolUsers[poolId]);

        io.to(poolId).emit("online_count", poolUsers[poolId].size);*/
    });

    // Send message in real-time
    socket.on("send_message", async (data, acknowledge) => {
    const respond = (result) => {
        if (typeof acknowledge === "function") acknowledge(result);
    };

    try {
        const { poolId, message } = data || {};
        if (!socketTokenIsValid(socket)) {
            respond({ ok: false, code: "TOKEN_EXPIRED", error: "Your session has expired. Please log in again." });
            socket.disconnect(true);
            return;
        }

        if (!isValidPoolId(poolId) || typeof message !== "string" || !message.trim()) {
            respond({ ok: false, code: "INVALID_MESSAGE", error: "A pool and message are required." });
            return;
        }

        const access = await getPoolAccess(socket.user.id, poolId);
        if (!access.exists || !access.isMember) {
            respond({ ok: false, code: "POOL_ACCESS_DENIED", error: "Pool not found or you are not a member." });
            return;
        }

        const rateLimit = await consumeMessageAllowance(socket.user.id);
        if (!rateLimit.allowed) {
            respond({
                ok: false,
                code: "RATE_LIMITED",
                retryAfterMs: rateLimit.retryAfterMs,
                error: "Message limit reached. You can send up to 5 messages every 5 seconds."
            });
            return;
        }

        const userId = socket.user.id;
        const username = socket.user.username;

        const savedMessage = await sendMessage(poolId, userId, username, message);

        // Broadcast Old Logic for broadcasting
        
        io.to(`pool_${poolId}`).emit("receive_message", {
            message,
            username,
            poolId,
            time: savedMessage.createdAt,
            messageId: savedMessage.messageId
        });
        respond({ ok: true, messageId: savedMessage.messageId });
        
        /*
        //New logic for broadcasting with time formatting
        io.to(data.poolId).emit("receive_message", {
            username: data.username,
            message: data.message,
            time: new Date() //IMPORTANT
        }); */

    } catch (err) {
        console.error(err);
        if (err.code === "RATE_LIMITER_UNAVAILABLE") {
            respond({
                ok: false,
                code: "RATE_LIMITER_UNAVAILABLE",
                error: "Messaging is temporarily unavailable. Please try again shortly."
            });
            return;
        }
        respond({
            ok: false,
            code: "MESSAGE_SEND_FAILED",
            error: "Message could not be sent. Please try again."
        });
    }
    });

    socket.on("disconnect", () => {
        clearTimeout(socket.data.jwtExpiryTimer);
        console.log("User disconnected:", socket.id);
        broadcastOnlineUserCount().catch((err) => console.error("Failed to count online users:", err));
        /*
        for (let poolId in poolUsers) {
        poolUsers[poolId].delete(socket.userId);

        io.to(poolId).emit("online_count", poolUsers[poolId].size);
        }
        */
    });
});

// Server
/*
const PORT = 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
*/

//IMPORTANT: use server.listen NOT app.listen
/* Old code, before adding DB connection retry logic */
configureSocketAdapter()
    .then(() => {
        server.listen(PORT, () => {
            console.log(`Server running on port ${PORT}`);
        });
    })
    .catch((err) => {
        console.error("Failed to start Socket.IO Redis adapter:", err);
        process.exit(1);
    });

async function shutdown(signal) {
    if (shutdownStarted) return;
    shutdownStarted = true;
    console.log(`${signal} received; closing WeConnect gracefully.`);

    const forceExit = setTimeout(() => {
        console.error("Graceful shutdown timed out; forcing process exit.");
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);

    try {
        await new Promise((resolve) => io.close(resolve));
        await Promise.allSettled(redisClients.map(async (client) => {
            if (client.isOpen) await client.quit();
        }));
        await db.end();
        clearTimeout(forceExit);
        console.log("WeConnect shutdown completed.");
    } catch (err) {
        console.error("Error during graceful shutdown:", err);
        process.exitCode = 1;
    }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

/*Below code should be added to ensure that server starts only after DB connection is established, and also adds retry logic for DB connection
(async () => {
    await connectDB();
    app.listen(3000, () => console.log("Server running"));
})();
*/
