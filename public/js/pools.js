const token = localStorage.getItem("token");
//console.log("Token:", token); // DEBUG
function parseJwt(token) {
    return JSON.parse(atob(token.split('.')[1]));
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}
//If no token, show notification and redirect to login
if(!token){
    showNotification("Unautohrized! [No Token found] Redirecting to login...");
    setTimeout(() => {
        window.location.href = "login.html";
    }, 3000);
}

const user = parseJwt(token);
document.getElementById("username").innerText = user.username;

function showNotification(msg) {
    const box = document.getElementById("notification");

    box.innerText = msg;
    box.classList.remove("hidden");

    setTimeout(() => {
        box.classList.add("hidden");
    }, 4000);
}

/* OLD LOGIN LOGIC
async function loadPools() {
    const res = await fetch("/pools", {
        headers: {
            Authorization: "Bearer " + token
        }
    });

    const pools = await res.json();

    const container = document.getElementById("poolsContainer");

    pools.forEach(pool => {
        const div = document.createElement("div");
        div.className = "pool-box";

        div.innerHTML = `
            <h3>${pool.name}</h3>
            <input type="password" placeholder="Enter password" id="pass-${pool.id}">
            <button onclick="join(${pool.id})">Join</button>
        `;

        container.appendChild(div);
    });
}
    */

//New login logic with error handling and debug logs
async function loadPools() {
    const res = await fetch("/pools", {
        headers: {
            Authorization: "Bearer " + token
        }
    });

    const data = await res.json();

    //console.log("Pools:", data); // DEBUG

    if (!Array.isArray(data)) {
        //alert("Error loading pools");
        showNotification("ERROR LOADING POOLS: " + data.error +"  //Try Login again");
        return;
    }

    const container = document.getElementById("poolsContainer");
    document.getElementById("poolCount").textContent = data.length;
    container.replaceChildren();

    data.forEach((pool, index) => {
        const div = document.createElement("div");
        const user = parseJwt(token);
        div.className = "pool-box pool-enter";
        div.style.animationDelay = `${Math.min(index * 80, 640)}ms`;
        div.dataset.poolCode = pool.code;

        div.innerHTML = `
    <div class="pool-header">
        <div class="pool-title">
            <h3>${escapeHtml(pool.name)}</h3>
            <div class="pool-code">Pool Code: ${escapeHtml(pool.code)}</div>
        </div>
        ${
            pool.created_by === user.id
            ? `<button class="delete-btn" onclick="deletePool(${pool.id}, '${pool.name}')">✖</button>`
            : ""
        }
    </div>

    <input type="password" id="pass-${pool.id}" placeholder="Password">
    <button type="button" class="join-pool-btn">Join</button>
    <div class="pool-creator">Created by: ${escapeHtml(pool.creator_username || "Unknown")}</div>
`;

        div.querySelector(".join-pool-btn").addEventListener("click", () => {
            join(pool.id, pool.name, pool.code);
        });
        const deleteButton = div.querySelector(".delete-btn");
        if (deleteButton) {
            deleteButton.addEventListener("click", () => deletePool(pool.id, pool.name));
            deleteButton.removeAttribute("onclick");
        }

        container.appendChild(div);
    });

    applyPoolSearch();
}

const poolCodeInput = document.getElementById("poolCodeInput");
const poolSearchMessage = document.getElementById("poolSearchMessage");
const clearPoolSearchButton = document.getElementById("clearPoolSearchButton");
const stickyLogoutButton = document.getElementById("stickyLogoutButton");
const poolsTopBar = document.querySelector("body.pools-page .top-bar");

function updateStickyLogoutVisibility() {
    const shouldShow = poolsTopBar.getBoundingClientRect().bottom <= 0;
    stickyLogoutButton.classList.toggle("is-visible", shouldShow);
    stickyLogoutButton.disabled = !shouldShow;
    stickyLogoutButton.setAttribute("aria-hidden", String(!shouldShow));
}

