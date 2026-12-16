const { getAllPools } = require("../services/poolService");
const { createPool } = require("../services/poolService");
const { getPoolById, joinPool, isMember } = require("../services/poolService");
const { getCreatedPoolCount, MAX_POOLS_PER_USER } = require("../services/poolService");

const db = require("../config/db");

/*
exports.getPools = async (req, res) => {
    try {
        const pools = await getAllPools();
        res.json(pools);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};
*/

exports.createPool = async (req, res) => {
    try {
        const { name, password } = req.body;

        // Basic validation
        if (typeof name !== "string" || !name.trim() || typeof password !== "string" || !password) {
            return res.status(400).json({ error: "Name and password required" });
        }

        if (Array.from(name).length > 18) {
            return res.status(400).json({ error: "Pool names can be no longer than 18 characters, including spaces." });
        }

         //const userId = 1; // TEMP (later from auth)
         const userId = req.user.id;

        const pool = await createPool(name, password, userId);

        res.json({
            message: "Pool created successfully",
            code: pool.code,
            createdPoolCount: pool.poolCount,
            poolLimit: MAX_POOLS_PER_USER
        });

    } catch (err) {
        if (err.code === "POOL_LIMIT_REACHED") {
            return res.status(409).json({
                code: err.code,
                createdPoolCount: err.poolCount,
                poolLimit: MAX_POOLS_PER_USER,
                error: `Pool limit reached (${err.poolCount}/${MAX_POOLS_PER_USER}). You cannot create more pools.`
            });
        }
        res.status(500).json({ error: err.message });
    }
}; 

exports.getCreatedPoolCount = async (req, res) => {
    try {
        const count = await getCreatedPoolCount(req.user.id);
        res.json({ count, limit: MAX_POOLS_PER_USER });
    } catch (err) {
        res.status(500).json({ error: "Could not load your pool creation count." });
    }
};

exports.joinPool = async (req, res) => {
    try {
        const { poolId, password } = req.body;
        const userId = req.user.id;

        // check pool exists
        const [pool] = await db.query(
            "SELECT * FROM pools WHERE id = ?",
            [poolId]
        );

        if (!pool.length) {
            return res.status(404).json({ error: "Pool not found" });
        }

        // verify password
        if (pool[0].password !== password) {
            return res.status(401).json({ error: "Wrong password" });
        }

        // check if already joined
        const [existing] = await db.query(
            "SELECT * FROM pool_members WHERE pool_id = ? AND user_id = ?",
            [poolId, userId]
        );

        // IMPORTANT CHANGE HERE ↓↓↓
        if (existing.length) {
            return res.json({
                message: "already joined",
                poolId
            });
        }

        // insert membership
        await db.query(
            "INSERT INTO pool_members (pool_id, user_id) VALUES (?, ?)",
            [poolId, userId]
        );

        return res.json({
            message: "joined successfully",
            poolId
        });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.getPools = async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT p.id, p.name, p.code, p.created_by, u.username AS creator_username
            FROM pools p
            LEFT JOIN users u ON u.id = p.created_by
        `);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.deletePool = async (req, res) => {
    try {
        const poolId = req.params.id;
        const userId = req.user.id;

        // 1. Get pool
        const [pool] = await db.query(
            "SELECT * FROM pools WHERE id = ?",
            [poolId]
        );

        if (!pool.length) {
            return res.status(404).json({ error: "Pool not found" });
        }

        // 2. Check ownership (IMPORTANT CHANGE: created_by)
        if (pool[0].created_by !== userId && req.user.role !== "admin") {
            return res.status(403).json({ error: "Only creator can delete pool" });
        }

        // 3. Delete messages
        await db.query("DELETE FROM messages WHERE pool_id = ?", [poolId]);

        // 4. Delete members
        await db.query("DELETE FROM pool_members WHERE pool_id = ?", [poolId]);

        // 5. Delete pool
        await db.query("DELETE FROM pools WHERE id = ?", [poolId]);

        res.json({ message: "Pool deleted successfully" });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

//Admin Logic----- Get all pools and delete any pool (without ownership check)
exports.getAllPools = async (req, res) => {
    try {
        const [rows] = await db.query("SELECT * FROM pools");
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.adminDeletePool = async (req, res) => {
    try {
        const poolId = req.params.id;

        await db.query("DELETE FROM messages WHERE pool_id = ?", [poolId]);
        await db.query("DELETE FROM pool_members WHERE pool_id = ?", [poolId]);
        await db.query("DELETE FROM pools WHERE id = ?", [poolId]);

        res.json({ message: "Pool deleted by admin" });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};
