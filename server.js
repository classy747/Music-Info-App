import express from "express";
import { createServerClient } from "@supabase/ssr";
import path from "path";
import { fileURLToPath } from "url";
import { MongoClient } from "mongodb";
import {
    randomBytes,
    scrypt as scryptCallback,
    timingSafeEqual
} from "node:crypto";
import { promisify } from "node:util";

const app = express();
app.use(express.json({ limit: "16kb" }));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const discogsResponseCache = new Map();
const pendingDiscogsRequests = new Map();
const discogsCacheTtlMs = 10 * 60 * 1000;
const maxDiscogsCacheEntries = 250;
const rememberMeCookieName = "encore_remember";
const rememberMeDurationMs = 30 * 24 * 60 * 60 * 1000;
const useSecureCookies = process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
let mongoClient = null;
let ratingCollection = null;
let accountCollection = null;
let authIdentityCollection = null;
let mongoConnectionPromise = null;
const inMemoryRatings = new Map();
const scrypt = promisify(scryptCallback);
const scryptCost = 32768;
const scryptBlockSize = 8;
const scryptParallelization = 1;
const derivedKeyLength = 64;

export function normalizeUsername(value) {
    if (typeof value !== "string") {
        return null;
    }

    const username = value.trim().toLowerCase();
    if (username.length < 3 || username.length > 32 || !/^[a-z0-9._-]+$/.test(username)) {
        return null;
    }

    return username;
}

export function normalizeEmail(value) {
    if (typeof value !== "string") {
        return null;
    }

    const email = value.trim().toLowerCase();
    if (
        email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
        return null;
    }

    return email;
}

export function isValidPassword(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 128;
}

export async function hashPassword(password) {
    const salt = randomBytes(16);
    const derivedKey = await scrypt(password, salt, derivedKeyLength, {
        N: scryptCost,
        r: scryptBlockSize,
        p: scryptParallelization,
        maxmem: 64 * 1024 * 1024
    });

    return [
        "scrypt",
        scryptCost,
        scryptBlockSize,
        scryptParallelization,
        salt.toString("hex"),
        derivedKey.toString("hex")
    ].join("$");
}

export async function verifyPassword(password, encodedHash) {
    if (typeof password !== "string" || typeof encodedHash !== "string") {
        return false;
    }

    const [algorithm, cost, blockSize, parallelization, saltHex, keyHex, ...extra] =
        encodedHash.split("$");
    if (
        algorithm !== "scrypt" ||
        cost !== String(scryptCost) ||
        blockSize !== String(scryptBlockSize) ||
        parallelization !== String(scryptParallelization) ||
        !/^[a-f0-9]{32}$/i.test(saltHex || "") ||
        !/^[a-f0-9]{128}$/i.test(keyHex || "") ||
        extra.length
    ) {
        return false;
    }

    const salt = Buffer.from(saltHex, "hex");
    const expectedKey = Buffer.from(keyHex, "hex");
    const actualKey = await scrypt(password, salt, derivedKeyLength, {
        N: scryptCost,
        r: scryptBlockSize,
        p: scryptParallelization,
        maxmem: 64 * 1024 * 1024
    });

    return timingSafeEqual(actualKey, expectedKey);
}

function getSupabaseCredentials() {
    const url = process.env.SUPABASE_URL?.trim();
    const key = (
        process.env.SUPABASE_PUBLISHABLE_KEY ||
        process.env.SUPABASE_ANON_KEY ||
        ""
    ).trim();

    if (!url || !key) {
        const error = new Error(
            "Supabase is not configured. Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY."
        );
        error.status = 503;
        throw error;
    }

    return { url, key };
}

function getRequestCookies(req) {
    const cookieHeader = req.headers.cookie;
    if (typeof cookieHeader !== "string") {
        return [];
    }

    return cookieHeader.split(";").flatMap(part => {
        const separator = part.indexOf("=");
        if (separator < 0) {
            return [];
        }

        const name = part.slice(0, separator).trim();
        const rawValue = part.slice(separator + 1).trim();
        if (!name) {
            return [];
        }

        let value = rawValue;
        try {
            value = decodeURIComponent(rawValue);
        } catch {
            // Keep the raw cookie value; Supabase will reject malformed tokens.
        }

        return [{ name, value }];
    });
}

function shouldRememberSession(req) {
    return getRequestCookies(req).some(cookie =>
        cookie.name === rememberMeCookieName && cookie.value === "1"
    );
}

function setRememberMeCookie(res, rememberMe) {
    const options = {
        httpOnly: true,
        secure: useSecureCookies,
        sameSite: "lax",
        path: "/"
    };

    if (rememberMe) {
        res.cookie(rememberMeCookieName, "1", {
            ...options,
            maxAge: rememberMeDurationMs
        });
    } else {
        res.clearCookie(rememberMeCookieName, options);
    }
}

function createSupabaseServerClient(req, res, rememberMe = shouldRememberSession(req)) {
    const { url, key } = getSupabaseCredentials();
    const cookieOptions = {
        name: "encore-auth",
        path: "/",
        sameSite: "lax",
        secure: useSecureCookies,
        httpOnly: true
    };
    if (rememberMe) {
        cookieOptions.maxAge = rememberMeDurationMs / 1000;
    }

    return createServerClient(url, key, {
        cookieOptions,
        cookies: {
            getAll: () => getRequestCookies(req),
            setAll: (cookiesToSet, headers) => {
                for (const [name, value] of Object.entries(headers)) {
                    res.set(name, value);
                }

                for (const { name, value, options } of cookiesToSet) {
                    const maxAge = typeof options.maxAge === "number"
                        ? options.maxAge * 1000
                        : undefined;
                    res.cookie(name, value, {
                        ...options,
                        maxAge,
                        httpOnly: true,
                        secure: useSecureCookies,
                        sameSite: "lax",
                        path: "/"
                    });
                }
            }
        }
    });
}

