import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "production";

const {
    default: app,
    getRecentCommunityRatings,
    getRecentRatingsForUser,
    hashPassword,
    isValidPassword,
    normalizeEmail,
    normalizeUsername,
    verifyPassword
} = await import("./server.js");

test("normalizes email addresses and rejects malformed values", () => {
    assert.equal(normalizeEmail("  User@Example.com "), "user@example.com");
    assert.equal(normalizeEmail("not-an-email"), null);
    assert.equal(normalizeEmail("a".repeat(250) + "@example.com"), null);
});

test("normalizes usernames and rejects invalid username characters", () => {
    assert.equal(normalizeUsername("  Encore_User  "), "encore_user");
    assert.equal(normalizeUsername("ab"), null);
    assert.equal(normalizeUsername("bad username"), null);
});

test("accepts any nonempty password up to the maximum length", () => {
    assert.equal(isValidPassword("long-enough-password"), true);
    assert.equal(isValidPassword("short"), true);
    assert.equal(isValidPassword(""), false);
    assert.equal(isValidPassword("p".repeat(129)), false);
});

test("hashes passwords and only verifies the matching password", async () => {
    const hash = await hashPassword("correct-horse-battery");

    assert.notEqual(hash, "correct-horse-battery");
    assert.equal(await verifyPassword("correct-horse-battery", hash), true);
    assert.equal(await verifyPassword("wrong-password", hash), false);
    assert.equal(await verifyPassword("anything", "invalid-hash"), false);
});

test("recent ratings include only albums rated by the requested user", () => {
    const items = getRecentRatingsForUser([
        {
            slug: "album:artist:theirs",
            votes: { userA: 5 },
            updatedAt: new Date("2026-12-03T10:00:00Z")
        },
        {
            slug: "album:artist:mine",
            votes: { userA: 4, userB: 2 },
            voteUpdatedAt: { userA: new Date("2026-12-03T12:00:00Z") },
            updatedAt: new Date("2026-12-03T13:00:00Z")
        }
    ], "userA");

    assert.deepEqual(items.map(item => item.slug), [
        "album:artist:mine",
        "album:artist:theirs"
    ]);
    assert.equal(items[0].userRating, 4);
    assert.equal(items[0].average, 3);
    assert.equal(items[0].totalVotes, 2);
});

test("does not return another user's ratings or return items without an identity", () => {
    const documents = [{
        slug: "album:artist:only-theirs",
        votes: { userA: 5 }
    }];

    assert.deepEqual(getRecentRatingsForUser(documents, "userB"), []);
    assert.deepEqual(getRecentRatingsForUser(documents, null), []);
});

test("includes legacy ratings for a linked Supabase identity", () => {
    const items = getRecentRatingsForUser([{
        slug: "album:artist:legacy",
        votes: { oldAccountId: 5 }
    }], "supabase-user-id", "oldAccountId");

    assert.equal(items.length, 1);
    assert.equal(items[0].userRating, 5);
});

test("private ratings appear only in the owner's ratings and not community ratings", () => {
    const documents = [
        {
            slug: "album:artist:private",
            votes: {},
            privateVotes: { userA: 5 },
            voteUpdatedAt: { userA: new Date("2026-12-03T12:00:00Z") }
        },
        {
            slug: "album:artist:shared",
            votes: { userB: 3 },
            privateVotes: { userA: 4 },
            voteUpdatedAt: {
                userA: new Date("2026-12-03T11:00:00Z"),
                userB: new Date("2026-12-03T10:00:00Z")
            }
        }
    ];

    const personal = getRecentRatingsForUser(documents, "userA");
    assert.deepEqual(personal.map(item => [item.slug, item.userRating, item.isPublic]), [
        ["album:artist:private", 5, false],
        ["album:artist:shared", 4, false]
    ]);

    const community = getRecentCommunityRatings(documents);
    assert.deepEqual(community.map(item => [item.slug, item.average, item.totalVotes]), [
        ["album:artist:shared", 3, 1]
    ]);
});

