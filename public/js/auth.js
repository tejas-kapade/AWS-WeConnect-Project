
function parseJwt(token) {
    try {
        return JSON.parse(atob(token.split('.')[1]));
    } catch (e) {
        return null;
    }
}

function showNotification(msg) {
    const box = document.getElementById("notification");

    box.innerText = msg;
    box.classList.remove("hidden");

    setTimeout(() => {
        box.classList.add("hidden");
    }, 4000);
}

const registrationUsername = document.getElementById("email")
    ? document.getElementById("username")
    : null;

if (registrationUsername) {
    registrationUsername.addEventListener("input", () => {
        registrationUsername.value = registrationUsername.value
            .replace(/[^A-Za-z0-9,._-]/g, "")
            .slice(0, 18);
    });
}

async function login() {
    const username = document.getElementById("username").value;
    const password = document.getElementById("password").value;

    if(username == '' || password == ''){
        showNotification("Ahhh... How will I know who are you buddy? \n Please enter your username and password...");
        return;
    }

    const res = await fetch("/auth/login", {
        method: "POST",
        headers: {"Content-Type":"application/json"},
        body: JSON.stringify({ username, password })
    });

    const data = await res.json();
    console.log("data",data); // DEBUG

    if (data.token) {
        localStorage.setItem("token", data.token);

        const user = parseJwt(data.token);
        console.log("user", user); // DEBUG
        //return; // DEBUG - Remove this line after verifying token parsing
        // Role-based redirect
        if (user && user.role === "admin") {
            window.location.href = "admin.html";
            return;
        } else {
            window.location.href = "pools.html";
            return;
        }
    } 
    if(data.error == "User not found"){
        showNotification("Heyyy I could NOT find this username in my database, \nYou want to register ??");
        return;
    }
    else {
        showNotification("My dear "+username+" this password is wrong...\n Think Think I know you will find it out!!  \nError: " +data.error);
    }
}

function goRegister() {
    window.location.href = "register.html";
}

async function register() {
    const username = document.getElementById("username").value;
    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;

    if (!username || !email || !password) {
        showNotification("Please fill all the fields properly...\nNo worries it will take few seconds i bet...");
        return;
    }

    if (username.length < 3 || username.length > 18 || !/^[A-Za-z0-9,._-]+$/.test(username)) {
        showNotification("Username must be 3–18 characters and may use letters, numbers, commas, periods, hyphens, and underscores only.");
        return;
    }

    if (Array.from(email).length > 48) {
        showNotification("Email must be 48 characters or fewer.");
        return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        showNotification("Please enter a valid email address.");
        return;
    }

    const passwordLength = Array.from(password).length;
    if (passwordLength < 4 || passwordLength > 28) {
        showNotification("Password must be between 4 and 28 characters.");
        return;
    }

    const res = await fetch("/auth/register", {
        method: "POST",
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify({ username, email, password })
    });

    const data = await res.json();

    if (data.token) {
        localStorage.setItem("token", data.token);
        window.location.href = "pools.html";
        return;
    }

    showNotification(data.error || "Registration failed. Please try again.");
}

/*
const user = parseJwt(data.token);

if (user.role === "admin") {
    window.location.href = "admin.html";
} else {
    window.location.href = "pools.html";
}*/

function backToLogin() {
    window.location.href = "login.html";
}