async function getSupabaseUser(req, res, supabase = createSupabaseServerClient(req, res)) {
    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (sessionError && sessionError.name !== "AuthSessionMissingError") {
        throw sessionError;
    }
    if (!sessionData.session) {
        return null;
    }

    const { data, error } = await supabase.auth.getUser();
    if (error) {
        if (error.name === "AuthSessionMissingError" || error.status === 401) {
            return null;
        }
        throw error;
    }

    return data.user;
}

function getAppBaseUrl(req) {
    const candidate = req.get("origin") || process.env.APP_BASE_URL;
    if (!candidate) {
        const error = new Error("Set APP_BASE_URL for Supabase email confirmation links.");
        error.status = 503;
        throw error;
    }

    let url;
    try {
        url = new URL(candidate);
    } catch {
        const error = new Error("APP_BASE_URL must be a valid HTTP or HTTPS URL.");
        error.status = 500;
        throw error;
    }

    if (!["http:", "https:"].includes(url.protocol)) {
        const error = new Error("APP_BASE_URL must use HTTP or HTTPS.");
        error.status = 500;
        throw error;
    }

    if (req.get("origin") && url.host !== req.get("host")) {
        const error = new Error("The auth request origin does not match this site.");
        error.status = 403;
        throw error;
    }

    return url.origin;
}

export function summarizeVotes(votes) {
    const values = Object.values(votes ?? {})
        .map(value => Number(value))
        .filter(value => Number.isFinite(value) && value >= 1 && value <= 5);

    if (!values.length) {
        return { average: null, totalVotes: 0 };
    }

    const average = values.reduce((sum, value) => sum + value, 0) / values.length;
    return {
        average: Number(average.toFixed(1)),
        totalVotes: values.length
    };
}

function hasValidRating(votes, userId) {
    const value = Number(votes?.[userId]);
    return Boolean(
        votes &&
        Object.hasOwn(votes, userId) &&
        Number.isFinite(value) &&
        value >= 1 &&
        value <= 5
    );
}

function getAlbumMetadata(document) {
    const album = document?.album;
    return {
        title: typeof album?.title === "string" ? album.title : null,
        artist: typeof album?.artist === "string" ? album.artist : null,
        artwork: typeof album?.artwork === "string" ? album.artwork : null,
        discogsId: Number.isSafeInteger(album?.discogsId) && album.discogsId > 0
            ? album.discogsId
            : null
    };
}

export function getRecentRatingsForUser(documents, userId, legacyUserId = null) {
    const userIds = [...new Set([userId, legacyUserId].filter(Boolean))];
    if (!userIds.length) {
        return [];
    }

    return documents
        .map(document => {
            const publicUserId = userIds.find(id => hasValidRating(document?.votes, id));
            const privateUserId = publicUserId
                ? null
                : userIds.find(id => hasValidRating(document?.privateVotes, id));
            const ratingUserId = publicUserId ?? privateUserId;
            return ratingUserId
                ? { document, ratingUserId, isPublic: Boolean(publicUserId) }
                : null;
        })
        .filter(Boolean)
        .map(({ document, ratingUserId, isPublic }) => {
            const community = summarizeVotes(document.votes);
            const userVotes = isPublic ? document.votes : document.privateVotes;
            const voteUpdatedAt = document.voteUpdatedAt &&
                Object.hasOwn(document.voteUpdatedAt, ratingUserId)
                ? document.voteUpdatedAt[ratingUserId]
                : document.updatedAt ?? document.createdAt ?? null;

            return {
                slug: document.slug,
                userRating: Number(userVotes[ratingUserId]),
                isPublic,
                average: community.average,
                totalVotes: community.totalVotes,
                album: getAlbumMetadata(document),
                updatedAt: voteUpdatedAt
            };
        })
        .sort((left, right) =>
            new Date(right.updatedAt ?? 0) - new Date(left.updatedAt ?? 0)
        );
}

export function getRecentCommunityRatings(documents) {
    return documents
        .map(document => ({
            document,
            community: summarizeVotes(document?.votes)
        }))
        .filter(({ community }) => community.totalVotes > 0)
        .map(({ document, community }) => ({
            slug: document.slug,
            userRating: null,
            average: community.average,
            totalVotes: community.totalVotes,
            album: getAlbumMetadata(document),
            updatedAt: document.updatedAt ?? document.createdAt ?? null
        }))
        .sort((left, right) =>
            new Date(right.updatedAt ?? 0) - new Date(left.updatedAt ?? 0)
        );
}

function normalizeAlbumMetadata(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return null;
    }

    const title = typeof value.title === "string" ? value.title.trim().slice(0, 200) : "";
    const artist = typeof value.artist === "string" ? value.artist.trim().slice(0, 200) : "";
    let artwork = null;

    if (typeof value.artwork === "string" && value.artwork.length <= 2048) {
        try {
            const artworkUrl = new URL(value.artwork);
            if (
                artworkUrl.protocol === "https:" &&
                (artworkUrl.hostname === "discogs.com" ||
                    artworkUrl.hostname.endsWith(".discogs.com"))
            ) {
                artwork = artworkUrl.href;
            }
        } catch {
            // Invalid artwork URLs are omitted from the saved album metadata.
        }
    }

    if (!title || !artist) {
        return null;
    }

    const discogsId = Number.isSafeInteger(value.discogsId) && value.discogsId > 0
        ? value.discogsId
        : null;

    return { title, artist, artwork, discogsId };
}

async function initializeMongoConnection() {
    try {
        mongoClient = new MongoClient(process.env.MONGODB_URI);
        await mongoClient.connect();

        const dbName = process.env.MONGODB_DB || "music-site-ratings";
        const database = mongoClient.db(dbName);
        ratingCollection = database.collection("ratings");
        accountCollection = database.collection("accounts");
        authIdentityCollection = database.collection("auth_identity_links");
        await Promise.all([
            ratingCollection.createIndex({ slug: 1 }, { unique: true }),
            accountCollection.createIndex({ username: 1 }, { unique: true }),
            authIdentityCollection.createIndex({ supabaseUserId: 1 }, { unique: true }),
            authIdentityCollection.createIndex({ legacyAccountId: 1 }, { unique: true })
        ]);
        console.log(`MongoDB connected to database: ${dbName}`);
    } catch (error) {
        console.warn("MongoDB unavailable; using in-memory ratings instead.", error.message);
        mongoClient = null;
        ratingCollection = null;
        accountCollection = null;
        authIdentityCollection = null;
        return null;
    }

    return ratingCollection;
}

