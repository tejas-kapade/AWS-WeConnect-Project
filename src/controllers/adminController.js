const db = require("../config/db");

async function getDatabaseTableNames() {
    const [rows] = await db.query("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
    return rows.map((row) => {
        const nameColumn = Object.keys(row).find((key) => key !== "Table_type");
        return row[nameColumn];
    });
}

exports.listTables = async (req, res) => {
    try {
        const tables = await getDatabaseTableNames();
        res.json({ tables });
    } catch (err) {
        res.status(500).json({ error: err.sqlMessage || err.message || "Could not list database tables." });
    }
};

exports.getTableContents = async (req, res) => {
    try {
        const tableName = req.params.tableName;
        const tables = await getDatabaseTableNames();
        if (!tables.includes(tableName)) {
            return res.status(404).json({ error: "Table not found." });
        }

        const [rows] = await db.query("SELECT * FROM ??", [tableName]);
        res.json({ table: tableName, count: rows.length, rows });
    } catch (err) {
        res.status(500).json({ error: err.sqlMessage || err.message || "Could not read table contents." });
    }
};
