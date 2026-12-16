require("dotenv").config();

const db = require("../src/config/db");
const { documentClient, tableName } = require("../src/config/dynamoDb");
const { PutCommand } = require("@aws-sdk/lib-dynamodb");
const { buildMessageItem } = require("../src/services/messageService");

function toIsoString(value) {
    if (value instanceof Date) return value.toISOString();
    const normalized = typeof value === "string" ? value.replace(" ", "T") : value;
    const date = new Date(normalized || 0);
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid message timestamp: ${value}`);
    return date.toISOString();
}

async function importMessages() {
    const endpoint = process.env.DYNAMODB_ENDPOINT;
    if (!endpoint) {
        throw new Error("Set DYNAMODB_ENDPOINT to DynamoDB Local before importing legacy messages.");
    }
    const endpointHost = new URL(endpoint).hostname;
    if (!["localhost", "127.0.0.1", "::1", "dynamodb-local"].includes(endpointHost)) {
        throw new Error("This import command only writes to a local DynamoDB endpoint.");
    }

    const [rows] = await db.query(`
        SELECT m.id, m.pool_id, m.sender_id, m.message, m.created_at, u.username
        FROM messages m
        LEFT JOIN users u ON u.id = m.sender_id
        ORDER BY m.created_at ASC, m.id ASC
    `);

    let imported = 0;
    for (const row of rows) {
        const item = buildMessageItem({
            poolId: row.pool_id,
            senderId: row.sender_id,
            username: row.username || "Unknown",
            message: row.message || "",
            createdAt: toIsoString(row.created_at),
            messageId: `mysql-${String(row.id).padStart(20, "0")}`
        });

        await documentClient.send(new PutCommand({ TableName: tableName, Item: item }));
        imported += 1;
    }

    console.log(`Imported ${imported} MySQL messages into ${tableName}. The MySQL rows were left unchanged.`);
}

importMessages()
    .catch((error) => {
        console.error("Could not import MySQL messages:", error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await Promise.all([db.end(), documentClient.destroy()]);
    });