async function connectToMongo() {
    if (!process.env.MONGODB_URI) {
        return null;
    }

    if (mongoClient && ratingCollection && accountCollection && authIdentityCollection) {
        return ratingCollection;
    }

    if (!mongoConnectionPromise) {
        mongoConnectionPromise = initializeMongoConnection();
    }

    const connectionPromise = mongoConnectionPromise;
    try {
        return await connectionPromise;
    } finally {
        if (mongoConnectionPromise === connectionPromise) {
            mongoConnectionPromise = null;
        }
    }
}

async function verifyLegacyAccount(usernameValue, password) {
    const username = normalizeUsername(usernameValue);
    if (!username || !isValidPassword(password)) {
        const error = new Error("Enter the existing Encore username and password.");
        error.status = 400;
        throw error;
    }

    const ratings = await connectToMongo();
    if (!ratings || !accountCollection || !authIdentityCollection) {
        const error = new Error("Existing account linking requires a working MongoDB connection.");
        error.status = 503;
        throw error;
    }

    const account = await accountCollection.findOne({ username });
    const validPassword = account
        ? await verifyPassword(password, account.passwordHash)
        : (await hashPassword(password), false);
    if (!account || !validPassword) {
        const error = new Error("The existing Encore username or password is incorrect.");
        error.status = 401;
        throw error;
    }

    return account;
}

async function linkLegacyAccount(supabaseUserId, legacyAccount) {
    if (!authIdentityCollection) {
        const error = new Error("Could not link the existing account right now.");
        error.status = 503;
        throw error;
    }

    const legacyAccountId = legacyAccount._id.toString();
    const existingLegacyLink = await authIdentityCollection.findOne({ legacyAccountId });
    if (existingLegacyLink && existingLegacyLink.supabaseUserId !== supabaseUserId) {
        const error = new Error("That existing Encore account is already linked.");
        error.status = 409;
        throw error;
    }

    const existingSupabaseLink = await authIdentityCollection.findOne({ supabaseUserId });
    if (existingSupabaseLink && existingSupabaseLink.legacyAccountId !== legacyAccountId) {
        const error = new Error("This Supabase account is already linked to another Encore account.");
        error.status = 409;
        throw error;
    }

    try {
        await authIdentityCollection.updateOne(
            { supabaseUserId },
            {
                $setOnInsert: {
                    supabaseUserId,
                    legacyAccountId,
                    legacyUsername: legacyAccount.username,
                    createdAt: new Date()
                }
            },
            { upsert: true }
        );
    } catch (error) {
        if (error.code === 11000) {
            const link = await authIdentityCollection.findOne({ legacyAccountId });
            if (link?.supabaseUserId === supabaseUserId) {
                return;
            }

            const conflict = new Error("That existing Encore account is already linked.");
            conflict.status = 409;
            throw conflict;
        }

        throw error;
    }
}

async function getLegacyAccountId(supabaseUserId) {
    const ratings = await connectToMongo();
    if (!ratings || !authIdentityCollection) {
        return null;
    }

    const link = await authIdentityCollection.findOne({ supabaseUserId });
    return link?.legacyAccountId ?? null;
}

function isSameOrigin(req, res, next) {
    const origin = req.get("origin");
    if (!origin) {
        next();
        return;
    }

    try {
        if (new URL(origin).host === req.get("host")) {
            next();
            return;
        }
    } catch {
        // Treat malformed origins as cross-origin.
    }

    res.status(403).json({ error: "Cross-origin account requests are not allowed." });
}

function normalizeRating(value) {
    const rating = Number(value);
    if (!Number.isFinite(rating)) {
        return null;
    }

    if (rating < 1 || rating > 5) {
        return null;
    }

    return Number(rating.toFixed(1));
}

function buildSlug(rawValue) {
    const text = String(rawValue || "").trim();
    if (!text) {
        return "album:untitled";
    }

    const trimmed = text.replace(/^album\s*[:_-]+/i, "").trim();
    const parts = trimmed.split(":").map(part => part.trim()).filter(Boolean);

    if (parts.length >= 2) {
        const artist = parts.slice(0, -1).join(":").trim();
        const album = parts[parts.length - 1].trim();
        if (artist && album) {
            return `album:${artist}:${album}`;
        }
    }

    return text;
}

function getUserIdFromRequest(req) {
    const value = req.body?.userId ?? req.query?.userId ?? req.headers["x-user-id"];
    const text = String(value ?? "").trim();
    return /^[A-Za-z0-9_-]{1,128}$/.test(text) ? text : null;
}

function isSupabaseConfigured() {
    return Boolean(
        process.env.SUPABASE_URL?.trim() &&
        (process.env.SUPABASE_PUBLISHABLE_KEY?.trim() || process.env.SUPABASE_ANON_KEY?.trim())
    );
}

function hasSupabaseAuthCookie(req) {
    return getRequestCookies(req).some(cookie =>
        cookie.name === "encore-auth" || cookie.name.startsWith("encore-auth.")
    );
}

async function getRatingIdentity(req, res) {
    if (isSupabaseConfigured()) {
        const supabase = createSupabaseServerClient(req, res);
        const user = await getSupabaseUser(req, res, supabase);
        if (user) {
            return {
                userId: user.id,
                legacyUserId: await getLegacyAccountId(user.id),
                isAuthenticated: true
            };
        }
    }

    return {
        userId: hasSupabaseAuthCookie(req) ? null : getUserIdFromRequest(req),
        legacyUserId: null,
        isAuthenticated: false
    };
}

