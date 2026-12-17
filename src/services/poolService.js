const db = require("../config/db");
const { randomInt } = require("crypto");

const POOL_CODE_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const POOL_CODE_LENGTH = 5;
const MAX_POOLS_PER_USER = 5;

function generatePoolCode() {
    return Array.from({ length: POOL_CODE_LENGTH }, () =>
        POOL_CODE_CHARACTERS[randomInt(POOL_CODE_CHARACTERS.length)]
    ).join("");
}

/*
exports.getAllPools = async () => {
    const [rows] = await db.query("SELECT id, name, created_at FROM pools");
    return rows;
}*/

exports.createPool = async (name, password, userId) => {
    const connection = await db.getConnection();
    let transactionStarted = false;

    try {
        await connection.beginTransaction();
        transactionStarted = true;

        // Lock the owner's row so concurrent create requests cannot pass the cap together.
        const [users] = await connection.query(
            "SELECT id FROM users WHERE id = ? FOR UPDATE",
            [userId]
        );

        if (!users.length) {
            const error = new Error("User not found.");
            error.code = "USER_NOT_FOUND";
            throw error;
        }

        const [countRows] = await connection.query(
            "SELECT COUNT(*) AS poolCount FROM pools WHERE created_by = ?",
            [userId]
        );
        const poolCount = Number(countRows[0].poolCount);

        if (poolCount >= MAX_POOLS_PER_USER) {
            const error = new Error("Pool creation limit reached.");
            error.code = "POOL_LIMIT_REACHED";
            error.poolCount = poolCount;
            throw error;
        }

        for (let attempt = 0; attempt < 10; attempt += 1) {
            const code = generatePoolCode();

            try {
                const [result] = await connection.query(
                    "INSERT INTO pools (name, password, created_by, code) VALUES (?, ?, ?, ?)",
                    [name, password, userId, code]
                );

                await connection.commit();
                return { ...result, code, poolCount: poolCount + 1 };
            } catch (error) {
                if (error.code !== "ER_DUP_ENTRY") {
                    throw error;
                }
            }
        }

        throw new Error("Could not generate a unique pool code. Please try again.");
    } catch (error) {
        if (transactionStarted) await connection.rollback().catch(() => {});
        throw error;
    } finally {
        connection.release();
    }
};

exports.getCreatedPoolCount = async (userId) => {
    const [rows] = await db.query(
        "SELECT COUNT(*) AS poolCount FROM pools WHERE created_by = ?",
        [userId]
    );
    return Number(rows[0].poolCount);
};

exports.MAX_POOLS_PER_USER = MAX_POOLS_PER_USER;

exports.getPoolById = async (poolId) => {
    const [rows] = await db.query(
        "SELECT * FROM pools WHERE id = ?",
        [poolId]
    );
    return rows[0];
};

exports.joinPool = async (userId, poolId) => {
    const [result] = await db.query(
        "INSERT INTO pool_members (user_id, pool_id) VALUES (?, ?)",
        [userId, poolId]
    );
    return result;
};

exports.isMember = async (userId, poolId) => {
    const [rows] = await db.query(
        "SELECT * FROM pool_members WHERE user_id = ? AND pool_id = ?",
        [userId, poolId]
    );
    return rows.length > 0;
};

exports.getPoolAccess = async (userId, poolId) => {
    const [rows] = await db.query(
        `SELECT p.id, pm.user_id AS member_user_id
         FROM pools p
         LEFT JOIN pool_members pm ON pm.pool_id = p.id AND pm.user_id = ?
         WHERE p.id = ?
         LIMIT 1`,
        [userId, poolId]
    );

    if (!rows.length) return { exists: false, isMember: false };
    return { exists: true, isMember: rows[0].member_user_id !== null };
};

