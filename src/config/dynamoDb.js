const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient } = require("@aws-sdk/lib-dynamodb");

const endpoint = process.env.DYNAMODB_ENDPOINT;
const clientOptions = {
    region: process.env.AWS_REGION || "us-east-1"
};

if (endpoint) {
    clientOptions.endpoint = endpoint;
    clientOptions.credentials = {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID || "local",
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "local"
    };
}

const client = new DynamoDBClient(clientOptions);
const documentClient = DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true }
});

module.exports = {
    client,
    documentClient,
    tableName: process.env.DYNAMODB_MESSAGES_TABLE || "WeConnectMessages"
};