function getInMemoryRatingDocument(slug) {
    const doc = inMemoryRatings.get(slug);
    if (!doc || typeof doc !== "object") {
        return { slug, votes: {}, privateVotes: {} };
    }

    return {
        slug,
        votes: typeof doc.votes === "object" ? doc.votes : {},
        privateVotes: typeof doc.privateVotes === "object" ? doc.privateVotes : {},
        voteUpdatedAt: typeof doc.voteUpdatedAt === "object" ? doc.voteUpdatedAt : {},
        album: doc.album ?? null,
        updatedAt: doc.updatedAt ?? null,
        createdAt: doc.createdAt ?? null
    };
}

async function readRatingDocument(slug) {
    try {
        const collection = await connectToMongo();
        if (!collection) {
            return getInMemoryRatingDocument(slug);
        }

        const document = await collection.findOne({ slug });
        const documentData = {
            slug,
            votes: document && typeof document.votes === "object" ? document.votes : {},
            privateVotes: document && typeof document.privateVotes === "object"
                ? document.privateVotes
                : {},
            voteUpdatedAt: document && typeof document.voteUpdatedAt === "object"
                ? document.voteUpdatedAt
                : {},
            album: document?.album ?? null,
            updatedAt: document?.updatedAt ?? null,
            createdAt: document?.createdAt ?? null
        };
        return documentData;
    } catch (error) {
        console.warn("Could not read ratings from MongoDB; using in-memory fallback.", error.message);
        return getInMemoryRatingDocument(slug);
    }
}

function createUpdatedRatingDocument(current, slug, userId, rating, album, isPublic, legacyUserId, timestamp) {
    const votes = { ...(current.votes || {}) };
    const privateVotes = { ...(current.privateVotes || {}) };
    const voteUpdatedAt = { ...(current.voteUpdatedAt || {}) };
    const affectedUserIds = [...new Set([userId, legacyUserId].filter(Boolean))];
    const removesPublicRating = affectedUserIds.some(id => hasValidRating(votes, id));

    for (const id of affectedUserIds) {
        delete votes[id];
        delete privateVotes[id];
        if (id !== userId) {
            delete voteUpdatedAt[id];
        }
    }

    (isPublic ? votes : privateVotes)[userId] = rating;
    voteUpdatedAt[userId] = timestamp;

    return {
        document: {
            slug,
            votes,
            privateVotes,
            voteUpdatedAt,
            album: album ?? current.album,
            createdAt: current.createdAt ?? timestamp,
            updatedAt: isPublic || removesPublicRating
                ? timestamp
                : current.updatedAt ?? null
        },
        removesPublicRating
    };
}

async function writeRatingDocument(
    slug,
    userId,
    rating,
    album,
    isPublic = true,
    legacyUserId = null
) {
    let current = getInMemoryRatingDocument(slug);
    const timestamp = new Date();

    try {
        const collection = await connectToMongo();
        if (!collection) {
            const { document } = createUpdatedRatingDocument(
                current, slug, userId, rating, album, isPublic, legacyUserId, timestamp
            );
            inMemoryRatings.set(slug, document);
            return document;
        }

        const stored = await collection.findOne({ slug });
        if (stored) {
            current = {
                slug,
                votes: typeof stored.votes === "object" ? stored.votes : {},
                privateVotes: typeof stored.privateVotes === "object" ? stored.privateVotes : {},
                voteUpdatedAt: typeof stored.voteUpdatedAt === "object"
                    ? stored.voteUpdatedAt
                    : {},
                album: stored.album ?? null,
                updatedAt: stored.updatedAt ?? null,
                createdAt: stored.createdAt ?? null
            };
        }

        const { document, removesPublicRating } = createUpdatedRatingDocument(
            current, slug, userId, rating, album, isPublic, legacyUserId, timestamp
        );
        const targetVoteMap = isPublic ? "votes" : "privateVotes";
        const previousVoteMap = isPublic ? "privateVotes" : "votes";
        const updates = {
            slug,
            [`${targetVoteMap}.${userId}`]: rating,
            [`voteUpdatedAt.${userId}`]: timestamp
        };
        if (isPublic || removesPublicRating) {
            updates.updatedAt = timestamp;
        }
        if (album) {
            updates.album = album;
        }
        const unset = {};
        for (const id of new Set([userId, legacyUserId].filter(Boolean))) {
            unset[`${previousVoteMap}.${id}`] = "";
            if (id !== userId) {
                unset[`votes.${id}`] = "";
                unset[`privateVotes.${id}`] = "";
                unset[`voteUpdatedAt.${id}`] = "";
            }
        }

        const updateOperations = {
            $set: updates,
            $setOnInsert: {
                createdAt: timestamp
            }
        };
        if (Object.keys(unset).length) {
            updateOperations.$unset = unset;
        }

        const updated = await collection.findOneAndUpdate(
            { slug },
            updateOperations,
            {
                upsert: true,
                returnDocument: "after"
            }
        );

        let saved = updated && Object.hasOwn(updated, "value") ? updated.value : updated;
        if (!saved) {
            saved = await collection.findOne({ slug });
        }
        if (!saved) {
            throw new Error("Could not retrieve the saved album rating.");
        }

        const normalizedSaved = {
            ...document,
            ...saved,
            votes: typeof saved.votes === "object" ? saved.votes : document.votes,
            privateVotes: typeof saved.privateVotes === "object"
                ? saved.privateVotes
                : document.privateVotes,
            voteUpdatedAt: typeof saved.voteUpdatedAt === "object"
                ? saved.voteUpdatedAt
                : document.voteUpdatedAt
        };
        inMemoryRatings.set(slug, normalizedSaved);
        return normalizedSaved;
    } catch (error) {
        console.warn("Could not write ratings to MongoDB; using in-memory fallback.", error.message);
        const { document } = createUpdatedRatingDocument(
            current, slug, userId, rating, album, isPublic, legacyUserId, timestamp
        );
        inMemoryRatings.set(slug, document);
        return document;
    }
}

