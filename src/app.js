require("dotenv").config();

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");

const { sendMessage } = require("./services/messageService");
const {
    consumeMessageAllowance,
    setRedisClient: setMessageRateLimitRedisClient
} = require("./services/messageRateLimiter");

//const { connectDB } = require("./config/db");

const jwt = require("jsonwebtoken");
const JWT_SECRET = process.env.JWT_SECRET || "Metacore@989/";
const PORT = Number(process.env.PORT) || 3000;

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
const io = new Server(server, {
    cors: {
        origin: "*"
    }
});

async function configureSocketAdapter() {
    const redisUrl = process.env.REDIS_URL || (
        process.env.REDIS_HOST
            ? `redis://${process.env.REDIS_HOST}:${process.env.REDIS_PORT || 6379}`
            : null
    );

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
    require("dotenv").config();
    
    console.log("User connected:", socket.id);
    socket.data.userId = String(socket.user.id);
    broadcastOnlineUserCount().catch((err) => console.error("Failed to count online users:", err));

    // Join pool room
    socket.on("join_pool", (poolId) => {
        socket.join(`pool_${poolId}`);
        console.log(`User joined pool_${poolId}`);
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
        if (!poolId || typeof message !== "string" || !message.trim()) {
            respond({ ok: false, code: "INVALID_MESSAGE", error: "A pool and message are required." });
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

/*Below code should be added to ensure that server starts only after DB connection is established, and also adds retry logic for DB connection
(async () => {
    await connectDB();
    app.listen(3000, () => console.log("Server running"));
})();
*/