test("community recent ratings include all rated albums, ordered by latest rating", () => {
    const items = getRecentCommunityRatings([
        {
            slug: "album:artist:older",
            votes: { userA: 5 },
            updatedAt: new Date("2026-12-03T10:00:00Z")
        },
        {
            slug: "album:artist:newer",
            votes: { userA: 4, userB: 2 },
            album: {
                title: "Newer",
                artist: "Artist",
                artwork: "https://i.discogs.com/cover.jpg",
                discogsId: 12345
            },
            updatedAt: new Date("2026-12-03T12:00:00Z")
        },
        {
            slug: "album:artist:unrated",
            votes: {}
        }
    ]);

    assert.deepEqual(items.map(item => item.slug), [
        "album:artist:newer",
        "album:artist:older"
    ]);
    assert.equal(items[0].userRating, null);
    assert.equal(items[0].average, 3);
    assert.equal(items[0].totalVotes, 2);
    assert.equal(items[0].album.artwork, "https://i.discogs.com/cover.jpg");
    assert.equal(items[0].album.discogsId, 12345);
});

test("guest rating visibility defaults to public and private writes require an account", async t => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    const previousAnonKey = process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_PUBLISHABLE_KEY;
    delete process.env.SUPABASE_ANON_KEY;

    const server = app.listen(0);
    await new Promise(resolve => server.once("listening", resolve));
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }).finally(() => {
        if (previousUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = previousUrl;
        if (previousKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
        else process.env.SUPABASE_PUBLISHABLE_KEY = previousKey;
        if (previousAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
        else process.env.SUPABASE_ANON_KEY = previousAnonKey;
    }));

    const { port } = server.address();
    const ratingUrl = `http://127.0.0.1:${port}/api/ratings/album:visibility:public`;
    const publicResponse = await fetch(ratingUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            userId: "guest-user",
            rating: 4,
            album: { title: "Visibility", artist: "Artist", discogsId: 12345 }
        })
    });
    assert.equal(publicResponse.status, 200);
    assert.equal((await publicResponse.json()).isPublic, true);

    const recentResponse = await fetch(`http://127.0.0.1:${port}/api/ratings/recent`);
    const recentRatings = await recentResponse.json();
    assert.equal(
        recentRatings.find(item => item.slug === "album:visibility:public").album.discogsId,
        12345
    );

    const privateResponse = await fetch(ratingUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "guest-user", rating: 2, isPublic: false })
    });
    assert.equal(privateResponse.status, 401);
    assert.match((await privateResponse.json()).error, /Sign in to keep ratings private/);
});

test("personal ratings page and API reject anonymous visitors", async t => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    process.env.SUPABASE_URL = "https://test-project.supabase.co";
    process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";

    const server = app.listen(0);
    await new Promise(resolve => server.once("listening", resolve));
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }).finally(() => {
        if (previousUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = previousUrl;
        if (previousKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
        else process.env.SUPABASE_PUBLISHABLE_KEY = previousKey;
    }));

    const { port } = server.address();
    const pageResponse = await fetch(`http://127.0.0.1:${port}/my-ratings.html`, {
        redirect: "manual"
    });
    assert.equal(pageResponse.status, 302);
    assert.equal(pageResponse.headers.get("location"), "/login.html?returnTo=my-ratings.html");
    assert.equal(pageResponse.headers.get("cache-control"), "private, no-store");

    const apiResponse = await fetch(`http://127.0.0.1:${port}/api/ratings/mine`);
    assert.equal(apiResponse.status, 401);
    assert.equal(apiResponse.headers.get("cache-control"), "private, no-store");

    const deleteResponse = await fetch(`http://127.0.0.1:${port}/api/ratings/album:artist:protected`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "another-user" })
    });
    assert.equal(deleteResponse.status, 401);
    assert.equal(deleteResponse.headers.get("cache-control"), "private, no-store");
});

test("auth endpoints explain when Supabase configuration is missing", async t => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    const previousAnonKey = process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_PUBLISHABLE_KEY;
    delete process.env.SUPABASE_ANON_KEY;

    const server = app.listen(0);
    await new Promise(resolve => server.once("listening", resolve));
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }).finally(() => {
        if (previousUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = previousUrl;
        if (previousKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
        else process.env.SUPABASE_PUBLISHABLE_KEY = previousKey;
        if (previousAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
        else process.env.SUPABASE_ANON_KEY = previousAnonKey;
    }));

    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/api/auth/me`);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /Supabase is not configured/);
});