async function removeRatingForUser(slug, userId, legacyUserId = null) {
    const collection = await connectToMongo();
    const inMemoryDocument = getInMemoryRatingDocument(slug);
    const storedDocument = collection ? await collection.findOne({ slug }) : null;
    const current = storedDocument
        ? {
            slug,
            votes: storedDocument.votes ?? {},
            privateVotes: storedDocument.privateVotes ?? {},
            voteUpdatedAt: storedDocument.voteUpdatedAt ?? {},
            album: storedDocument.album ?? null,
            updatedAt: storedDocument.updatedAt ?? null,
            createdAt: storedDocument.createdAt ?? null
        }
        : inMemoryDocument;
    const userIds = [...new Set([userId, legacyUserId].filter(Boolean))];
    const removesPublicRating = userIds.some(id => hasValidRating(current.votes, id));
    const removed = userIds.some(id =>
        hasValidRating(current.votes, id) || hasValidRating(current.privateVotes, id)
    );
    const timestamp = new Date();
    const unset = {};

    userIds.forEach(id => {
        unset[`votes.${id}`] = "";
        unset[`privateVotes.${id}`] = "";
        unset[`voteUpdatedAt.${id}`] = "";
    });

    if (collection && storedDocument) {
        const update = { $unset: unset };
        if (removesPublicRating) update.$set = { updatedAt: timestamp };
        await collection.updateOne({ slug }, update);
    }

    const updated = {
        ...current,
        votes: { ...current.votes },
        privateVotes: { ...current.privateVotes },
        voteUpdatedAt: { ...current.voteUpdatedAt },
        updatedAt: removesPublicRating ? timestamp : current.updatedAt
    };
    userIds.forEach(id => {
        delete updated.votes[id];
        delete updated.privateVotes[id];
        delete updated.voteUpdatedAt[id];
    });
    inMemoryRatings.set(slug, updated);

    return { removed };
}

// Serve only explicit public frontend files so node_modules/.env are
// never exposed to the public.
app.get(["/", "/index.html"], (req, res) => {
    res.sendFile(path.join(__dirname, "index.html"));
});
app.get("/my-ratings.html", async (req, res) => {
    res.set("Cache-Control", "private, no-store");

    try {
        const supabase = createSupabaseServerClient(req, res);
        const user = await getSupabaseUser(req, res, supabase);
        if (!user) {
            res.redirect(302, "/login.html?returnTo=my-ratings.html");
            return;
        }

        res.sendFile(path.join(__dirname, "my-ratings.html"));
    } catch (error) {
        console.error("Could not verify access to personal ratings:", error.message);
        res.status(error.status || 502).send(
            error.status === 503
                ? error.message
                : "Could not verify access to personal ratings."
        );
    }
});
app.get("/login.html", (req, res) => {
    res.sendFile(path.join(__dirname, "login.html"));
});
app.get("/register.html", (req, res) => {
    res.sendFile(path.join(__dirname, "register.html"));
});
app.get("/script.js", (req, res) => {
    res.sendFile(path.join(__dirname, "script.js"));
});
app.get("/my-ratings.js", (req, res) => {
    res.sendFile(path.join(__dirname, "my-ratings.js"));
});
app.get("/auth-client.js", (req, res) => {
    res.set("Cache-Control", "no-cache");
    res.sendFile(path.join(__dirname, "auth-client.js"));
});
app.get("/styles.css", (req, res) => {
    res.sendFile(path.join(__dirname, "styles.css"));
});
app.get(["/img/Newtypeicon.png", "/img/newtypeicon.png"], (req, res) => {
    res.sendFile(path.join(__dirname, "img", "newtypeicon.png"));
});
app.get(["/img/Record.png", "/img/record.png"], (req, res) => {
    res.sendFile(path.join(__dirname, "img", "record.png"));
});
app.get("/img/placeholder.png", (req, res) => {
    res.sendFile(path.join(__dirname, "img", "placeholder.png"));
});
app.get("/img/deathmatch-skull.png", (req, res) => {
    res.sendFile(path.join(__dirname, "img", "deathmatch-skull.png"));
});
app.get("/img/login-mark.png", (req, res) => {
    res.sendFile(path.join(__dirname, "img", "login-mark.png"));
});
app.get("/img/clay-banks-fEVaiLwWvlU-unsplash.jpg", (req, res) => {
    res.sendFile(path.join(__dirname, "img", "clay-banks-fEVaiLwWvlU-unsplash.jpg"));
});
app.get("/3placeholder.png", (req, res) => {
    res.sendFile(path.join(__dirname, "img", "placeholder.png"));
});

app.use("/api/auth", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
});

function getPublicSupabaseUser(user) {
    const displayName = user.user_metadata?.display_name ||
        user.user_metadata?.username ||
        user.email ||
        "Account";

    return {
        id: user.id,
        email: user.email,
        displayName
    };
}

function getSafeReturnPath(value) {
    return value === "my-ratings.html" ? "my-ratings.html" : "index.html";
}

app.post("/api/auth/register", isSameOrigin, async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    const legacyUsername = req.body?.legacyUsername;
    const legacyPassword = req.body?.legacyPassword;
    const hasLegacyCredentials = Boolean(
        String(legacyUsername ?? "").trim() ||
        String(legacyPassword ?? "")
    );

    if (!email || !isValidPassword(password)) {
        res.status(400).json({ error: "Enter a valid email address and a password up to 128 characters." });
        return;
    }

    try {
        let legacyAccount = null;
        if (hasLegacyCredentials) {
            if (!legacyUsername || !legacyPassword) {
                res.status(400).json({
                    error: "Enter both your existing Encore username and password to transfer your ratings."
                });
                return;
            }

            legacyAccount = await verifyLegacyAccount(legacyUsername, legacyPassword);
            const existingLink = await authIdentityCollection.findOne({
                legacyAccountId: legacyAccount._id.toString()
            });
            if (existingLink) {
                res.status(409).json({ error: "That Encore account has already been linked." });
                return;
            }
        }

        const supabase = createSupabaseServerClient(req, res, false);
        const emailRedirectTo = `${getAppBaseUrl(req)}/auth/callback?returnTo=index.html`;
        const { data, error } = await supabase.auth.signUp({
            email,
            password,
            options: {
                emailRedirectTo,
                data: {
                    display_name: legacyAccount?.username || email.split("@")[0]
                }
            }
        });

        if (error) {
            const status = error.status === 429 ? 429 : 400;
            res.status(status).json({
                error: status === 429
                    ? "Too many account requests. Please wait and try again."
                    : "Could not create the account. Check the email and try again."
            });
            return;
        }
        if (!data.user) {
            res.status(502).json({ error: "Supabase did not return the new account." });
            return;
        }

        if (legacyAccount) {
            await linkLegacyAccount(data.user.id, legacyAccount);
        }

        setRememberMeCookie(res, false);
        res.status(201).json({
            user: getPublicSupabaseUser(data.user),
            confirmationRequired: !data.session
        });
    } catch (error) {
        console.error("Could not register Supabase account:", error.message);
        res.status(error.status || 502).json({
            error: error.status === 503 || (error.status && error.status < 500)
                ? error.message
                : "Could not create the account right now."
        });
    }
});

