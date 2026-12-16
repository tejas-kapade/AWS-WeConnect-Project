const { ListTablesCommand } = require("@aws-sdk/client-dynamodb");
const { ScanCommand } = require("@aws-sdk/lib-dynamodb");
const { client, documentClient } = require("../config/dynamoDb");

exports.listTables = async (req, res) => {
    try {
        const result = await client.send(new ListTablesCommand({}));
        res.json({ tables: result.TableNames || [] });
    } catch (error) {
        res.status(500).json({ error: error.message || "Could not list DynamoDB tables." });
    }
};

exports.getTableContents = async (req, res) => {
    try {
        const tableName = req.params.tableName;
        const tableResult = await client.send(new ListTablesCommand({}));
        const tables = tableResult.TableNames || [];
        if (!tables.includes(tableName)) {
            return res.status(404).json({ error: "DynamoDB table not found." });
        }

        const rows = [];
        let lastEvaluatedKey;
        do {
            const page = await documentClient.send(new ScanCommand({
                TableName: tableName,
                ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {})
            }));
            rows.push(...(page.Items || []));
            lastEvaluatedKey = page.LastEvaluatedKey;
        } while (lastEvaluatedKey);

        res.json({ table: tableName, count: rows.length, rows });
    } catch (error) {
        res.status(500).json({ error: error.message || "Could not read DynamoDB table contents." });
    }
};
