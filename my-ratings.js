const ratingsMessage = document.getElementById("ratingsMessage");
const myRatingsGrid = document.getElementById("myRatingsGrid");
const ratingsToolbar = document.getElementById("ratingsToolbar");
const selectRatingsButton = document.getElementById("selectRatingsButton");
const removeSelectedButton = document.getElementById("removeSelectedButton");
const selectedRatingSlugs = new Set();
const ratingCards = new Map();
let selectionMode = false;

function createMyRatingCard(item) {
    const slugParts = String(item.slug || "").replace(/^album[:_-]+/i, "").split(":");
    const title = item.album?.title || slugParts.at(-1) || "Untitled album";
    const artist = item.album?.artist || slugParts.slice(0, -1).join(":") || "Unknown artist";
    const card = document.createElement("article");
    card.className = "my-rating-card";

    const artwork = document.createElement("img");
    artwork.src = item.album?.artwork || "/img/placeholder.png";
    artwork.alt = `${title} cover`;
    artwork.loading = "lazy";
    artwork.addEventListener("error", () => {
        artwork.src = "/img/placeholder.png";
    }, { once: true });

    const albumTitle = document.createElement("h2");
    albumTitle.textContent = title;

    const artistName = document.createElement("p");
    artistName.textContent = artist;

    const score = document.createElement("p");
    score.className = "my-rating-score";
    score.textContent = `Your rating: ${Number(item.userRating).toFixed(1)}/5`;

    const selectButton = document.createElement("button");
    selectButton.className = "my-rating-select";
    selectButton.type = "button";
    selectButton.textContent = "Select";
    selectButton.setAttribute("aria-pressed", "false");
    selectButton.hidden = !selectionMode;
    selectButton.setAttribute("aria-label", `Select ${title} by ${artist}`);
    selectButton.addEventListener("click", () => {
        const isSelected = selectedRatingSlugs.has(item.slug);
        if (isSelected) {
            selectedRatingSlugs.delete(item.slug);
        } else {
            selectedRatingSlugs.add(item.slug);
        }
        updateSelectionControls();
        updateRatingCardSelection(item.slug, !isSelected);
    });

    card.append(artwork, selectButton, albumTitle, artistName, score);
    ratingCards.set(item.slug, card);
    return card;
}

function updateRatingCardSelection(slug, isSelected) {
    const card = ratingCards.get(slug);
    const selectButton = card?.querySelector(".my-rating-select");
    if (!card || !selectButton) return;

    card.classList.toggle("selected", isSelected);
    selectButton.classList.toggle("selected", isSelected);
    selectButton.textContent = isSelected ? "Selected" : "Select";
    selectButton.setAttribute("aria-pressed", String(isSelected));
    selectButton.setAttribute(
        "aria-label",
        `${isSelected ? "Deselect" : "Select"} ${card.querySelector("h2").textContent} by ${card.querySelector("p").textContent}`
    );
}

function updateSelectionControls() {
    ratingsToolbar.hidden = ratingCards.size === 0;
    myRatingsGrid.classList.toggle("is-selecting", selectionMode);
    selectRatingsButton.textContent = selectionMode ? "Cancel selection" : "Select albums";
    selectRatingsButton.setAttribute("aria-pressed", String(selectionMode));
    removeSelectedButton.hidden = !selectionMode;
    removeSelectedButton.disabled = selectedRatingSlugs.size === 0;
    removeSelectedButton.textContent = selectedRatingSlugs.size
        ? `Remove selected (${selectedRatingSlugs.size})`
        : "Remove selected";

    ratingCards.forEach((card, slug) => {
        const selectButton = card.querySelector(".my-rating-select");
        selectButton.hidden = !selectionMode;
        updateRatingCardSelection(slug, selectedRatingSlugs.has(slug));
    });
}

function setSelectionMode(enabled) {
    selectionMode = enabled;
    if (!enabled) selectedRatingSlugs.clear();
    updateSelectionControls();
}

selectRatingsButton.addEventListener("click", () => {
    setSelectionMode(!selectionMode);
});

removeSelectedButton.addEventListener("click", async () => {
    const slugs = [...selectedRatingSlugs];
    if (!slugs.length) return;

    const confirmation = slugs.length === 1
        ? "Remove this album from your ratings?"
        : `Remove these ${slugs.length} albums from your ratings?`;
    if (!window.confirm(confirmation)) return;

    removeSelectedButton.disabled = true;
    selectRatingsButton.disabled = true;
    ratingsMessage.textContent = "";

    const results = await Promise.allSettled(slugs.map(async slug => {
        const response = await fetch(`/api/ratings/${encodeURIComponent(slug)}`, {
            method: "DELETE",
            credentials: "same-origin"
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(data.error || "Could not remove this rating.");
        }
        return slug;
    }));

    const removedSlugs = [];
    let failedCount = 0;
    results.forEach((result, index) => {
        if (result.status === "fulfilled") {
            removedSlugs.push(slugs[index]);
            return;
        }
        failedCount += 1;
        console.error(`Could not remove rating for ${slugs[index]}:`, result.reason);
    });

    removedSlugs.forEach(slug => {
        selectedRatingSlugs.delete(slug);
        ratingCards.get(slug)?.remove();
        ratingCards.delete(slug);
    });

    if (failedCount === 0) {
        ratingsMessage.textContent = "";
    } else {
        ratingsMessage.textContent = removedSlugs.length
            ? "Some ratings could not be removed. Please try again."
            : "Could not remove the selected ratings. Please try again.";
    }

    if (ratingCards.size === 0) {
        ratingsMessage.textContent = "You haven't rated any albums yet.";
        setSelectionMode(false);
    } else if (selectedRatingSlugs.size === 0 && failedCount === 0) {
        setSelectionMode(false);
    } else {
        selectRatingsButton.disabled = false;
        updateSelectionControls();
    }
});

async function loadMyRatings() {
    try {
        const response = await fetch("/api/ratings/mine", {
            credentials: "same-origin"
        });

        if (response.status === 401) {
            window.location.assign("/login.html?returnTo=my-ratings.html");
            return;
        }
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(data.error || "Could not load your ratings.");
        }

        const items = await response.json();
        myRatingsGrid.replaceChildren(...items.map(createMyRatingCard));
        updateSelectionControls();
        ratingsMessage.textContent = items.length
            ? ""
            : "You haven't rated any albums yet.";
    } catch (error) {
        console.error("Could not load personal ratings:", error);
        ratingsMessage.textContent = error.message || "Could not load your ratings.";
    }
}

loadMyRatings();