app.post("/api/auth/login", isSameOrigin, async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    const rememberMe = req.body?.rememberMe === true;

    if (!email || !isValidPassword(password)) {
        res.status(400).json({ error: "Enter a valid email address and password." });
        return;
    }

    try {
        const supabase = createSupabaseServerClient(req, res, rememberMe);
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (error || !data.user) {
            const isUnconfirmedEmail = error?.code === "email_not_confirmed" ||
                error?.message?.toLowerCase().includes("email not confirmed");
            let status = 502;
            let message = "Could not log in right now.";
            if (isUnconfirmedEmail) {
                status = 403;
                message = "Confirm your email address before logging in.";
            } else if (error?.status === 429) {
                status = 429;
                message = "Too many login attempts. Please wait and try again.";
            } else if (error?.status === 400 || error?.status === 401 || !error) {
                status = 401;
                message = "Email or password is incorrect.";
            }

            res.status(status).json({
                error: message
            });
            return;
        }

        setRememberMeCookie(res, rememberMe);
        res.json({ user: getPublicSupabaseUser(data.user) });
    } catch (error) {
        console.error("Could not log in with Supabase:", error.message);
        res.status(error.status || 502).json({
            error: error.status === 503
                ? error.message
                : "Could not log in right now."
        });
    }
});

app.get("/api/auth/me", async (req, res) => {
    try {
        const supabase = createSupabaseServerClient(req, res);
        const user = await getSupabaseUser(req, res, supabase);
        res.json({ user: user ? getPublicSupabaseUser(user) : null });
    } catch (error) {
        console.error("Could not check Supabase session:", error.message);
        res.status(error.status || 502).json({
            error: error.status === 503
                ? error.message
                : "Could not check the account session."
        });
    }
});

app.post("/api/auth/logout", isSameOrigin, async (req, res) => {
    try {
        const supabase = createSupabaseServerClient(req, res);
        const { error } = await supabase.auth.signOut({ scope: "local" });
        if (error && error.name !== "AuthSessionMissingError") {
            throw error;
        }

        setRememberMeCookie(res, false);
        res.status(204).end();
    } catch (error) {
        console.error("Could not log out from Supabase:", error.message);
        res.status(error.status || 502).json({
            error: error.status === 503
                ? error.message
                : "Could not log out right now."
        });
    }
});

app.get("/auth/callback", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
        const supabase = createSupabaseServerClient(req, res);
        const code = typeof req.query.code === "string" ? req.query.code : null;
        const tokenHash = typeof req.query.token_hash === "string" ? req.query.token_hash : null;
        const type = typeof req.query.type === "string" ? req.query.type : null;
        let error;

        if (code) {
            ({ error } = await supabase.auth.exchangeCodeForSession(code));
        } else if (tokenHash && ["email", "recovery", "invite", "email_change", "signup", "magiclink"].includes(type)) {
            ({ error } = await supabase.auth.verifyOtp({
                token_hash: tokenHash,
                type
            }));
        } else {
            res.redirect(303, "/login.html?authError=email-confirmation");
            return;
        }

        if (error) {
            console.error("Could not complete Supabase email verification:", error.message);
            res.redirect(303, "/login.html?authError=email-confirmation");
            return;
        }

        res.redirect(303, `/${getSafeReturnPath(req.query.returnTo)}`);
    } catch (error) {
        console.error("Could not complete Supabase auth callback:", error.message);
        res.redirect(303, "/login.html?authError=email-confirmation");
    }
});

app.get("/api/ratings/recent", async (req, res) => {
    res.set("Cache-Control", "private, no-store");

    try {
        const collection = await connectToMongo();
        const docs = collection
            ? await collection.find({}, {
                projection: {
                    slug: 1,
                    votes: 1,
                    voteUpdatedAt: 1,
                    album: 1,
                    updatedAt: 1,
                    createdAt: 1
                }
            }).toArray()
            : [...inMemoryRatings.values()];

        res.json(getRecentCommunityRatings(docs));
    } catch (error) {
        console.warn("Could not fetch recent ratings.", error.message);
        res.status(500).json({ error: "Could not fetch recent ratings." });
    }
});

app.get("/api/ratings/mine", async (req, res) => {
    res.set("Cache-Control", "private, no-store");

    try {
        const supabase = createSupabaseServerClient(req, res);
        const user = await getSupabaseUser(req, res, supabase);
        if (!user) {
            res.status(401).json({ error: "Sign in to view your ratings." });
            return;
        }

        const legacyUserId = await getLegacyAccountId(user.id);
        const collection = await connectToMongo();
        const documents = collection
            ? await collection.find({}, {
                projection: {
                    slug: 1,
                    votes: 1,
                    privateVotes: 1,
                    voteUpdatedAt: 1,
                    album: 1,
                    updatedAt: 1,
                    createdAt: 1
                }
            }).toArray()
            : [...inMemoryRatings.values()];

        res.json(getRecentRatingsForUser(documents, user.id, legacyUserId).map(item => ({
            slug: item.slug,
            userRating: item.userRating,
            album: item.album,
            updatedAt: item.updatedAt
        })));
    } catch (error) {
        console.error("Could not fetch personal ratings:", error.message);
        res.status(error.status || 500).json({
            error: error.status === 503
                ? error.message
                : "Could not fetch your ratings."
        });
    }
});