window.addEventListener("scroll", updateStickyLogoutVisibility, { passive: true });
window.addEventListener("resize", updateStickyLogoutVisibility);
updateStickyLogoutVisibility();

poolCodeInput.addEventListener("input", () => {
    poolCodeInput.value = poolCodeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
    poolSearchMessage.hidden = true;
});

poolCodeInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") searchPoolsByCode();
});

document.getElementById("searchPoolButton").addEventListener("click", searchPoolsByCode);
document.getElementById("refreshPoolsButton").addEventListener("click", () => window.location.reload());
clearPoolSearchButton.addEventListener("click", clearPoolSearch);

function applyPoolSearch() {
    const code = poolCodeInput.value;
    const container = document.getElementById("poolsContainer");
    const poolCards = [...container.querySelectorAll(".pool-box")];

    if (!code) {
        container.classList.remove("pool-search-result");
        poolCards.forEach((card) => {
            card.hidden = false;
        });
        poolSearchMessage.hidden = true;
        return;
    }

    const matchingCard = poolCards.find((card) => card.dataset.poolCode === code);

    poolCards.forEach((card) => {
        card.hidden = Boolean(code) && card !== matchingCard;
    });

    if (!matchingCard) {
        container.classList.remove("pool-search-result");
        poolSearchMessage.textContent = "This Code Does NOT belong to any Pool";
        poolSearchMessage.hidden = false;
    } else {
        container.classList.add("pool-search-result");
        poolSearchMessage.hidden = true;
        matchingCard.scrollIntoView({ behavior: "smooth", block: "center" });
    }
}

function searchPoolsByCode() {
    const code = poolCodeInput.value;
    clearPoolSearchButton.hidden = false;

    if (code.length !== 5) {
        document.getElementById("poolsContainer").classList.remove("pool-search-result");
        document.querySelectorAll("#poolsContainer .pool-box").forEach((card) => {
            card.hidden = true;
        });
        poolSearchMessage.textContent = "Enter a 5-character pool code to search.";
        poolSearchMessage.hidden = false;
        return;
    }

    applyPoolSearch();
}

function clearPoolSearch() {
    poolCodeInput.value = "";
    document.getElementById("poolsContainer").classList.remove("pool-search-result");
    poolSearchMessage.hidden = true;
    clearPoolSearchButton.hidden = true;
    document.querySelectorAll("#poolsContainer .pool-box").forEach((card) => {
        card.hidden = false;
    });
}


async function join(poolId, poolName, poolCode) {
    const password = document.getElementById(`pass-${poolId}`).value;
    console.log(poolId, poolName);
    if (password == ''){
        showNotification("Opening doors without keys ??? Enter password then sneak what's there :)");
        return;
    }

    const res = await fetch("/pools/join", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + token
        },
        body: JSON.stringify({ poolId, password })
    });

    const data = await res.json();

    console.log("JOIN RESPONSE:", data);

    // ALWAYS ENTER CHAT IF SUCCESS OR ALREADY JOINED
    if (data.poolId) {
        localStorage.setItem("poolId", poolId);
        localStorage.setItem("poolName", poolName);
        localStorage.setItem("poolCode", poolCode);
        window.location.href = "chat.html";
    } else {
        //alert(data.error || "Join failed");
        showNotification("Even I forgot keys sometimes it's natural \n Error:"+data.error || "Join failed");
    }
}



