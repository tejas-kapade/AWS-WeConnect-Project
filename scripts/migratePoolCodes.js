require("dotenv").config();

const { randomInt } = require("crypto");
const db = require("../src/config/db");

const CODE_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function generateCode(usedCodes) {
    while (true) {
        const code = Array.from({ length: 5 }, () =>
            CODE_CHARACTERS[randomInt(CODE_CHARACTERS.length)]
        ).join("");

        if (!usedCodes.has(code)) {
            usedCodes.add(code);
            return code;
        }
    }
}

async function migratePoolCodes() {
    const [columns] = await db.query("SHOW COLUMNS FROM pools LIKE 'code'");
    if (columns.length === 0) {
        await db.query("ALTER TABLE pools ADD COLUMN code CHAR(5) NULL");
    }

    const [pools] = await db.query("SELECT id, code FROM pools ORDER BY id");
    const usedCodes = new Set();

    for (const pool of pools) {
        const code = pool.code;
        const isValid = typeof code === "string" && /^[A-Z0-9]{5}$/.test(code);

        if (isValid && !usedCodes.has(code)) {
            usedCodes.add(code);
            continue;
        }

        const uniqueCode = generateCode(usedCodes);
        await db.query("UPDATE pools SET code = ? WHERE id = ?", [uniqueCode, pool.id]);
        console.log(`Assigned a pool code to pool ${pool.id}`);
    }

    const [indexes] = await db.query("SHOW INDEX FROM pools WHERE Key_name = 'uq_pools_code'");
    if (indexes.length === 0) {
        await db.query("ALTER TABLE pools ADD UNIQUE KEY uq_pools_code (code)");
    }

    await db.query("ALTER TABLE pools MODIFY code CHAR(5) NOT NULL");
    console.log(`Pool code migration complete (${pools.length} pools).`);
}

migratePoolCodes()
    .catch((error) => {
        console.error("Pool code migration failed:", error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await db.end();
    });
