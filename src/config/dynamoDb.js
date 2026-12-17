const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient } = require("@aws-sdk/lib-dynamodb");

const endpoint = process.env.DYNAMODB_ENDPOINT;
if (!process.env.AWS_REGION || !process.env.DYNAMODB_MESSAGES_TABLE) {
    throw new Error("AWS_REGION and DYNAMODB_MESSAGES_TABLE must be set in the environment.");
}

const clientOptions = {
    region: process.env.AWS_REGION
};

if (endpoint) {
    if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
        throw new Error("Local DynamoDB endpoint credentials must be set in the environment.");
    }
    clientOptions.endpoint = endpoint;
    clientOptions.credentials = {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    };
}

const client = new DynamoDBClient(clientOptions);
const documentClient = DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true }
});

module.exports = {
    client,
    documentClient,
    tableName: process.env.DYNAMODB_MESSAGES_TABLE
};
