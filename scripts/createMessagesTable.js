require("dotenv").config();

const {
    CreateTableCommand,
    DescribeTableCommand,
    DynamoDBClient,
    waitUntilTableExists
} = require("@aws-sdk/client-dynamodb");

const endpoint = process.env.DYNAMODB_ENDPOINT;
if (!endpoint) {
    throw new Error("Set DYNAMODB_ENDPOINT to a local DynamoDB endpoint before creating the table.");
}

const endpointHost = new URL(endpoint).hostname;
if (!["localhost", "127.0.0.1", "::1", "dynamodb-local"].includes(endpointHost)) {
    throw new Error("This setup command only creates tables on a local DynamoDB endpoint.");
}

const tableName = process.env.DYNAMODB_MESSAGES_TABLE || "WeConnectMessages";
const client = new DynamoDBClient({
    endpoint,
    region: process.env.AWS_REGION || "us-east-1",
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID || "local",
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "local"
    }
});

async function createTableIfMissing() {
    try {
        await client.send(new DescribeTableCommand({ TableName: tableName }));
        console.log(`DynamoDB table ${tableName} already exists.`);
        return;
    } catch (error) {
        if (error.name !== "ResourceNotFoundException") throw error;
    }

    await client.send(new CreateTableCommand({
        TableName: tableName,
        AttributeDefinitions: [
            { AttributeName: "PK", AttributeType: "S" },
            { AttributeName: "SK", AttributeType: "S" }
        ],
        KeySchema: [
            { AttributeName: "PK", KeyType: "HASH" },
            { AttributeName: "SK", KeyType: "RANGE" }
        ],
        BillingMode: "PAY_PER_REQUEST"
    }));

    await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: tableName });
    console.log(`Created DynamoDB table ${tableName}.`);
}

createTableIfMissing()
    .catch((error) => {
        console.error("Could not create the messages table:", error);
        process.exitCode = 1;
    })
    .finally(() => client.destroy());
