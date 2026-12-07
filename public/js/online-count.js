const onlineCountToken = localStorage.getItem("token");

if (onlineCountToken && typeof io === "function") {
    window.weConnectSocket = io({
        auth: { token: onlineCountToken }
    });

    window.weConnectSocket.on("online_count", (count) => {
        document.querySelectorAll("[data-online-count]").forEach((element) => {
            element.textContent = count;
        });
    });
}