app.delete("/api/ratings/:slug", isSameOrigin, async (req, res) => {
    res.set("Cache-Control", "private, no-store");

    try {
        const identity = await getRatingIdentity(req, res);
        if (!identity.isAuthenticated || !identity.userId) {
            res.status(401).json({ error: "Sign in to remove your ratings." });
            return;
        }

        const slug = buildSlug(req.params.slug);
        const result = await removeRatingForUser(
            slug,
            identity.userId,
            identity.legacyUserId
        );
        res.json({ slug, removed: result.removed });
    } catch (error) {
        console.error("Could not remove personal rating:", error.message);
        res.status(error.status || 500).json({
            error: error.status === 503
                ? error.message
                : "Could not remove your rating."
        });
    }
});

app.get("/api/ratings/:slug", async (req, res) => {
    const slug = buildSlug(req.params.slug);
    const identity = await getRatingIdentity(req, res);
    const document = await readRatingDocument(slug);
    const voteMap = document && typeof document.votes === "object" ? document.votes : {};
    const privateVoteMap = document && typeof document.privateVotes === "object"
        ? document.privateVotes
        : {};
    const userIds = [identity.userId, identity.legacyUserId].filter(Boolean);
    const publicUserId = userIds.find(id => hasValidRating(voteMap, id));
    const privateUserId = identity.isAuthenticated && !publicUserId
        ? userIds.find(id => hasValidRating(privateVoteMap, id))
        : undefined;
    const community = summarizeVotes(voteMap);
    const userRating = publicUserId
        ? Number(voteMap[publicUserId])
        : privateUserId
            ? Number(privateVoteMap[privateUserId])
            : null;

    res.json({
        slug,
        userRating,
        isPublic: !privateUserId,
        communityRating: community.average,
        totalVotes: community.totalVotes,
        lastUpdated: document?.updatedAt ?? null
    });
});

app.post(["/api/ratings", "/api/ratings/:slug"], async (req, res) => {
    const slug = buildSlug(req.params.slug || req.body?.slug || "untitled");
    const rating = normalizeRating(req.body?.rating ?? req.query?.rating);
    const identity = await getRatingIdentity(req, res);

    if (rating === null) {
        res.status(400).json({ error: "Rating must be a whole number between 1 and 5." });
        return;
    }

    if (!identity.userId) {
        res.status(400).json({ error: "A browser userId is required for personal ratings." });
        return;
    }

    const isPublic = req.body?.isPublic === undefined ? true : req.body.isPublic;
    if (typeof isPublic !== "boolean") {
        res.status(400).json({ error: "Rating visibility must be public or private." });
        return;
    }
    if (!isPublic && !identity.isAuthenticated) {
        res.status(401).json({ error: "Sign in to keep ratings private to your account." });
        return;
    }

    const album = normalizeAlbumMetadata(req.body?.album);
    const document = await writeRatingDocument(
        slug,
        identity.userId,
        rating,
        album,
        isPublic,
        identity.legacyUserId
    );
    const votes = document && typeof document.votes === "object" ? document.votes : {};
    const community = summarizeVotes(votes);

    res.json({
        slug,
        userRating: rating,
        isPublic,
        communityRating: community.average,
        totalVotes: community.totalVotes,
        lastUpdated: document?.updatedAt ?? null
    });
});

app.put(["/api/ratings", "/api/ratings/:slug"], async (req, res) => {
    const slug = buildSlug(req.params.slug || req.body?.slug || "untitled");
    const rating = normalizeRating(req.body?.rating ?? req.query?.rating);
    const identity = await getRatingIdentity(req, res);

    if (rating === null) {
        res.status(400).json({ error: "Rating must be a whole number between 1 and 5." });
        return;
    }

    if (!identity.userId) {
        res.status(400).json({ error: "A browser userId is required for personal ratings." });
        return;
    }

    const isPublic = req.body?.isPublic === undefined ? true : req.body.isPublic;
    if (typeof isPublic !== "boolean") {
        res.status(400).json({ error: "Rating visibility must be public or private." });
        return;
    }
    if (!isPublic && !identity.isAuthenticated) {
        res.status(401).json({ error: "Sign in to keep ratings private to your account." });
        return;
    }

    const album = normalizeAlbumMetadata(req.body?.album);
    const document = await writeRatingDocument(
        slug,
        identity.userId,
        rating,
        album,
        isPublic,
        identity.legacyUserId
    );
    const votes = document && typeof document.votes === "object" ? document.votes : {};
    const community = summarizeVotes(votes);

    res.json({
        slug,
        userRating: rating,
        isPublic,
        communityRating: community.average,
        totalVotes: community.totalVotes,
        lastUpdated: document?.updatedAt ?? null
    });
});

