const { randomUUID } = require("crypto");
const { PutCommand, QueryCommand } = require("@aws-sdk/lib-dynamodb");
const { documentClient, tableName } = require("../config/dynamoDb");

const MESSAGE_PAGE_SIZE = 50;

function buildMessageItem({ poolId, senderId, username, message, createdAt, messageId }) {
    const normalizedPoolId = String(poolId);
    const timestamp = createdAt instanceof Date
        ? createdAt.toISOString()
        : new Date(createdAt || Date.now()).toISOString();
    const id = messageId || randomUUID();

    return {
        PK: `POOL#${normalizedPoolId}`,
        SK: `MSG#${timestamp}#${id}`,
        poolId: normalizedPoolId,
        messageId: id,
        senderId,
        username,
        message,
        createdAt: timestamp
    };
}

exports.buildMessageItem = buildMessageItem;

exports.sendMessage = async (poolId, senderId, username, message) => {
    const item = buildMessageItem({ poolId, senderId, username, message });
    await documentClient.send(new PutCommand({
        TableName: tableName,
        Item: item
    }));
    return item;
};

function encodeCursor(key) {
    return Buffer.from(JSON.stringify(key)).toString("base64url");
}

function decodeCursor(cursor, expectedPartitionKey) {
    if (typeof cursor !== "string" || !cursor || cursor.length > 4096) {
        const error = new Error("Invalid message history cursor.");
        error.code = "INVALID_MESSAGE_CURSOR";
        throw error;
    }

    try {
        const key = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
        if (
            !key ||
            key.PK !== expectedPartitionKey ||
            typeof key.SK !== "string" ||
            !key.SK.startsWith("MSG#")
        ) {
            throw new Error("Cursor does not match this pool.");
        }
        return key;
    } catch (cause) {
        const error = new Error("Invalid message history cursor.");
        error.code = "INVALID_MESSAGE_CURSOR";
        error.cause = cause;
        throw error;
    }
}

// Return the newest page in chronological order and an opaque key for older messages.
exports.getMessages = async (poolId, beforeCursor) => {
    const partitionKey = `POOL#${String(poolId)}`;
    const response = await documentClient.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :poolKey",
        ExpressionAttributeValues: {
            ":poolKey": partitionKey
        },
        ScanIndexForward: false,
        Limit: MESSAGE_PAGE_SIZE,
        ...(beforeCursor
            ? { ExclusiveStartKey: decodeCursor(beforeCursor, partitionKey) }
            : {})
    }));

    const messages = (response.Items || []).reverse().map((item) => ({
        id: item.messageId,
        message: item.message,
        created_at: item.createdAt,
        username: item.username,
        sender_id: item.senderId
    }));

    return {
        messages,
        nextCursor: response.LastEvaluatedKey ? encodeCursor(response.LastEvaluatedKey) : null,
        hasMore: Boolean(response.LastEvaluatedKey)
    };
};

exports.MESSAGE_PAGE_SIZE = MESSAGE_PAGE_SIZE;
