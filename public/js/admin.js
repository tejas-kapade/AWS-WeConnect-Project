const token = localStorage.getItem("token");

function parseJwt(token) {
    try {
        return JSON.parse(atob(token.split(".")[1]));
    } catch (e) {
        return null;
    }
}

function showNotification(message) {
    const box = document.getElementById("notification");
    box.textContent = message;
    box.classList.remove("hidden");
    setTimeout(() => box.classList.add("hidden"), 4000);
}

function setOutput(content) {
    document.getElementById("queryOutput").textContent = content;
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function formatCellValue(value) {
    if (value === null || value === undefined) {
        return '<span class="admin-null">NULL</span>';
    }
    if (typeof value === "object") {
        return escapeHtml(JSON.stringify(value));
    }
    return escapeHtml(value);
}

function renderRowsTable(rows, count, emptyMessage = "No rows in this table.") {
    const output = document.getElementById("queryOutput");

    if (!rows.length) {
        output.innerHTML = `
            <div class="admin-output-meta">${count} row${count === 1 ? "" : "s"} returned</div>
            <div class="admin-output-empty">${escapeHtml(emptyMessage)}</div>
        `;
        return;
    }

    const columns = Object.keys(rows[0]);
    const headerHtml = columns.map((column) => `<th>${escapeHtml(column)}</th>`).join("");
    const bodyHtml = rows.map((row) => {
        const cells = columns.map((column) => `<td>${formatCellValue(row[column])}</td>`).join("");
        return `<tr>${cells}</tr>`;
    }).join("");

    output.innerHTML = `
        <div class="admin-output-meta">${count} row${count === 1 ? "" : "s"} returned</div>
        <div class="admin-table-wrap">
            <table class="admin-output-table">
                <thead><tr>${headerHtml}</tr></thead>
                <tbody>${bodyHtml}</tbody>
            </table>
        </div>
    `;
}

async function adminRequest(path, options = {}) {
    const response = await fetch(path, {
        ...options,
        headers: {
            Authorization: "Bearer " + token,
            ...(options.body ? { "Content-Type": "application/json" } : {}),
            ...options.headers
        }
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Request failed.");
    return data;
}

if (!token) {
    showNotification("Unauthorized. Redirecting to login...");
    setTimeout(() => { window.location.href = "login.html"; }, 1500);
}

const user = parseJwt(token);
if (!user || user.role !== "admin") {
    showNotification("Admin access only. Redirecting...");
    setTimeout(() => { window.location.href = "login.html"; }, 1500);
}

let selectedTable = "";
let selectedDynamoTable = "";

const tableSelect = document.getElementById("adminTableSelect");
const viewTableButton = document.getElementById("viewTableButton");
const dynamoTableSelect = document.getElementById("adminDynamoTableSelect");
const viewDynamoTableButton = document.getElementById("viewDynamoTableButton");

document.getElementById("listTablesButton").addEventListener("click", listTables);
document.getElementById("listDynamoTablesButton").addEventListener("click", () => listDynamoTables());
tableSelect.addEventListener("change", () => {
    selectedTable = tableSelect.value;
    viewTableButton.disabled = !selectedTable;
});
viewTableButton.addEventListener("click", viewSelectedTable);
viewDynamoTableButton.addEventListener("click", viewSelectedDynamoTable);
dynamoTableSelect.addEventListener("change", () => {
    selectedDynamoTable = dynamoTableSelect.value;
    viewDynamoTableButton.disabled = !selectedDynamoTable;
});
document.getElementById("selectRdsSource").addEventListener("click", () => setDatabaseSource("rds"));
document.getElementById("selectDynamoSource").addEventListener("click", () => setDatabaseSource("dynamodb"));
document.getElementById("runQueryButton").addEventListener("click", runQuery);
document.getElementById("adminLogoutButton").addEventListener("click", () => {
    localStorage.clear();
    window.location.href = "login.html";
});

document.getElementById("toggleManualQuery").addEventListener("click", (event) => {
    const panel = document.getElementById("manualQueryPanel");
    const isOpening = panel.classList.contains("hidden");
    panel.classList.toggle("hidden", !isOpening);
    event.currentTarget.setAttribute("aria-expanded", String(isOpening));
    event.currentTarget.textContent = isOpening ? "Hide Manual SQL" : "Manual SQL Query";
    if (isOpening) document.getElementById("queryInput").focus();
});

function setDatabaseSource(source) {
    const isRds = source === "rds";
    document.getElementById("selectRdsSource").classList.toggle("active", isRds);
    document.getElementById("selectRdsSource").setAttribute("aria-pressed", String(isRds));
    document.getElementById("selectDynamoSource").classList.toggle("active", !isRds);
    document.getElementById("selectDynamoSource").setAttribute("aria-pressed", String(!isRds));
    document.getElementById("rdsPanel").classList.toggle("hidden", !isRds);
    document.getElementById("dynamoPanel").classList.toggle("hidden", isRds);
    document.getElementById("toggleManualQuery").classList.toggle("hidden", !isRds);

    if (isRds) {
        setOutput("RDS (MariaDB) selected. Use “List all tables” to browse its tables.");
        return;
    }

    const manualPanel = document.getElementById("manualQueryPanel");
    manualPanel.classList.add("hidden");
    const manualButton = document.getElementById("toggleManualQuery");
    manualButton.setAttribute("aria-expanded", "false");
    manualButton.textContent = "Manual SQL Query";
    listDynamoTables(true);
}

async function listTables() {
    setOutput("Loading tables...");
    try {
        const data = await adminRequest("/admin/tables");
        const previousSelection = tableSelect.value;
        tableSelect.replaceChildren(new Option("Select a table", ""));

        for (const tableName of data.tables) {
            tableSelect.add(new Option(tableName, tableName));
        }

        tableSelect.disabled = data.tables.length === 0;
        const tableList = document.getElementById("adminTableList");
        tableList.replaceChildren();
        data.tables.forEach((tableName) => {
            const item = document.createElement("span");
            item.className = "admin-table-chip";
            item.textContent = tableName;
            tableList.appendChild(item);
        });
        tableList.classList.toggle("hidden", data.tables.length === 0);

        if (data.tables.includes(previousSelection)) {
            tableSelect.value = previousSelection;
            selectedTable = previousSelection;
            viewTableButton.disabled = false;
        } else {
            selectedTable = "";
            viewTableButton.disabled = true;
        }

        setOutput(`${data.tables.length} table${data.tables.length === 1 ? "" : "s"} found. Select one to view its rows.`);
    } catch (error) {
        setOutput(error.message);
    }
}

async function viewSelectedTable() {
    if (!selectedTable) return;
    setOutput(`Loading rows from ${selectedTable}...`);
    try {
        const data = await adminRequest(`/admin/tables/${encodeURIComponent(selectedTable)}`);
        renderRowsTable(data.rows, data.count, `The ${selectedTable} table is empty.`);
    } catch (error) {
        setOutput(error.message);
    }
}

async function listDynamoTables(openDefaultTable = false) {
    setOutput("Loading DynamoDB tables...");
    try {
        const data = await adminRequest("/admin/dynamodb/tables");
        const previousSelection = dynamoTableSelect.value;
        dynamoTableSelect.replaceChildren(new Option("Select a table", ""));
        data.tables.forEach((tableName) => dynamoTableSelect.add(new Option(tableName, tableName)));

        const tableList = document.getElementById("adminDynamoTableList");
        tableList.replaceChildren();
        data.tables.forEach((tableName) => {
            const item = document.createElement("span");
            item.className = "admin-table-chip";
            item.textContent = tableName;
            tableList.appendChild(item);
        });
        tableList.classList.toggle("hidden", data.tables.length === 0);
        dynamoTableSelect.disabled = data.tables.length === 0;

        let preferredTable = "";
        if (openDefaultTable && data.tables.includes(previousSelection)) {
            preferredTable = previousSelection;
        } else if (openDefaultTable && data.tables.includes("WeConnectMessages")) {
            preferredTable = "WeConnectMessages";
        } else if (openDefaultTable) {
            preferredTable = data.tables[0] || "";
        }

        if (preferredTable) {
            dynamoTableSelect.value = preferredTable;
            selectedDynamoTable = preferredTable;
            viewDynamoTableButton.disabled = false;
            await viewSelectedDynamoTable();
            return;
        }

        if (data.tables.includes(previousSelection)) {
            dynamoTableSelect.value = previousSelection;
            selectedDynamoTable = previousSelection;
            viewDynamoTableButton.disabled = false;
        } else {
            selectedDynamoTable = "";
            viewDynamoTableButton.disabled = true;
        }
        setOutput(`${data.tables.length} DynamoDB table${data.tables.length === 1 ? "" : "s"} found. Select one to view its items.`);
    } catch (error) {
        setOutput(error.message);
    }
}

async function viewSelectedDynamoTable() {
    if (!selectedDynamoTable) return;
    setOutput(`Loading items from ${selectedDynamoTable}...`);
    try {
        const data = await adminRequest(`/admin/dynamodb/tables/${encodeURIComponent(selectedDynamoTable)}`);
        renderRowsTable(data.rows, data.count, `The ${selectedDynamoTable} table is empty.`);
    } catch (error) {
        setOutput(error.message);
    }
}

async function runQuery() {
    const query = document.getElementById("queryInput").value.trim();
    if (!query) {
        showNotification("Please enter a SQL query.");
        return;
    }

    setOutput("Running query...");
    try {
        const data = await adminRequest("/admin/query", {
            method: "POST",
            body: JSON.stringify({ query })
        });

        if (Array.isArray(data.rows)) {
            renderRowsTable(data.rows, data.count || data.rows.length, "Query returned no rows.");
        } else {
            document.getElementById("queryOutput").innerHTML = `
                <div class="admin-output-meta">Query executed successfully</div>
                <pre class="admin-result-json">${escapeHtml(JSON.stringify(data.result || data, null, 2))}</pre>
            `;
        }
    } catch (error) {
        setOutput(error.message);
    }
}

document.getElementById("queryInput").addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") runQuery();
});
