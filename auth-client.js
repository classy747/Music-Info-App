const authForm = document.querySelector("[data-auth-form]");
const authMessage = document.getElementById("authMessage");
const authNav = document.getElementById("authNav");
const ratingsNav = document.getElementById("ratingsNav");
const profileMenu = document.getElementById("profileMenu");
const profileDropdown = document.getElementById("profileDropdown");
const profileName = document.getElementById("profileName");
const logoutButton = document.getElementById("logoutButton");

function showAuthMessage(message) {
    if (!authMessage) return;
    authMessage.textContent = message;
    authMessage.hidden = false;
}

if (new URLSearchParams(window.location.search).get("authError") === "email-confirmation") {
    showAuthMessage("That email confirmation link is invalid or expired. Please try again.");
}

async function postAuthRequest(endpoint, payload) {
    const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
        throw new Error(data.error || "The account request could not be completed.");
    }

    return data;
}

if (authForm) {
    authForm.addEventListener("submit", async event => {
        event.preventDefault();
        authMessage.hidden = true;

        const formData = new FormData(authForm);
        const mode = authForm.dataset.authForm;
        const email = String(formData.get("email") || "");
        const password = String(formData.get("password") || "");
        const legacyAccountLink = authForm.querySelector(".legacy-account-link");
        const shouldLinkLegacyAccount = legacyAccountLink?.open === true;
        const submitButton = authForm.querySelector('button[type="submit"]');
        const submitLabel = submitButton.querySelector("span");
        const originalButtonText = submitLabel?.textContent || submitButton.textContent;

        if (mode === "register" && password !== formData.get("confirmPassword")) {
            showAuthMessage("The passwords do not match.");
            return;
        }

        submitButton.disabled = true;
        const loadingText = mode === "register" ? "Creating account..." : "Logging in...";
        if (submitLabel) {
            submitLabel.textContent = loadingText;
        } else {
            submitButton.textContent = loadingText;
        }

        try {
            const data = await postAuthRequest(`/api/auth/${mode}`, {
                email,
                password,
                rememberMe: formData.get("rememberMe") === "on",
                legacyUsername: shouldLinkLegacyAccount ? formData.get("legacyUsername") : null,
                legacyPassword: shouldLinkLegacyAccount ? formData.get("legacyPassword") : null
            });
            if (mode === "register" && data.confirmationRequired) {
                showAuthMessage("Account created. Check your email to confirm it before logging in.");
                return;
            }

            const returnTo = new URLSearchParams(window.location.search).get("returnTo");
            window.location.assign(returnTo === "my-ratings.html" ? returnTo : "index.html");
        } catch (error) {
            showAuthMessage(
                error instanceof TypeError
                    ? "Could not connect to Encore. Please try again."
                    : error.message
            );
        } finally {
            submitButton.disabled = false;
            if (submitLabel) {
                submitLabel.textContent = originalButtonText;
            } else {
                submitButton.textContent = originalButtonText;
            }
        }
    });
}

async function updateAuthNavigation() {
    if (!authNav) return;

    try {
        const response = await fetch("/api/auth/me", { credentials: "same-origin" });
        if (!response.ok) {
            throw new Error("Could not check the account session.");
        }

        const { user } = await response.json();
        if (!user) return;

        if (ratingsNav) ratingsNav.hidden = false;
        authNav.textContent = user.displayName || user.email || "Account";
        authNav.href = "#profileDropdown";
        authNav.title = `Signed in as ${user.email}`;
        authNav.dataset.signedIn = "true";
        authNav.setAttribute("aria-haspopup", "true");
        authNav.setAttribute("aria-expanded", "false");
        profileName.textContent = user.email;
    } catch (error) {
        console.error("Could not load account status:", error);
        authNav.textContent = "Account unavailable";
        authNav.title = "Could not check account status. Please refresh.";
    }
}

if (authNav && profileMenu && profileDropdown && profileName && logoutButton) {
    updateAuthNavigation();

    authNav.addEventListener("click", event => {
        if (authNav.dataset.signedIn !== "true") return;

        event.preventDefault();
        profileDropdown.hidden = !profileDropdown.hidden;
        authNav.setAttribute("aria-expanded", String(!profileDropdown.hidden));
    });

    document.addEventListener("click", event => {
        if (!profileMenu.contains(event.target)) {
            profileDropdown.hidden = true;
            authNav.setAttribute("aria-expanded", "false");
        }
    });

    document.addEventListener("keydown", event => {
        if (event.key === "Escape" && !profileDropdown.hidden) {
            profileDropdown.hidden = true;
            authNav.setAttribute("aria-expanded", "false");
            authNav.focus();
        }
    });

    logoutButton.addEventListener("click", async () => {
        logoutButton.disabled = true;
        try {
            const response = await fetch("/api/auth/logout", {
                method: "POST",
                credentials: "same-origin"
            });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(data.error || "Could not log out.");
            }

            window.location.reload();
        } catch (error) {
            console.error("Could not log out:", error);
            window.alert(error.message);
            logoutButton.disabled = false;
        }
    });
}
