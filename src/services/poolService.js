const db = require("../config/db");
const { randomInt } = require("crypto");

const POOL_CODE_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const POOL_CODE_LENGTH = 5;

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
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const code = generatePoolCode();

        try {
            const [result] = await db.query(
                "INSERT INTO pools (name, password, created_by, code) VALUES (?, ?, ?, ?)",
                [name, password, userId, code]
            );

            return { ...result, code };
        } catch (error) {
            if (error.code !== "ER_DUP_ENTRY") {
                throw error;
            }
        }
    }

    throw new Error("Could not generate a unique pool code. Please try again.");
};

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

