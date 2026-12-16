const token = localStorage.getItem("token");
const poolId = localStorage.getItem("poolId");
const poolName = localStorage.getItem("poolName");
const poolCode = localStorage.getItem("poolCode");

console.log("pool name", poolName); 
//const db = require("./config/db");

const socket = window.weConnectSocket || io({
    auth: { token }
});

const messagesDiv = document.getElementById("messages");
const chatStatus = document.getElementById("chatStatus");
let isInitialHistoryLoading = true;
let isLoadingOlderMessages = false;
let hasOlderMessages = false;
let olderMessagesCursor = null;
const pendingLiveMessages = [];
const displayedMessageIds = new Set();

socket.on("connect", () => {
    socket.emit("join_pool", poolId);
});

// receive messages
socket.on("receive_message", (data) => {
    if (isInitialHistoryLoading) {
        pendingLiveMessages.push(data);
        return;
    }

    const wasAtBottom = messagesDiv.scrollHeight - messagesDiv.scrollTop - messagesDiv.clientHeight < 80;
    addMessage({
        id: data.messageId,
        username: data.username,
        message: data.message,
        time: data.time || new Date()
    }, true, wasAtBottom);
});

loadOldMessages();
/*
socket.on("online_count", (count) => {
    document.getElementById("onlineCount").innerText = " online:" + count ;
});*/

function sendMessage() {
    const input = document.getElementById("msgInput");
    const sendButton = document.getElementById("sendButton");
    const message = input.value;
    if (message.trim() === "" || sendButton.disabled) return;

    sendButton.disabled = true;
    socket.timeout(8000).emit("send_message", { poolId, message }, (timeoutError, response) => {
        sendButton.disabled = false;

        if (timeoutError) {
            showChatStatus("Message delivery timed out. Please try again.");
            return;
        }

        if (!response || !response.ok) {
            const waitSeconds = response?.retryAfterMs
                ? Math.ceil(response.retryAfterMs / 1000)
                : null;
            showChatStatus(waitSeconds
                ? `${response.error} Try again in ${waitSeconds} second${waitSeconds === 1 ? "" : "s"}.`
                : (response?.error || "Message could not be sent. Please try again."));
            return;
        }

        if (input.value === message) input.value = "";
        chatStatus.hidden = true;
    });
}

function showChatStatus(message) {
    chatStatus.textContent = message;
    chatStatus.hidden = false;
}