async function requestDiscogs(path, params = {}) {
    const hasConsumerCredentials =
        Boolean(process.env.DISCOGS_KEY && process.env.DISCOGS_SECRET);
    const hasToken = Boolean(process.env.DISCOGS_TOKEN);
    if (!hasConsumerCredentials && !hasToken) {
        throw new Error("Discogs credentials are not configured.");
    }

    const cacheParams = new URLSearchParams();
    Object.entries(params)
        .filter(([, value]) => value !== undefined && value !== null && value !== "")
        .sort(([left], [right]) => left.localeCompare(right))
        .forEach(([key, value]) => cacheParams.set(key, String(value)));
    const cacheKey = `${path}?${cacheParams}`;
    const cached = discogsResponseCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
    }
    if (cached) {
        discogsResponseCache.delete(cacheKey);
    }
    if (pendingDiscogsRequests.has(cacheKey)) {
        return pendingDiscogsRequests.get(cacheKey);
    }

    const url = new URL(`https://api.discogs.com${path}`);
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== "") {
            url.searchParams.set(key, String(value));
        }
    }

    const headers = {
        "User-Agent": "EncoreMusicApp/1.0"
    };
    if (hasConsumerCredentials) {
        url.searchParams.set("key", process.env.DISCOGS_KEY);
        url.searchParams.set("secret", process.env.DISCOGS_SECRET);
    } else if (hasToken) {
        headers.Authorization = `Discogs token=${process.env.DISCOGS_TOKEN}`;
    }

    const request = (async () => {
        const response = await fetch(url, { headers });
        const data = await response.json();
        if (!response.ok) {
            const error = new Error(data.message || `Discogs request failed: ${response.status}`);
            error.status = response.status;
            error.retryAfter = response.headers.get("retry-after");
            throw error;
        }

        discogsResponseCache.set(cacheKey, {
            data,
            expiresAt: Date.now() + discogsCacheTtlMs
        });
        if (discogsResponseCache.size > maxDiscogsCacheEntries) {
            const oldestKey = discogsResponseCache.keys().next().value;
            discogsResponseCache.delete(oldestKey);
        }
        return data;
    })();

    pendingDiscogsRequests.set(cacheKey, request);
    try {
        return await request;
    } finally {
        pendingDiscogsRequests.delete(cacheKey);
    }
}

function discogsSearchParams(query, type, defaults = {}) {
    return {
        type,
        per_page: 25,
        page: 1,
        ...defaults,
        ...query
    };
}

function discogsGenreParams(value) {
    const genre = String(value || "").trim().toLowerCase();
    const filters = {
        metal: { genre: "Rock", style: "Heavy Metal" },
        "r&b": { genre: "Funk / Soul" },
        "hip-hop": { genre: "Hip Hop" },
        "classic rock": { genre: "Rock", style: "Classic Rock" },
        indie: { genre: "Rock", style: "Indie Rock" },
        country: { genre: "Folk, World, & Country" }
    };

    return filters[genre] || (value ? { genre: value } : {});
}

async function sendDiscogsResponse(res, operation) {
    try {
        res.json(await operation());
    } catch (error) {
        if (error.status === 429) {
            console.warn("Discogs rate limit reached.");
            if (error.retryAfter) res.set("Retry-After", error.retryAfter);
            res.status(429).json({
                error: "Discogs rate limit reached. Wait briefly, then try again."
            });
            return;
        }

        console.error("Discogs request failed:", error.message);
        const missingCredentials = !process.env.DISCOGS_TOKEN &&
            !(process.env.DISCOGS_KEY && process.env.DISCOGS_SECRET);
        res.status(missingCredentials ? 503 : 502).json({
            error: missingCredentials
                ? "Configure DISCOGS_TOKEN or both DISCOGS_KEY and DISCOGS_SECRET to use Discogs."
                : "Could not retrieve data from Discogs."
        });
    }
}

app.get("/api/discogs/albums", (req, res) => sendDiscogsResponse(res, () =>
    requestDiscogs("/database/search", discogsSearchParams({
        ...discogsGenreParams(req.query.genre),
        page: req.query.page
    }, "master", {
        sort: "have",
        sort_order: "desc"
    }))
));

app.get("/api/discogs/artists", (req, res) => sendDiscogsResponse(res, async () => {
    const data = await requestDiscogs("/database/search", discogsSearchParams({
        ...discogsGenreParams(req.query.genre),
        page: req.query.page
    }, "master", {
        per_page: 100,
        sort: "have",
        sort_order: "desc"
    }));

    const artists = new Map();
    for (const release of data.results ?? []) {
        const name = release.artists?.[0]?.name ||
            String(release.title || "").split(" - ")[0].trim();
        if (name && !artists.has(name.toLowerCase())) {
            artists.set(name.toLowerCase(), {
                name,
                thumbnail: release.artists?.[0]?.thumbnail_url || release.thumb || ""
            });
        }
    }

    return { artists: [...artists.values()] };
}));

app.get("/api/discogs/artists/search", (req, res) => {
    const term = String(req.query.q || "").trim();
    if (!term) {
        res.status(400).json({ error: "An artist search term is required." });
        return;
    }

    return sendDiscogsResponse(res, () => requestDiscogs(
        "/database/search",
        discogsSearchParams({ q: term }, "artist")
    ));
});

app.get("/api/discogs/masters/search", (req, res) => {
    const title = String(req.query.title || "").trim();
    const artist = String(req.query.artist || "").trim();
    if (!title && !artist) {
        res.status(400).json({ error: "An album title or artist is required." });
        return;
    }

    return sendDiscogsResponse(res, () => requestDiscogs(
        "/database/search",
        discogsSearchParams({
            q: title,
            artist
        }, "master")
    ));
});

app.get("/api/discogs/artists/:id/releases", (req, res) => {
    if (!/^\d+$/.test(req.params.id)) {
        res.status(400).json({ error: "A valid Discogs artist ID is required." });
        return;
    }

    return sendDiscogsResponse(res, () => requestDiscogs(
        `/artists/${req.params.id}/releases`,
        {
            type: "master",
            per_page: 25,
            page: 1,
            sort: "year",
            sort_order: "desc"
        }
    ).then(data => ({
        ...data,
        releases: (data.releases || []).filter(release => release.type === "master")
    })));
});

app.get("/api/discogs/masters/:id", (req, res) => {
    if (!/^\d+$/.test(req.params.id)) {
        res.status(400).json({ error: "A valid Discogs master ID is required." });
        return;
    }

    return sendDiscogsResponse(res, () => requestDiscogs(`/masters/${req.params.id}`));
});



const port = process.env.PORT || 3000;

// Vercel runs the app as a serverless function and imports the
// exported `app`, so we must export it. We only call `listen`
// when running locally (npm run start) so it doesn't conflict
// with Vercel's runtime.
if (process.env.NODE_ENV !== "production") {
    app.listen(port, () => {
        console.log(`Express is live at http://localhost:${port}`);
    });
}

export default app;