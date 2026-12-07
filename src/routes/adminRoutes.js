const express = require("express");
const router = express.Router();

const authMiddleware = require("../middleware/authMiddleware");
const adminOnly = require("../middleware/adminMiddleware");
const {
    listTables,
    getTableContents,
    runQuery
} = require("../controllers/adminController");

router.get("/tables", authMiddleware, adminOnly, listTables);
router.get("/tables/:tableName", authMiddleware, adminOnly, getTableContents);
router.post("/query", authMiddleware, adminOnly, runQuery);

module.exports = router;