function formatTime(dateString) {
    const date = parseMessageDate(dateString);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function parseMessageDate(value) {
    // MySQL timestamps arrive as "YYYY-MM-DD HH:mm:ss"; treat them as local time.
    return new Date(typeof value === "string" ? value.replace(" ", "T") : value);
}

function getDateKey(date) {
    return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function formatMessageDate(date) {
    return date.toLocaleDateString([], {
        day: "numeric",
        month: "long",
        year: "numeric"
    });
}

function createMessageElement(data, animate = false) {
    const messageDate = parseMessageDate(data.time);
    if (Number.isNaN(messageDate.getTime())) return null;

    const div = document.createElement("div");
    const myUsername = parseJwt(token).username;
    div.id = "msg-container";
    div.dataset.dateKey = getDateKey(messageDate);
    if (data.id) div.dataset.messageId = String(data.id);

    if (data.username === myUsername) {
        div.className = "message right";
    } else {
        div.className = "message left";
    }
    if (animate) div.classList.add("message-pop-in");

    const username = document.createElement("strong");
    username.className = "msg-username";
    username.textContent = data.username;

    const body = document.createElement("div");
    body.className = "msg-body";
    body.textContent = data.message;

    const time = document.createElement("small");
    time.className = "msg-time";
    time.textContent = formatTime(data.time);

    div.append(username, body, time);
    return div;
}

function createDateDivider(date) {
    const divider = document.createElement("div");
    divider.className = "date-divider";
    divider.dataset.dateKey = getDateKey(date);
    const label = document.createElement("span");
    label.textContent = formatMessageDate(date);
    divider.appendChild(label);
    return divider;
}

function addMessage(data, animate = false, scrollToBottom = true) {
    const messageId = data.id ? String(data.id) : null;
    if (messageId && displayedMessageIds.has(messageId)) return;

    const messageElement = createMessageElement(data, animate);
    if (!messageElement) return;
    const messageDate = parseMessageDate(data.time);

    const dateKey = getDateKey(messageDate);
    if (messagesDiv.dataset.currentDateKey !== dateKey) {
        messagesDiv.appendChild(createDateDivider(messageDate));
        messagesDiv.dataset.currentDateKey = dateKey;
    }

    messagesDiv.appendChild(messageElement);
    if (messageId) displayedMessageIds.add(messageId);
    if (scrollToBottom) messagesDiv.scrollTop = messagesDiv.scrollHeight;
}

function prependMessages(olderMessages) {
    if (!olderMessages.length) return;

    const existingFirstMessage = messagesDiv.querySelector(".message");
    const existingFirstDateKey = existingFirstMessage?.dataset.dateKey;
    const firstOlderDate = parseMessageDate(olderMessages[0].created_at);
    const firstOlderDateKey = getDateKey(firstOlderDate);
    const mergeFirstDate = firstOlderDateKey === existingFirstDateKey;
    const fragment = document.createDocumentFragment();
    let pageDateKey = null;

    olderMessages.forEach((message) => {
        const id = message.id ? String(message.id) : null;
        if (id && displayedMessageIds.has(id)) return;

        const messageDate = parseMessageDate(message.created_at);
        const dateKey = getDateKey(messageDate);
        if (dateKey !== pageDateKey) {
            fragment.appendChild(createDateDivider(messageDate));
            pageDateKey = dateKey;
        }

        const messageElement = createMessageElement({
            id,
            username: message.username,
            message: message.message,
            time: message.created_at
        });
        if (messageElement) {
            fragment.appendChild(messageElement);
            if (id) displayedMessageIds.add(id);
        }
    });

    if (mergeFirstDate && messagesDiv.firstElementChild?.classList.contains("date-divider")) {
        messagesDiv.firstElementChild.remove();
    }
    messagesDiv.insertBefore(fragment, messagesDiv.firstChild);
}

//helper to parse JWT token and get username
function parseJwt(token) {
    return JSON.parse(atob(token.split('.')[1]));
}   

async function fetchMessagePage(cursor = null) {
    const query = cursor ? `?before=${encodeURIComponent(cursor)}` : "";
    const response = await fetch(`/messages/${encodeURIComponent(poolId)}${query}`, {
        headers: {
            Authorization: "Bearer " + token
        }
    });

    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not load messages.");
    return data;
}

async function loadOldMessages() {
    try {
        const page = await fetchMessagePage();
        messagesDiv.replaceChildren();
        messagesDiv.dataset.currentDateKey = "";
        displayedMessageIds.clear();

        page.messages.forEach((message) => addMessage({
            id: message.id,
            username: message.username,
            message: message.message,
            time: message.created_at
        }, false, false));

        olderMessagesCursor = page.nextCursor;
        hasOlderMessages = page.hasMore;
        isInitialHistoryLoading = false;

        pendingLiveMessages.splice(0).forEach((data) => addMessage({
            id: data.messageId,
            username: data.username,
            message: data.message,
            time: data.time || new Date()
        }, true, false));

        // Start at the newest message without triggering smooth-scroll animation.
        // Older pages are requested only after the user scrolls to the top.
        messagesDiv.style.scrollBehavior = "auto";
        messagesDiv.scrollTop = messagesDiv.scrollHeight;
        requestAnimationFrame(() => messagesDiv.style.removeProperty("scroll-behavior"));
    } catch (error) {
        isInitialHistoryLoading = false;
        pendingLiveMessages.splice(0).forEach((data) => addMessage({
            id: data.messageId,
            username: data.username,
            message: data.message,
            time: data.time || new Date()
        }, true));
        showChatStatus(error.message || "Could not load messages. Please refresh the chat.");
    }
}

async function loadMoreOlderMessages() {
    if (!hasOlderMessages || isLoadingOlderMessages || !olderMessagesCursor) return;

    isLoadingOlderMessages = true;
    const previousHeight = messagesDiv.scrollHeight;
    const previousTop = messagesDiv.scrollTop;
    // Keep the current viewport anchored while older messages are inserted.
    // The stylesheet's smooth scrolling would otherwise animate the correction.
    messagesDiv.style.scrollBehavior = "auto";

    try {
        do {
            const page = await fetchMessagePage(olderMessagesCursor);
            prependMessages(page.messages);
            olderMessagesCursor = page.nextCursor;
            hasOlderMessages = page.hasMore;
            messagesDiv.scrollTop = previousTop + (messagesDiv.scrollHeight - previousHeight);
        } while (hasOlderMessages && messagesDiv.scrollHeight <= messagesDiv.clientHeight);
    } catch (error) {
        showChatStatus(error.message || "Could not load older messages.");
    } finally {
        isLoadingOlderMessages = false;
        requestAnimationFrame(() => messagesDiv.style.removeProperty("scroll-behavior"));
    }
}

messagesDiv.addEventListener("scroll", () => {
    if (messagesDiv.scrollTop <= 24) loadMoreOlderMessages();
});

//Key Support for Enter key to send message
document.getElementById("msgInput").addEventListener("keypress", function(e) {
    if (e.key === "Enter") {
        sendMessage();
    }
});

//Logout function
function logout() {
    localStorage.clear();
    window.location.href = "login.html";
}

function exitChat() {
    localStorage.removeItem("poolId");
    window.location.href = "pools.html";
}

//Display pool name
document.getElementById("poolName").innerText = poolName;
document.getElementById("poolCode").innerText = "Pool Code: " + (poolCode || "—");