async function createPool() {
    const name = document.getElementById("poolName").value;
    const password = document.getElementById("poolPass").value;

    if (!name.trim() || password === "") {
        showNotification("Please enter pool name and password, buddy...\n Or you want to create a ghost room that no one can see??? hm........");
        return;
    }

    if (Array.from(name).length > 18) {
        showNotification("Pool names can be no longer than 18 characters, including spaces.");
        return;
    }

    showNotification(`Your pool "${name}" will be created shortly...`);

    setTimeout(async () => {
      try {
        const res = await fetch("/pools/create", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer " + token
            },
            body: JSON.stringify({ name, password })
        });

        const data = await res.json();

        if (data.message) {
            location.reload(); // clean reload avoids duplicates
        } else {
            if (data.code === "POOL_LIMIT_REACHED") {
                updatePoolCreationCount(data.createdPoolCount, data.poolLimit);
                document.getElementById("createModal").classList.remove("active");
            }
            showNotification(data.error);
        }
      } catch (error) {
        showNotification("Pool creation failed. Please check your connection and try again.");
      }
    }, 1500);
}

/*
async function deletePool(poolId, poolName) {
    const confirmDelete = confirm("Are you sure to delete POOL? All chats will be deleted, Cannot be retrieved!");
    document.getElementById("deleteModal").classList.add("active");
    console.log("Delete Pool ID:", poolId); // DEBUG

    if (!confirmDelete) return;

    const res = await fetch(`/pools/${poolId}`, {
        method: "DELETE",
        headers: {
            Authorization: "Bearer " + token
        }
    });

    const data = await res.json();

    if (data.message) {
        showNotification("Pool deleted");
        location.reload();
    } else {
        alert(data.error);
    }
}
    */

function toggleCreatePanel() {
    const modal = document.getElementById("createModal");
    if (modal.classList.contains("active")) {
        modal.classList.remove("active");
        return;
    }

    loadPoolCreationCount();
}

async function loadPoolCreationCount() {
    const createButton = document.querySelector(".top-actions .pools-primary-btn");
    createButton.disabled = true;

    try {
        const response = await fetch("/pools/created/count", {
            headers: { Authorization: "Bearer " + token }
        });
        const data = await response.json();

        if (!response.ok) {
            showNotification(data.error || "Could not load your pool count.");
            return;
        }

        updatePoolCreationCount(data.count, data.limit);

        if (data.count >= data.limit) {
            showNotification(`Pool limit reached (${data.count}/${data.limit}). You cannot create more pools.`);
            return;
        }

        document.getElementById("createModal").classList.add("active");
    } catch (error) {
        showNotification("Could not load your pool count. Please try again.");
    } finally {
        createButton.disabled = false;
    }
}

function updatePoolCreationCount(count, limit) {
    document.getElementById("createdPoolCount").textContent = count;
    document.getElementById("createdPoolLimit").textContent = limit;
}

function closeDeleteModal() {
    document.getElementById("deleteModal").classList.add("active");
}

function logout() {
    localStorage.clear();
    window.location.href = "login.html";
}


//DELETE POOL MODEL--------------------------------------------------------
let deletePoolId = null;
let deletePoolName = "";

function deletePool(poolId, poolName) {
    deletePoolId = poolId;
    deletePoolName = poolName;

    document.getElementById("deleteText").innerHTML =
        `Confirm Delete pool: "${poolName}"? <br><br> <p style="color:tomato;">All chats will be deleted permanently!</p>`;

    //document.getElementById("deleteModal").classList.remove("hidden");
    document.getElementById("deleteModal").classList.add("active");
}

function closeDeleteModal() {
    document.getElementById("deleteModal").classList.remove("active");
}


//CONFIRM DELETE WITH NOTIFICATION AND DELAY FOR BETTER UX--------------------

async function confirmDelete() {
    closeDeleteModal();

    showNotification(`Your pool "${deletePoolName}" will be deleted shortly...`);

    setTimeout(async () => {
        const res = await fetch(`/pools/${deletePoolId}`, {
            method: "DELETE",
            headers: {
                Authorization: "Bearer " + token
            }
        });

        const data = await res.json();

        if (data.message) {
            location.reload();
        } else {
            showNotification(data.error);
        }
    }, 1500);
}

//Calling Functions --------------------------------------------------------
loadPools();
