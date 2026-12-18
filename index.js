import "dotenv/config";
import { startTestMandiCrmSync } from "./crm.js";
import express from "express";
import cors from "cors";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import rateLimit from "express-rate-limit";
import Razorpay from "razorpay";
import nodemailer from "nodemailer";
import { initDB, getCollections } from "./db.js";
import { registerResourceRoutes, registerTestCoverRoutes, ratingBreakdown } from "./resources.js";
import { registerFollowRoutes } from "./follow.js";
import { registerBlogRoutes } from "./blog.js";
import { registerPartnerRoutes } from "./partner.js";

const mongoDb = await initDB();
const db = getCollections(mongoDb); // db.users, db.tests, db.meta, etc — real MongoDB collections

const app = express();
// Railway (and most hosts) sit your app behind a reverse proxy, which adds an
// X-Forwarded-For header. Without this, express-rate-limit throws on every
// request since it can't safely tell who the real client is.
app.set("trust proxy", 1);

// CORS_ORIGIN can be one URL or a comma-separated list (e.g. your local dev
// server plus your deployed frontend), so both can talk to this API at once.
const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173")
  .split(",").map((o) => o.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error("Not allowed by CORS"));
  },
}));
app.use(express.json({ limit: "8mb", verify: (req, res, buf) => { req.rawBody = buf; } }));

// Global limiter — generous, just stops runaway scripts.
app.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false }));

// Tighter limiter for auth endpoints — the ones worth protecting against brute force.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many attempts — please wait a few minutes and try again." },
});

const JWT_SECRET = process.env.JWT_SECRET || "dev-only-insecure-secret";
const ACCESS_TOKEN_TTL = "15m";
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

let razorpay = null;
if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_ID !== "rzp_test_your_key_id") {
  razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
}

// RazorpayX (real seller payouts) — separate from the payment-gateway side
// above. Requires an actual RazorpayX current account (its own KYC/business
// verification with Razorpay, not just an API key). Falls back to the old
// simulated payout flow everywhere below if this isn't configured, so the
// app still works during development or before RazorpayX is set up.
const RAZORPAYX_ENABLED = !!(process.env.RAZORPAYX_ACCOUNT_NUMBER && razorpay);

// Payouts need a mandatory idempotency header (X-Payout-Idempotency, required
// by Razorpay since March 2025) that the general-purpose orders SDK call
// above doesn't need — calling the documented REST API directly here avoids
// any uncertainty about whether a given SDK version exposes that header.
async function razorpayXRequest(path, body, extraHeaders = {}) {
  const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString("base64");
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}`, ...extraHeaders },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data?.error?.description || `RazorpayX request to ${path} failed`);
    err.raw = data;
    throw err;
  }
  return data;
}

// Maps RazorpayX's own payout statuses onto the simpler labels this app
// already shows sellers (queued/pending/processing are all still "in
// flight"; reversed/rejected/cancelled/failed all mean it didn't go through).
function mapPayoutStatus(razorpayXStatus) {
  if (["processed"].includes(razorpayXStatus)) return "Completed";
  if (["reversed", "rejected", "cancelled", "failed"].includes(razorpayXStatus)) return "Failed";
  return "Processing"; // queued, pending, processing
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
function publicUser(u) {
  if (!u) return null;
  const { _id, passwordHash, verificationTokenHash, otpHash, otpExpiresAt, otpAttempts, resetTokenHash, resetTokenExpiresAt, refreshTokens, ...rest } = u;
  return rest;
}

function signAccessToken(user) {
  return jwt.sign({ sub: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: ACCESS_TOKEN_TTL });
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Issues both tokens for a login/register response, in one place. Rotates
// (prunes expired) refresh tokens on the user document as it goes.
async function issueSession(user) {
  const token = crypto.randomBytes(40).toString("hex");
  const newEntry = { tokenHash: hashToken(token), expiresAt: Date.now() + REFRESH_TOKEN_TTL_MS };
  // Buyers get exactly one active session — logging in elsewhere (or on
  // another device) signs them out everywhere else. Sellers/advertisers/admin
  // keep normal multi-device support.
  const freshTokens = user.role === "buyer"
    ? [newEntry]
    : [...(user.refreshTokens || []).filter((t) => t.expiresAt > Date.now()), newEntry];
  const now = Date.now();
  // firstLoginAt: the WhatsApp bot sends its one-time "verify your email / phone" alert after this.
  await db.users.updateOne({ id: user.id }, { $set: { refreshTokens: freshTokens, lastActiveAt: now, ...(user.firstLoginAt ? {} : { firstLoginAt: now }) } });
  return { token: signAccessToken(user), refreshToken: token };
}

function auth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Not logged in." });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Session expired — please log in again." });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: "You don't have permission to do that." });
    }
    next();
  };
}

function isBlockedTest(test) {
  return test.ratingCount > 10 && test.rating < 3;
}

function sellerDisplayName(user) {
  return user.businessName || user.name;
}

// The single source of truth for "can this buyer use this test" — checked
// wherever it matters (attempting, rating). A test is accessible via a direct
// purchase, being included in a purchased bundle, or an unexpired all-access
// pass for that test's seller. Centralizing this means adding a new access
// path (like the pass) only requires updating it here, not at every call site.
async function hasTestAccess(db, buyerEmail, test) {
  const direct = await db.purchases.findOne({ testId: test.id, buyerEmail });
  if (direct) return true;

  const bundlePurchases = await db.bundlePurchases.find({ buyerEmail }).toArray();
  for (const p of bundlePurchases) {
    const bundle = await db.bundles.findOne({ id: p.bundleId });
    if (bundle?.testIds.includes(test.id)) return true;
  }

  const grant = await db.allAccessGrants.findOne({ buyerEmail, sellerEmail: test.sellerEmail });
  if (grant && grant.expiresAt > Date.now()) return true;

  return false;
}

function generateReferralCode(name) {
  const base = (name || "USER").replace(/[^a-zA-Z]/g, "").slice(0, 4).toUpperCase() || "USER";
  return `${base}${Math.floor(1000 + Math.random() * 9000)}`;
}

const AD_COST_HOMEPAGE = 500;
const AD_COST_CATEGORY = 200;
// Featured test listing (Dec 2026): a seller pays to show one test first in the catalogue for a week.
const FEATURE_PRICE = Number(process.env.FEATURE_PRICE) || 299;
const FEATURE_DAYS = 7;
// Advertiser refer & earn: an advertiser whose referred advertiser pays for
// their first ad gets one free ad (up to this many days; longer ads pay only
// for the extra days).
const FREE_AD_DAYS = Number(process.env.FREE_AD_DAYS) || 7;

// Real email sending. Two options, tried in this order:
//
// 1. RESEND_API_KEY — sends via Resend's HTTPS API (https://resend.com, free
//    tier available). Recommended for Railway and similar hosts: many cloud
//    platforms block outbound SMTP ports (25/465/587) to prevent spam abuse,
//    which makes direct SMTP time out even when the credentials are correct.
//    An HTTP API call goes over normal HTTPS (443), which is never blocked.
//
// 2. SMTP_HOST/PORT/USER/PASS/FROM — works great for local development and
//    for hosts that do allow outbound SMTP (this includes plain VPS hosting).
//
// If neither is configured, this falls back to printing the link to the
// console, so local dev still works without needing real email credentials.
let mailer = null;
if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
  mailer = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true", // true for port 465, false for 587/25
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

const emailMode = process.env.RESEND_API_KEY ? "resend" : mailer ? "smtp" : "none";
console.log(
  emailMode === "resend" ? "Email sending configured via Resend API." :
  emailMode === "smtp" ? `Email sending configured via SMTP host ${process.env.SMTP_HOST}` :
  "No email provider configured — emails will print to this console instead of sending. See .env.example."
);

async function sendEmail(to, subject, link, actionLabel) {
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1B2A4A;">
      <h2 style="margin: 0 0 16px;">${subject}</h2>
      <p style="font-size: 14px; line-height: 1.5; color: #3B4C72;">Click the button below to continue. This link expires soon for your security.</p>
      <a href="${link}" style="display: inline-block; margin: 16px 0; padding: 12px 22px; background: #1B2A4A; color: #FBF7EE; text-decoration: none; border-radius: 6px; font-weight: 600;">${actionLabel}</a>
      <p style="font-size: 12px; color: #79705C;">If the button doesn't work, copy this link into your browser:<br>${link}</p>
      <p style="font-size: 12px; color: #79705C;">If you didn't request this, you can safely ignore this email.</p>
    </div>`;

  if (emailMode === "none") {
    console.log(`\n--- email not sent (no provider configured) ---\nTo: ${to}\nSubject: ${subject}\nLink: ${link}\n------------------------------------------------\n`);
    return;
  }

  try {
    if (emailMode === "resend") {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: process.env.RESEND_FROM || "TestMandi <onboarding@resend.dev>", to, subject, html }),
      });
      if (!res.ok) throw new Error(`Resend API responded ${res.status}: ${await res.text()}`);
    } else {
      await mailer.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, html });
    }
  } catch (err) {
    // Never let an email failure break registration/reset itself — log it
    // and let the request succeed; the user can use "resend" if needed.
    console.error("Email send failed:", err.message);
  }
}

// Used to build links inside emails — separate from CORS_ORIGIN (which can be
// a comma-separated list and isn't safe to put straight into a URL). Set this
// to your single real frontend URL, e.g. https://testmandi.in
const PUBLIC_APP_URL = process.env.PUBLIC_APP_URL || (process.env.CORS_ORIGIN || "http://localhost:5173").split(",")[0].trim();

// --- Email verification via OTP (replaces the old click-a-link flow) -------
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const OTP_MAX_ATTEMPTS = 5;

function generateOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

async function sendOtpEmail(to, otp) {
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1B2A4A;">
      <h2 style="margin: 0 0 16px;">Verify your TestMandi account</h2>
      <p style="font-size: 14px; line-height: 1.5; color: #3B4C72;">Enter this code to verify your email. It expires in 10 minutes.</p>
      <div style="font-size: 32px; font-weight: 700; letter-spacing: 8px; background: #FBF7EE; color: #1B2A4A; padding: 16px 20px; border-radius: 8px; text-align: center; margin: 20px 0;">${otp}</div>
      <p style="font-size: 12px; color: #79705C;">If you didn't request this, you can safely ignore this email.</p>
    </div>`;
  await sendPlainEmail(to, "Your TestMandi verification code", html);
}

// Plain HTML email, no CTA button/link required — used for internal admin
// notifications rather than user-facing verify/reset emails.
async function sendPlainEmail(to, subject, htmlBody) {
  if (emailMode === "none") {
    console.log(`\n--- email not sent (no provider configured) ---\nTo: ${to}\nSubject: ${subject}\n------------------------------------------------\n`);
    return;
  }
  try {
    if (emailMode === "resend") {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: process.env.RESEND_FROM || "TestMandi <onboarding@resend.dev>", to, subject, html: htmlBody }),
      });
      if (!res.ok) throw new Error(`Resend API responded ${res.status}: ${await res.text()}`);
    } else {
      await mailer.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, html: htmlBody });
    }
  } catch (err) {
    console.error("Admin notification email failed:", err.message);
  }
}

// Fires on every new registration (buyer/seller/advertiser) to let you know
// right away — fire-and-forget so it never blocks or fails the user's own
// registration. Defaults to alimail791@gmail.com; override with the
// ADMIN_NOTIFY_EMAIL env var on Railway if you want it sent elsewhere.
const ADMIN_NOTIFY_EMAIL = process.env.ADMIN_NOTIFY_EMAIL || "alimail791@gmail.com";
function notifyAdminOfRegistration(user) {
  const roleLabel = user.role === "seller" ? "Seller" : user.role === "advertiser" ? "Advertiser" : "Buyer";
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1B2A4A;">
      <h2 style="margin: 0 0 16px;">New ${roleLabel} registered on TestMandi</h2>
      <table style="font-size: 14px; line-height: 1.6; color: #3B4C72;">
        <tr><td style="padding-right:12px; color:#79705C;">Name</td><td><strong>${user.name}</strong></td></tr>
        <tr><td style="padding-right:12px; color:#79705C;">Email</td><td>${user.email}</td></tr>
        <tr><td style="padding-right:12px; color:#79705C;">Phone</td><td>${user.phone || "—"}</td></tr>
        <tr><td style="padding-right:12px; color:#79705C;">Role</td><td>${roleLabel}</td></tr>
        ${user.businessName ? `<tr><td style="padding-right:12px; color:#79705C;">Business</td><td>${user.businessName}</td></tr>` : ""}
      </table>
    </div>`;
  sendPlainEmail(ADMIN_NOTIFY_EMAIL, `New ${roleLabel} registered: ${user.name}`, html).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Auth                                                                 */
/* ------------------------------------------------------------------ */
app.post("/api/auth/register", authLimiter, async (req, res) => {
  const { role, name, email, phone, password, businessName, referralCodeUsed } = req.body || {};
  if (!["buyer", "seller", "advertiser"].includes(role)) return res.status(400).json({ error: "Invalid account type." });
  if (!name?.trim() || !email?.trim() || !password?.trim()) return res.status(400).json({ error: "Missing required fields." });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  if ((role === "seller" || role === "advertiser") && !businessName?.trim()) {
    return res.status(400).json({ error: "Institute/business name is required for this account type." });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const existing = await db.users.findOne({ email: normalizedEmail });
  if (existing) return res.status(409).json({ error: "An account with that email already exists." });

  const passwordHash = await bcrypt.hash(password, 10);
  const otp = generateOtp();
  const user = {
    id: "u_" + Date.now(),
    role, name: name.trim(), email: normalizedEmail, phone: (phone || "").trim(),
    businessName: (businessName || "").trim(), passwordHash, bankDetails: null, createdAt: Date.now(),
    emailVerified: false, otpHash: hashToken(otp), otpExpiresAt: Date.now() + OTP_TTL_MS, otpAttempts: 0,
    resetTokenHash: null, resetTokenExpiresAt: null, refreshTokens: [],
  };

  if (role === "buyer") {
    user.referralCode = generateReferralCode(user.name);
    const referrer = referralCodeUsed
      ? await db.users.findOne({ referralCode: referralCodeUsed.trim().toUpperCase() })
      : null;
    user.referredBy = referrer ? referrer.email : null;
    user.referralBonusGranted = false;
    user.referralRewards = [];
  }

  if (role === "seller") {
    // Sellers get their own referral code too, for TestMandi's seller referral
    // program — separate from the buyer 50%-off program above. A seller who
    // refers another seller earns a cash bonus once that new seller publishes
    // their first test (see /api/tests), and a seller who refers a buyer earns
    // a cash bonus once that buyer's first purchase completes (see checkout
    // verify) — instead of a discount, since the referrer here is a business,
    // not a fellow shopper.
    user.referralCode = generateReferralCode(user.name);
    const referrer = referralCodeUsed
      ? await db.users.findOne({ referralCode: referralCodeUsed.trim().toUpperCase() })
      : null;
    user.referredBy = referrer ? referrer.email : null;
    user.referralBonusGranted = false;
    user.sellerReferralBonusTotal = 0;
    user.sellerReferralHistory = [];
  }

  if (role === "advertiser") {
    // Advertiser refer & earn: when an advertiser this user referred pays for
    // their first ad, the referrer earns one free ad (see completeCheckout).
    user.referralCode = generateReferralCode(user.name);
    const referrer = referralCodeUsed
      ? await db.users.findOne({ referralCode: referralCodeUsed.trim().toUpperCase() })
      : null;
    user.referredBy = referrer ? referrer.email : null;
    user.referralBonusGranted = false;
    user.freeAdCredits = 0;
    user.adReferralHistory = [];
  }

  await db.users.insertOne(user);
  await sendOtpEmail(user.email, otp);
  notifyAdminOfRegistration(user);

  const session = await issueSession(user);
  res.json({ ...session, user: publicUser(user) });
});

app.post("/api/auth/login", authLimiter, async (req, res) => {
  const { email, password, expectedRole } = req.body || {};
  const user = await db.users.findOne({ email: (email || "").trim().toLowerCase() });
  if (!user) return res.status(401).json({ error: "No matching account — check your details or register." });
  if (expectedRole && user.role !== expectedRole) return res.status(403).json({ error: "These credentials aren't an admin account." });

  const ok = await bcrypt.compare(password || "", user.passwordHash);
  if (!ok) return res.status(401).json({ error: "Incorrect password." });

  const session = await issueSession(user);
  res.json({ ...session, user: publicUser(user) });
});

app.post("/api/auth/refresh", authLimiter, async (req, res) => {
  const { refreshToken } = req.body || {};
  if (!refreshToken) return res.status(400).json({ error: "Missing refresh token." });
  const tokenHash = hashToken(refreshToken);
  const user = await db.users.findOne({ refreshTokens: { $elemMatch: { tokenHash, expiresAt: { $gt: Date.now() } } } });
  if (!user) return res.status(401).json({ error: "Refresh token invalid or expired — please log in again." });

  // Rotate: remove the used refresh token, issue a fresh pair.
  const prunedTokens = (user.refreshTokens || []).filter((t) => t.tokenHash !== tokenHash);
  await db.users.updateOne({ id: user.id }, { $set: { refreshTokens: prunedTokens } });
  const session = await issueSession({ ...user, refreshTokens: prunedTokens });
  res.json({ ...session, user: publicUser(user) });
});

app.post("/api/auth/logout", async (req, res) => {
  const { refreshToken } = req.body || {};
  if (refreshToken) {
    const tokenHash = hashToken(refreshToken);
    await db.users.updateOne(
      { "refreshTokens.tokenHash": tokenHash },
      { $pull: { refreshTokens: { tokenHash } } }
    );
  }
  res.json({ ok: true });
});

app.post("/api/auth/verify-email", async (req, res) => {
  const { uid, token } = req.body || {};
  const user = await db.users.findOne({ id: uid });
  if (!user || !user.verificationTokenHash || user.verificationTokenHash !== hashToken(token || "")) {
    return res.status(400).json({ error: "That verification link is invalid or has already been used." });
  }
  await db.users.updateOne({ id: uid }, { $set: { emailVerified: true, verificationTokenHash: null } });
  res.json({ ok: true });
});

app.post("/api/auth/resend-verification", auth, async (req, res) => {
  const user = await db.users.findOne({ id: req.user.sub });
  if (!user) return res.status(404).json({ error: "Account not found." });
  if (user.emailVerified) return res.json({ ok: true, alreadyVerified: true });

  const verificationToken = crypto.randomBytes(24).toString("hex");
  await db.users.updateOne({ id: user.id }, { $set: { verificationTokenHash: hashToken(verificationToken) } });

  await sendEmail(user.email, "Verify your TestMandi account", `${PUBLIC_APP_URL}/?verify=${verificationToken}&uid=${user.id}`, "Verify email");
  res.json({ ok: true, emailConfigured: emailMode !== "none" });
});

// OTP-based verification — the flow the signup form now uses: enter the
// 6-digit code emailed at registration, right there in the signup UI.
app.post("/api/auth/verify-otp", auth, async (req, res) => {
  const user = await db.users.findOne({ id: req.user.sub });
  if (!user) return res.status(404).json({ error: "Account not found." });
  if (user.emailVerified) return res.json({ ok: true, alreadyVerified: true });
  if (!user.otpHash || !user.otpExpiresAt || Date.now() > user.otpExpiresAt) {
    return res.status(400).json({ error: "That code has expired — request a new one." });
  }
  if ((user.otpAttempts || 0) >= OTP_MAX_ATTEMPTS) {
    return res.status(429).json({ error: "Too many incorrect attempts — request a new code." });
  }
  const otp = String(req.body?.otp || "").trim();
  if (!otp || hashToken(otp) !== user.otpHash) {
    await db.users.updateOne({ id: user.id }, { $inc: { otpAttempts: 1 } });
    return res.status(400).json({ error: "Incorrect code — please check and try again." });
  }
  await db.users.updateOne({ id: user.id }, { $set: { emailVerified: true, otpHash: null, otpExpiresAt: null, otpAttempts: 0 } });
  res.json({ ok: true });
});

app.post("/api/auth/resend-otp", auth, authLimiter, async (req, res) => {
  const user = await db.users.findOne({ id: req.user.sub });
  if (!user) return res.status(404).json({ error: "Account not found." });
  if (user.emailVerified) return res.json({ ok: true, alreadyVerified: true });

  const otp = generateOtp();
  await db.users.updateOne({ id: user.id }, { $set: { otpHash: hashToken(otp), otpExpiresAt: Date.now() + OTP_TTL_MS, otpAttempts: 0 } });
  await sendOtpEmail(user.email, otp);
  res.json({ ok: true, emailConfigured: emailMode !== "none" });
});

app.post("/api/auth/forgot-password", authLimiter, async (req, res) => {
  const normalizedEmail = (req.body?.email || "").trim().toLowerCase();
  const user = await db.users.findOne({ email: normalizedEmail });
  // Always respond the same way whether or not the account exists, so this
  // endpoint can't be used to check which emails are registered. Whether
  // SMTP is configured at all is server-wide, not per-user, so it's safe to
  // include — it just lets the frontend show an accurate message.
  const genericResponse = { ok: true, message: "If that email is registered, a reset link has been sent.", emailConfigured: emailMode !== "none" };
  if (!user) return res.json(genericResponse);

  const resetToken = crypto.randomBytes(24).toString("hex");
  await db.users.updateOne(
    { id: user.id },
    { $set: { resetTokenHash: hashToken(resetToken), resetTokenExpiresAt: Date.now() + 60 * 60 * 1000 } } // 1 hour
  );

  await sendEmail(user.email, "Reset your TestMandi password", `${PUBLIC_APP_URL}/?reset=${resetToken}&uid=${user.id}`, "Reset password");
  res.json(genericResponse);
});

app.post("/api/auth/reset-password", authLimiter, async (req, res) => {
  const { uid, token, newPassword } = req.body || {};
  const user = await db.users.findOne({ id: uid });
  if (!user || !user.resetTokenHash || user.resetTokenHash !== hashToken(token || "") || user.resetTokenExpiresAt < Date.now()) {
    return res.status(400).json({ error: "That reset link is invalid or has expired — request a new one." });
  }
  if (!newPassword || newPassword.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await db.users.updateOne(
    { id: uid },
    { $set: { passwordHash, resetTokenHash: null, resetTokenExpiresAt: null, refreshTokens: [] } } // log out everywhere
  );
  res.json({ ok: true });
});

app.get("/api/auth/me", auth, async (req, res) => {
  const user = await db.users.findOne({ id: req.user.sub });
  if (!user) return res.status(404).json({ error: "Account not found." });
  // Count opening the app as activity (feeds the 5-day inactivity reminder).
  db.users.updateOne({ id: user.id }, { $set: { lastActiveAt: Date.now() } }).catch(() => {});
  res.json({ user: publicUser(user) });
});

// Change your own email and/or password (any logged-in role — surfaced in
// the UI for admin first, since that account has no email-recovery flow
// worth relying on for itself).
app.post("/api/auth/update-account", auth, authLimiter, async (req, res) => {
  const { currentPassword, newEmail, newPassword } = req.body || {};
  if (!currentPassword) return res.status(400).json({ error: "Enter your current password to confirm this change." });
  const user = await db.users.findOne({ id: req.user.sub });
  if (!user) return res.status(404).json({ error: "Account not found." });

  const ok = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!ok) return res.status(401).json({ error: "Current password is incorrect." });

  const update = {};
  if (newEmail && newEmail.trim().toLowerCase() !== user.email) {
    const email = newEmail.trim().toLowerCase();
    const taken = await db.users.findOne({ email, id: { $ne: user.id } });
    if (taken) return res.status(409).json({ error: "That email is already in use by another account." });
    update.email = email;
  }
  if (newPassword) {
    if (newPassword.length < 8) return res.status(400).json({ error: "New password must be at least 8 characters." });
    update.passwordHash = await bcrypt.hash(newPassword, 10);
    update.refreshTokens = []; // log out everywhere else on password change
  }
  if (Object.keys(update).length === 0) return res.status(400).json({ error: "Nothing to update." });

  await db.users.updateOne({ id: user.id }, { $set: update });
  const fresh = await db.users.findOne({ id: user.id });
  const session = await issueSession(fresh);
  res.json({ ...session, user: publicUser(fresh) });
});

/* ------------------------------------------------------------------ */
/* Settings — persisted, admin-controlled platform config              */
/* ------------------------------------------------------------------ */
const DEFAULT_SELLER_SHARE = 80;

async function getSellerSharePercent() {
  const doc = await db.meta.findOne({ _id: "settings" });
  return doc?.sellerSharePercent ?? DEFAULT_SELLER_SHARE;
}

app.get("/api/settings", async (req, res) => {
  res.json({ sellerSharePercent: await getSellerSharePercent() });
});

app.put("/api/admin/settings", auth, requireRole("admin"), async (req, res) => {
  const pct = Number(req.body?.sellerSharePercent);
  if (!Number.isFinite(pct) || pct < 10 || pct > 95) {
    return res.status(400).json({ error: "sellerSharePercent must be a number between 10 and 95." });
  }
  await db.meta.updateOne({ _id: "settings" }, { $set: { sellerSharePercent: pct } }, { upsert: true });
  res.json({ sellerSharePercent: pct });
});

/* ------------------------------------------------------------------ */
/* Categories                                                          */
/* ------------------------------------------------------------------ */
app.get("/api/categories", async (req, res) => {
  const doc = await db.meta.findOne({ _id: "categories" });
  res.json({ categories: doc?.list || [] });
});

app.post("/api/categories", auth, requireRole("admin"), async (req, res) => {
  const name = (req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "Category name required." });
  const doc = await db.meta.findOne({ _id: "categories" });
  if ((doc?.list || []).some((c) => c.toLowerCase() === name.toLowerCase())) {
    return res.status(409).json({ error: "That category already exists." });
  }
  await db.meta.updateOne({ _id: "categories" }, { $push: { list: name } });
  const updated = await db.meta.findOne({ _id: "categories" });
  res.json({ categories: updated.list });
});

app.delete("/api/categories/:name", auth, requireRole("admin"), async (req, res) => {
  const name = req.params.name;
  const inUse = await db.tests.findOne({ category: name });
  if (inUse) return res.status(409).json({ error: "Category is still used by live tests — reassign or remove those first." });
  await db.meta.updateOne({ _id: "categories" }, { $pull: { list: name } });
  const updated = await db.meta.findOne({ _id: "categories" });
  res.json({ categories: updated.list });
});

/* ------------------------------------------------------------------ */
/* Tests                                                                */
/* ------------------------------------------------------------------ */
// Strips the real question content (text, options, correct answer index,
// explanation) out of a test before it goes out on a route anyone can hit
// without having bought the test. Replaced with safe, derived summary
// fields — questionCount and the distinct topic names — so marketplace
// cards, SEO pages, etc. keep working without ever shipping the answer key
// to an unauthenticated visitor.
function publicTest(test) {
  const { questions, coverKey, ...rest } = test;
  rest.hasCover = !!coverKey;
  const seen = new Set();
  const topics = [];
  for (const q of questions || []) {
    const t = (q.topic || "").trim();
    if (t && !seen.has(t)) { seen.add(t); topics.push(t); }
  }
  return { ...rest, questionCount: (questions || []).length, topics };
}

// The public listing only needs summary fields. Pulling every test with all of
// its questions out of MongoDB made this endpoint take minutes once the catalogue
// grew past a few hundred tests (clients timed out and the homepage stayed
// empty), so the question count and topic list are computed inside the database
// and the result is cached briefly.
// The list is held in memory and rebuilt in the background: visitors are
// always served the last good copy instantly, and only the very first request
// after a restart (before the warm-up finishes) ever waits for MongoDB.
// Simultaneous rebuild requests share one in-flight query.
let testListCache = { at: 0, body: null, byId: null };
let testListBuilding = null;
const TEST_LIST_REFRESH_MS = 5 * 60 * 1000;

async function buildPublicTestList() {
  const rows = await db.tests.aggregate([
    { $addFields: {
        questionCount: { $size: { $ifNull: ["$questions", []] } },
        topics: { $setUnion: [[], { $ifNull: ["$questions.topic", []] }] },
      },
    },
    { $project: { _id: 0, questions: 0, partnerRef: 0 } },
  ], { allowDiskUse: true }).toArray();
  const now = Date.now();
  const list = rows.map(({ coverKey, ...t }) => ({ ...t, featured: (t.featuredUntil || 0) > now, hasCover: !!coverKey, topics: (t.topics || []).map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean) }));
  // Featured tests (paid by sellers) come first; the order is otherwise unchanged.
  return list.filter((t) => t.featured).concat(list.filter((t) => !t.featured));
}

function refreshTestList() {
  if (!testListBuilding) {
    const started = Date.now();
    testListBuilding = buildPublicTestList()
      .then((all) => {
        testListCache = {
          at: Date.now(),
          body: { tests: all.filter((t) => !isBlockedTest(t)) },
          byId: Object.fromEntries(all.map((t) => [t.id, t])),
        };
        console.log(`Test list rebuilt: ${all.length} tests in ${Date.now() - started}ms`);
        return testListCache;
      })
      .catch((err) => {
        console.error("Test list rebuild failed:", err.message);
        if (!testListCache.body) throw err;
        return testListCache;
      })
      .finally(() => { testListBuilding = null; });
  }
  return testListBuilding;
}

// Returns the cached list, kicking off a background refresh if it is stale.
async function getTestList() {
  if (!testListCache.body) return refreshTestList();
  if (Date.now() - testListCache.at > TEST_LIST_REFRESH_MS) refreshTestList();
  return testListCache;
}

refreshTestList().catch(() => {});
setInterval(() => refreshTestList().catch(() => {}), TEST_LIST_REFRESH_MS);

app.get("/api/tests", async (req, res) => {
  try {
    const { body } = await getTestList();
    res.set("Cache-Control", "public, max-age=30");
    res.json(body);
  } catch (err) {
    console.error("Listing tests failed:", err.message);
    res.status(500).json({ error: "Couldn't load tests right now." });
  }
});

// Free sample questions shown on a test's public page (SEO + buyer trust).
// Only for the official TestMandi catalogue (seller "Raise"): other sellers
// never agreed to give questions away, so their tests return an empty list.
// Just the first few questions, with answer and explanation, so the page has
// real, unique content without exposing the rest of the paid test.
const SAMPLE_SELLERS = new Set(["raiseacademy999@gmail.com"]);
const SAMPLE_COUNT = 3;
app.get("/api/tests/:id/sample", async (req, res) => {
  try {
    const test = await db.tests.findOne(
      { id: req.params.id },
      { projection: { _id: 0, sellerEmail: 1, questions: { $slice: SAMPLE_COUNT } } },
    );
    if (!test) return res.status(404).json({ error: "Test not found." });
    res.set("Cache-Control", "public, max-age=3600");
    if (!SAMPLE_SELLERS.has(test.sellerEmail)) return res.json({ questions: [] });
    const questions = (test.questions || []).slice(0, SAMPLE_COUNT)
      .filter((q) => q && q.text && Array.isArray(q.options))
      .map((q) => ({
        text: q.text,
        options: q.options,
        correct: Number.isInteger(q.correct) ? q.correct : null,
        explanation: q.explanation || "",
        topic: q.topic || "",
      }));
    res.json({ questions });
  } catch (err) {
    console.error("Sample questions failed:", err.message);
    res.status(500).json({ error: "Couldn't load sample questions." });
  }
});

// The real questions — including the correct-answer index and explanation —
// for one test. Unlike GET /api/tests (public, answers stripped), this is
// gated behind actually having access: a buyer who purchased it (directly,
// via a bundle, or an all-access pass), the seller who owns it, or an admin.
// The frontend fetches this on demand, exactly when someone starts an
// attempt or reviews a completed one — never as part of the public listing.
app.get("/api/tests/:id/full", auth, async (req, res) => {
  const test = await db.tests.findOne({ id: req.params.id });
  if (!test) return res.status(404).json({ error: "Test not found." });
  const isOwner = req.user.role === "seller" && test.sellerEmail === req.user.email;
  const isAdmin = req.user.role === "admin";
  const isBuyerWithAccess = req.user.role === "buyer" && (await hasTestAccess(db, req.user.email, test));
  if (!isOwner && !isAdmin && !isBuyerWithAccess) {
    return res.status(403).json({ error: "You don't have access to this test's questions yet." });
  }
  res.json({ test });
});

app.get("/api/tests/mine", auth, requireRole("seller"), async (req, res) => {
  const mine = await db.tests.find({ sellerEmail: req.user.email }).toArray();
  const withSales = await Promise.all(mine.map(async (t) => {
    const sales = await db.purchases.find({ testId: t.id }).toArray();
    return { ...t, hasCover: !!t.coverKey, unitsSold: sales.length, gross: sales.reduce((s, p) => s + p.price, 0) };
  }));
  res.json({ tests: withSales });
});

app.post("/api/tests", auth, requireRole("seller"), async (req, res) => {
  const { title, category, price, duration, description, questions } = req.body || {};
  if (!title?.trim() || !category || !price || !duration || !Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ error: "Missing required test fields, or no questions supplied." });
  }
  const seller = await db.users.findOne({ email: req.user.email });
  const isFirstTestEver = (await db.tests.countDocuments({ sellerEmail: req.user.email })) === 0;

  const test = {
    id: "t_" + Date.now(),
    title: title.trim(), category, price: Number(price), duration: Number(duration),
    description: description || "", questions,
    sellerEmail: req.user.email, sellerName: sellerDisplayName(seller),
    rating: 0, ratingCount: 0, createdAt: Date.now(),
  };
  await db.tests.insertOne(test);
  refreshTestList().catch(() => {});
  followRoutes.notifyFollowers(req.user.email, { ...test, kind: "test" });

  // Seller referral program: if this seller was referred by another seller,
  // and this is their very first published test, credit the referrer a flat
  // ₹200 cash bonus straight to their payout balance.
  if (isFirstTestEver && seller.referredBy && !seller.referralBonusGranted) {
    const referrer = await db.users.findOne({ email: seller.referredBy });
    if (referrer?.role === "seller") {
      await db.users.updateOne({ id: seller.id }, { $set: { referralBonusGranted: true } });
      await db.users.updateOne(
        { email: seller.referredBy },
        {
          $inc: { sellerReferralBonusTotal: 200 },
          $push: { sellerReferralHistory: { id: "srb_" + Date.now(), ts: Date.now(), amount: 200, type: "seller_joined", fromName: seller.name } },
        }
      );
    }
  }

  res.json({ test });
});

app.delete("/api/tests/:id", auth, requireRole("admin"), async (req, res) => {
  const result = await db.tests.deleteOne({ id: req.params.id });
  refreshTestList().catch(() => {});
  if (result.deletedCount === 0) return res.status(404).json({ error: "Test not found." });
  // A test can't be sold on its own after this, but leave any bundle references
  // alone rather than silently rewriting a seller's bundle contents.
  res.json({ ok: true });
});

app.post("/api/tests/:id/rate", auth, requireRole("buyer"), async (req, res) => {
  const value = Number(req.body?.value);
  const reviewText = (req.body?.reviewText || "").trim().slice(0, 600);
  if (!value || value < 1 || value > 5) return res.status(400).json({ error: "Rating must be 1-5." });
  const test = await db.tests.findOne({ id: req.params.id });
  if (!test) return res.status(404).json({ error: "Test not found." });

  if (!(await hasTestAccess(db, req.user.email, test))) return res.status(403).json({ error: "You can only rate tests you've purchased." });

  const buyer = await db.users.findOne({ email: req.user.email });
  const ratedTestIds = buyer.ratedTestIds || [];
  if (ratedTestIds.includes(test.id)) return res.status(409).json({ error: "You've already rated this test." });

  const newCount = test.ratingCount + 1;
  const newRating = (test.rating * test.ratingCount + value) / newCount;
  await db.tests.updateOne({ id: test.id }, { $set: { rating: newRating, ratingCount: newCount } });
  refreshTestList().catch(() => {});
  await db.users.updateOne({ id: buyer.id }, { $push: { ratedTestIds: test.id } });

  // Every rating is stored (text optional) so the star breakdown is complete.
  await db.reviews.insertOne({
    id: "rev_" + Date.now(), testId: test.id, buyerEmail: buyer.email,
    buyerName: buyer.name, value, text: reviewText, ts: Date.now(),
  });

  const updatedTest = await db.tests.findOne({ id: test.id });
  res.json({ test: publicTest(updatedTest) });
});

app.get("/api/tests/:id/reviews", async (req, res) => {
  const reviews = await db.reviews.find({ testId: req.params.id }).sort({ ts: -1 }).limit(50).toArray();
  const breakdown = await ratingBreakdown(db, { testId: req.params.id });
  res.json({ breakdown, reviews: reviews.map((r) => ({ buyerName: r.buyerName, value: r.value, text: r.text, ts: r.ts })) });
});

/* ------------------------------------------------------------------ */
/* Resources (worksheets, notes, slides…) — see resources.js           */
/* ------------------------------------------------------------------ */
registerTestCoverRoutes(app, { db, auth, requireRole, onTestChanged: () => refreshTestList().catch(() => {}) });

const resourceRoutes = registerResourceRoutes(app, {
  db, auth, requireRole, sellerDisplayName,
  onPublished: (resource) => { followRoutes.notifyFollowers(resource.sellerEmail, { ...resource, kind: "resource" }); },
});

/* ------------------------------------------------------------------ */
/* Blog — see blog.js                                                   */
/* ------------------------------------------------------------------ */
await registerBlogRoutes(app, { db, auth, requireRole });

/* ------------------------------------------------------------------ */
/* Follow a seller — see follow.js                                      */
/* ------------------------------------------------------------------ */
const followRoutes = registerFollowRoutes(app, {
  db, auth, requireRole, sendPlainEmail, unsubSig, sellerDisplayName,
  publicAppUrl: PUBLIC_APP_URL,
  publicApiUrl: process.env.PUBLIC_API_URL || "https://testmandiserver-production.up.railway.app",
});

/* ------------------------------------------------------------------ */
/* Raise network: ClassCoach tutors sell tests here — see partner.js    */
/* ------------------------------------------------------------------ */
registerPartnerRoutes(app, {
  db, hashToken, sendEmail, publicAppUrl: PUBLIC_APP_URL, sellerDisplayName, generateReferralCode,
  notifyAdminOfRegistration, refreshTestList,
  onPublished: (test) => followRoutes.notifyFollowers(test.sellerEmail, { ...test, kind: "test" }),
  savePartnerResource: resourceRoutes.savePartnerResource,
});

/* ------------------------------------------------------------------ */
/* Bundles                                                              */
/* ------------------------------------------------------------------ */
app.get("/api/bundles", async (req, res) => {
  const all = await db.bundles.find({}).toArray();
  res.json({ bundles: all });
});

app.get("/api/bundles/mine", auth, requireRole("seller"), async (req, res) => {
  const mine = await db.bundles.find({ sellerEmail: req.user.email }).toArray();
  const withSales = await Promise.all(mine.map(async (b) => {
    const sales = await db.bundlePurchases.find({ bundleId: b.id }).toArray();
    return { ...b, unitsSold: sales.length, gross: sales.reduce((s, p) => s + p.price, 0) };
  }));
  res.json({ bundles: withSales });
});

app.post("/api/bundles", auth, requireRole("seller"), async (req, res) => {
  const { title, description, price, testIds } = req.body || {};
  if (!title?.trim() || !price || !Array.isArray(testIds) || testIds.length < 2) {
    return res.status(400).json({ error: "A bundle needs a title, a price, and at least 2 tests." });
  }
  const ownedTests = await db.tests.find({ id: { $in: testIds }, sellerEmail: req.user.email }).toArray();
  if (ownedTests.length !== testIds.length) return res.status(403).json({ error: "You can only bundle your own published tests." });

  const seller = await db.users.findOne({ email: req.user.email });
  const bundle = {
    id: "b_" + Date.now(), title: title.trim(), description: description || "", price: Number(price), testIds,
    sellerEmail: req.user.email, sellerName: sellerDisplayName(seller), createdAt: Date.now(),
  };
  await db.bundles.insertOne(bundle);
  res.json({ bundle });
});

app.delete("/api/bundles/:id", auth, requireRole("admin"), async (req, res) => {
  const result = await db.bundles.deleteOne({ id: req.params.id });
  if (result.deletedCount === 0) return res.status(404).json({ error: "Bundle not found." });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Ads                                                                  */
/* ------------------------------------------------------------------ */
app.get("/api/ads", async (req, res) => {
  const active = await db.ads.find({ endTs: { $gt: Date.now() } }).toArray();
  res.json({ ads: active });
});

app.get("/api/ads/mine", auth, requireRole("advertiser"), async (req, res) => {
  const mine = await db.ads.find({ advertiserEmail: req.user.email }).sort({ startTs: -1 }).toArray();
  res.json({ ads: mine });
});

app.delete("/api/ads/:id", auth, requireRole("admin"), async (req, res) => {
  const result = await db.ads.deleteOne({ id: req.params.id });
  if (result.deletedCount === 0) return res.status(404).json({ error: "Ad not found." });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Referrals                                                            */
/* ------------------------------------------------------------------ */
app.get("/api/referrals/mine", auth, async (req, res) => {
  if (!["buyer", "seller", "advertiser"].includes(req.user.role)) return res.status(403).json({ error: "Not available for this account type." });
  let user = await db.users.findOne({ email: req.user.email });

  // Accounts created before referral codes existed for this role (or before
  // sellers had them at all) won't have one on record — generate and save
  // one now rather than showing "ref=undefined" forever.
  if (!user.referralCode) {
    const code = generateReferralCode(user.name);
    await db.users.updateOne({ id: user.id }, { $set: { referralCode: code } });
    user = { ...user, referralCode: code };
  }

  const referredCount = await db.users.countDocuments({ referredBy: user.email });
  if (req.user.role === "advertiser") {
    return res.json({
      referralCode: user.referralCode, referredCount,
      freeAdCredits: user.freeAdCredits || 0, freeAdDays: FREE_AD_DAYS,
      history: (user.adReferralHistory || []).slice().sort((a, b) => b.ts - a.ts),
    });
  }
  if (req.user.role === "seller") {
    return res.json({
      referralCode: user.referralCode, referredCount,
      bonusTotal: user.sellerReferralBonusTotal || 0,
      history: (user.sellerReferralHistory || []).slice().sort((a, b) => b.ts - a.ts),
    });
  }
  res.json({ referralCode: user.referralCode, referredCount, rewards: user.referralRewards || [] });
});

/* ------------------------------------------------------------------ */
/* Checkout — real Razorpay order creation + signature verification.   */
/* The server always computes the amount itself (never trusts a client-  */
/* sent price) and remembers what each order was for, so verify() can't  */
/* be tricked into unlocking something the buyer didn't actually pay for. */
/* ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ */
/* Coupons — a seller can create a discount code for one specific test  */
/* or all of their tests; buyers apply it at checkout.                  */
/* ------------------------------------------------------------------ */
app.post("/api/coupons", auth, requireRole("seller"), async (req, res) => {
  const { code, testId, discountPercent, maxUses, expiresAt } = req.body || {};
  const cleanCode = (code || "").trim().toUpperCase();
  if (!cleanCode || cleanCode.length < 3) return res.status(400).json({ error: "Enter a code at least 3 characters long." });
  const pct = Number(discountPercent);
  if (!pct || pct < 1 || pct > 90) return res.status(400).json({ error: "Discount must be between 1% and 90%." });

  if (testId) {
    const test = await db.tests.findOne({ id: testId, sellerEmail: req.user.email });
    if (!test) return res.status(404).json({ error: "Test not found, or it isn't one of yours." });
  }

  const existing = await db.coupons.findOne({ code: cleanCode });
  if (existing) return res.status(409).json({ error: "That code is already in use — pick another." });

  const coupon = {
    id: "cpn_" + Date.now(), code: cleanCode, sellerEmail: req.user.email,
    testId: testId || null, discountPercent: pct,
    maxUses: maxUses ? Number(maxUses) : null, usedCount: 0,
    expiresAt: expiresAt ? Number(expiresAt) : null, createdAt: Date.now(),
  };
  await db.coupons.insertOne(coupon);
  res.json({ coupon });
});

app.get("/api/coupons/mine", auth, requireRole("seller"), async (req, res) => {
  const mine = await db.coupons.find({ sellerEmail: req.user.email }).toArray();
  res.json({ coupons: mine });
});

app.delete("/api/coupons/:id", auth, requireRole("seller"), async (req, res) => {
  const result = await db.coupons.deleteOne({ id: req.params.id, sellerEmail: req.user.email });
  if (result.deletedCount === 0) return res.status(404).json({ error: "Coupon not found, or it isn't yours." });
  res.json({ ok: true });
});

// Validates a coupon against a specific item without redeeming it — lets the
// checkout UI show the discounted price before the buyer commits to paying.
async function validateCoupon(code, item, sellerEmail) {
  const coupon = await db.coupons.findOne({ code: (code || "").trim().toUpperCase() });
  if (!coupon) return { error: "Coupon not found." };
  if (coupon.sellerEmail !== sellerEmail) return { error: "This coupon isn't valid for this seller's item." };
  if (coupon.testId && coupon.testId !== item.id) return { error: "This coupon isn't valid for this item." };
  if (coupon.expiresAt && coupon.expiresAt < Date.now()) return { error: "This coupon has expired." };
  if (coupon.maxUses && coupon.usedCount >= coupon.maxUses) return { error: "This coupon has reached its usage limit." };
  return { coupon };
}


// Prices a cart on the server. Every price comes from the database, never the
// client. A coupon applies to each item it's valid for (same seller, and the
// specific test if the coupon is tied to one); a referral reward takes 50% off
// the single most expensive item. Returns per-line amounts so each seller is
// credited exactly what was paid for their item.
const CART_MAX_ITEMS = 20;
async function priceCart(buyerEmail, rawItems, { couponCode, applyReward }) {
  const seen = new Set();
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .filter((i) => ["test", "bundle", "resource"].includes(i?.kind) && typeof i.itemId === "string")
    .filter((i) => { const k = `${i.kind}:${i.itemId}`; if (seen.has(k)) return false; seen.add(k); return true; });
  if (items.length === 0) return { error: "Your cart is empty." };
  if (items.length > CART_MAX_ITEMS) return { error: `A cart can hold up to ${CART_MAX_ITEMS} items.` };

  const lines = [];
  for (const i of items) {
    const doc = i.kind === "test" ? await db.tests.findOne({ id: i.itemId })
      : i.kind === "bundle" ? await db.bundles.findOne({ id: i.itemId })
      : await db.resources.findOne({ id: i.itemId, status: "live" });
    if (!doc) return { error: "One of the items in your cart is no longer available. Remove it and try again.", missing: i };
    if (i.kind === "test" && (await hasTestAccess(db, buyerEmail, doc))) return { error: `You already own "${doc.title}". Remove it from your cart.`, owned: i };
    if (i.kind === "bundle" && (await db.bundlePurchases.findOne({ bundleId: doc.id, buyerEmail }))) return { error: `You already own "${doc.title}". Remove it from your cart.`, owned: i };
    if (i.kind === "resource" && (await db.resourcePurchases.findOne({ resourceId: doc.id, buyerEmail }))) return { error: `You already own "${doc.title}". Remove it from your cart.`, owned: i };
    lines.push({ kind: i.kind, itemId: doc.id, title: doc.title, sellerEmail: doc.sellerEmail, listPrice: Number(doc.price) || 0, amount: Number(doc.price) || 0, doc });
  }

  let couponId = null;
  if (couponCode) {
    let applied = false, firstError = null;
    for (const l of lines) {
      const { coupon, error } = await validateCoupon(couponCode, l.doc, l.doc.sellerEmail);
      if (error) { firstError = firstError || error; continue; }
      couponId = coupon.id; applied = true;
      l.amount = Math.round(l.amount * (1 - coupon.discountPercent / 100));
    }
    if (!applied) return { error: firstError === "Coupon not found." ? firstError : "That coupon doesn't apply to anything in your cart." };
  }

  let rewardId = null;
  if (applyReward) {
    const buyer = await db.users.findOne({ email: buyerEmail });
    const reward = (buyer.referralRewards || []).find((r) => !r.used);
    const top = lines.reduce((a, b) => (b.amount > (a?.amount ?? -1) ? b : a), null);
    if (reward && top && top.amount > 0) { rewardId = reward.id; top.amount = Math.round(top.amount * 0.5); }
  }

  const total = lines.reduce((s2, l) => s2 + l.amount, 0);
  return {
    lines: lines.map(({ doc, ...l }) => l),
    subtotal: lines.reduce((s2, l) => s2 + l.listPrice, 0),
    total, couponId, rewardId,
  };
}

// Lets the cart page show the real total (after coupon/reward) before paying.
app.post("/api/checkout/quote", auth, requireRole("buyer"), async (req, res) => {
  const q = await priceCart(req.user.email, req.body?.items, { couponCode: req.body?.couponCode, applyReward: req.body?.applyReward });
  if (q.error) return res.status(400).json(q);
  res.json({ lines: q.lines, subtotal: q.subtotal, total: q.total });
});

app.post("/api/checkout/create-order", auth, authLimiter, async (req, res) => {
  if (!razorpay) return res.status(503).json({ error: "Payments aren't configured yet — add RAZORPAY_KEY_ID / SECRET to .env." });

  const { kind, itemId, adDraft, applyReward, couponCode } = req.body || {};
  let amount, description, rewardId = null, couponId = null, cartLines = null, freeAdUsed = false;

  if (kind === "cart") {
    if (req.user.role !== "buyer") return res.status(403).json({ error: "Only buyer accounts can check out a cart." });
    const q = await priceCart(req.user.email, req.body?.items, { couponCode, applyReward });
    if (q.error) return res.status(400).json(q);
    cartLines = q.lines; amount = q.total; couponId = q.couponId; rewardId = q.rewardId;
    description = `${q.lines.length} item${q.lines.length > 1 ? "s" : ""} from TestMandi`;
  } else if (kind === "test" || kind === "bundle" || kind === "resource") {
    if (req.user.role !== "buyer") return res.status(403).json({ error: "Only buyer accounts can purchase tests, bundles or resources." });
    const item = kind === "test" ? await db.tests.findOne({ id: itemId })
      : kind === "bundle" ? await db.bundles.findOne({ id: itemId })
      : await db.resources.findOne({ id: itemId, status: "live" });
    if (!item) return res.status(404).json({ error: "Item not found." });
    if (kind === "resource" && (await db.resourcePurchases.findOne({ resourceId: item.id, buyerEmail: req.user.email }))) {
      return res.status(409).json({ error: "You already own this resource. Find it under My Learning → Resources." });
    }
    amount = item.price;
    description = item.title;

    if (applyReward) {
      const buyer = await db.users.findOne({ email: req.user.email });
      const reward = (buyer.referralRewards || []).find((r) => !r.used);
      if (reward) { rewardId = reward.id; amount = Math.round(amount * 0.5); }
    }

    if (couponCode) {
      const { coupon, error } = await validateCoupon(couponCode, item, item.sellerEmail);
      if (error) return res.status(400).json({ error });
      couponId = coupon.id;
      amount = Math.round(amount * (1 - coupon.discountPercent / 100));
    }
  } else if (kind === "feature") {
    if (req.user.role !== "seller") return res.status(403).json({ error: "Only seller accounts can feature a test." });
    const test = await db.tests.findOne({ id: itemId, sellerEmail: req.user.email });
    if (!test) return res.status(404).json({ error: "Test not found in your account." });
    amount = FEATURE_PRICE;
    description = `Featured listing for 7 days: ${test.title}`;
  } else if (kind === "pass") {
    if (req.user.role !== "buyer") return res.status(403).json({ error: "Only buyer accounts can purchase an all-access pass." });
    const pass = await db.allAccessPasses.findOne({ id: itemId });
    if (!pass) return res.status(404).json({ error: "All-access pass not found." });
    const seller = await db.users.findOne({ email: pass.sellerEmail });
    amount = pass.price;
    description = `All-access pass — ${sellerDisplayName(seller)}`;
  } else if (kind === "ad") {
    if (req.user.role !== "advertiser") return res.status(403).json({ error: "Only advertiser accounts can purchase ads." });
    if (!adDraft?.headline?.trim() || !adDraft?.body?.trim() || !adDraft?.days || adDraft.days < 1) {
      return res.status(400).json({ error: "Ad headline, text, and at least 1 day are required." });
    }
    const catDoc = await db.meta.findOne({ _id: "categories" });
    if (adDraft.placement !== "homepage" && !(catDoc?.list || []).includes(adDraft.placement)) {
      return res.status(400).json({ error: "Invalid ad placement." });
    }
    const costPerDay = adDraft.placement === "homepage" ? AD_COST_HOMEPAGE : AD_COST_CATEGORY;
    amount = costPerDay * Number(adDraft.days);
    description = `Ad: ${adDraft.headline}`;
    if (adDraft.useFreeAd) {
      const advertiser = await db.users.findOne({ email: req.user.email });
      if ((advertiser.freeAdCredits || 0) < 1) return res.status(400).json({ error: "You don't have a free ad to use right now." });
      freeAdUsed = true;
      amount = costPerDay * Math.max(0, Number(adDraft.days) - FREE_AD_DAYS);
      description = `Ad: ${adDraft.headline} (free ad applied)`;
    }
  } else {
    return res.status(400).json({ error: "Invalid checkout kind." });
  }

  // Free items (price 0, or a reward discount that brings it to 0) never touch
  // Razorpay at all — Razorpay doesn't support zero-amount orders anyway, and
  // there's nothing to pay for.
  if (amount <= 0) {
    const pending = { kind, itemId: itemId || null, adDraft: adDraft || null, rewardId, couponId, amount: 0, cartLines, freeAdUsed };
    const result = await completeCheckout(pending, req.user.email, null);
    return res.json({ free: true, success: true, ...result });
  }

  try {
    const order = await razorpay.orders.create({
      amount: Math.round(amount * 100), // paise
      currency: "INR",
      receipt: `${kind}_${Date.now()}`,
    });

    await db.pendingOrders.insertOne({
      orderId: order.id, kind, itemId: itemId || null, adDraft: adDraft || null, rewardId, couponId, cartLines, freeAdUsed,
      amount, buyerEmail: req.user.email, createdAt: Date.now(),
    });

    res.json({ order, keyId: process.env.RAZORPAY_KEY_ID, amount, description });
  } catch (err) {
    const detail = err?.error?.description || err?.message || JSON.stringify(err);
    console.error("Razorpay create-order error:", detail);
    res.status(502).json({ error: "Razorpay order creation failed.", detail });
  }
});

async function completeCheckout(pending, buyerEmail, paymentId) {
  // A cart is completed as one purchase per line, each at the amount actually
  // charged for it; the coupon and referral reward are consumed once.
  if (pending.kind === "cart") {
    const purchases = [];
    for (const l of pending.cartLines || []) {
      const r = await completeCheckout({ kind: l.kind, itemId: l.itemId, amount: l.amount, rewardId: null, couponId: null }, buyerEmail, paymentId);
      if (r?.purchase) purchases.push({ kind: l.kind, purchase: r.purchase });
    }
    if (pending.couponId) await db.coupons.updateOne({ id: pending.couponId }, { $inc: { usedCount: 1 } });
    if (pending.rewardId) {
      const buyer = await db.users.findOne({ email: buyerEmail });
      const updatedRewards = (buyer.referralRewards || []).map((r) => (r.id === pending.rewardId ? { ...r, used: true } : r));
      await db.users.updateOne({ id: buyer.id }, { $set: { referralRewards: updatedRewards } });
    }
    return { purchases };
  }

  let result;
  if (pending.kind === "feature") {
    // Featured week stacks on top of a week still running.
    const test = await db.tests.findOne({ id: pending.itemId });
    const base = test && (test.featuredUntil || 0) > Date.now() ? test.featuredUntil : Date.now();
    const featuredUntil = base + FEATURE_DAYS * 86400000;
    await db.tests.updateOne({ id: pending.itemId }, { $set: { featuredUntil } });
    refreshTestList().catch(() => {});
    return { featured: { testId: pending.itemId, featuredUntil } };
  }
  if (pending.kind === "ad") {
    const advertiser = await db.users.findOne({ email: buyerEmail });
    const ad = {
      id: "ad_" + Date.now(), advertiserEmail: buyerEmail, advertiserName: sellerDisplayName(advertiser),
      headline: pending.adDraft.headline, body: pending.adDraft.body, placement: pending.adDraft.placement,
      days: Number(pending.adDraft.days), cost: pending.amount,
      startTs: Date.now(), endTs: Date.now() + Number(pending.adDraft.days) * 86400000,
    };
    await db.ads.insertOne(ad);
    result = { ad };
    if (pending.freeAdUsed) {
      await db.users.updateOne({ email: buyerEmail, freeAdCredits: { $gt: 0 } }, { $inc: { freeAdCredits: -1 } });
    }
    // Advertiser refer & earn: the referrer gets one free ad the first time
    // the advertiser they referred pays for an ad.
    if (pending.amount > 0 && advertiser.referredBy && !advertiser.referralBonusGranted) {
      const referrer = await db.users.findOne({ email: advertiser.referredBy });
      await db.users.updateOne({ id: advertiser.id }, { $set: { referralBonusGranted: true } });
      if (referrer?.role === "advertiser") {
        await db.users.updateOne({ email: referrer.email }, {
          $inc: { freeAdCredits: 1 },
          $push: { adReferralHistory: { ts: Date.now(), name: sellerDisplayName(advertiser), adHeadline: ad.headline } },
        });
        sendPlainEmail(referrer.email, "You've earned a free ad on TestMandi",
          `<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1B2A4A"><h2 style="margin:0 0 12px">Your next ad is free!</h2><p style="font-size:14px;line-height:1.6;color:#3B4C72">${String(sellerDisplayName(advertiser)).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}, who joined with your referral code, just posted their first ad. You've earned one free ad of up to ${FREE_AD_DAYS} days on any placement.</p><p style="font-size:14px;line-height:1.6;color:#3B4C72">Open Ads Studio, create an ad and tick <b>Use my free ad</b> at the last step.</p><p style="text-align:center;margin:24px 0"><a href="${PUBLIC_APP_URL}" style="background:#1B2A4A;color:#FBF7EE;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:600">Create my free ad</a></p></div>`
        ).catch(() => {});
      }
    }
  } else if (pending.kind === "pass") {
    // All-access pass: extend from the buyer's current expiry if they already
    // have one for this seller (so repeat purchases stack rather than reset),
    // otherwise start fresh from now.
    const pass = await db.allAccessPasses.findOne({ id: pending.itemId });
    const existingGrant = await db.allAccessGrants.findOne({ buyerEmail, sellerEmail: pass.sellerEmail });
    const base = existingGrant && existingGrant.expiresAt > Date.now() ? existingGrant.expiresAt : Date.now();
    const expiresAt = base + pass.durationDays * 86400000;
    if (existingGrant) {
      await db.allAccessGrants.updateOne({ id: existingGrant.id }, { $set: { expiresAt } });
    } else {
      await db.allAccessGrants.insertOne({ id: "grant_" + Date.now(), buyerEmail, sellerEmail: pass.sellerEmail, expiresAt, purchasedAt: Date.now() });
    }
    result = { grant: { sellerEmail: pass.sellerEmail, expiresAt } };
  } else {
    const priorTestPurchases = await db.purchases.countDocuments({ buyerEmail });
    const priorBundlePurchases = await db.bundlePurchases.countDocuments({ buyerEmail });
    const priorResourcePurchases = await db.resourcePurchases.countDocuments({ buyerEmail, price: { $gt: 0 } });
    // Free resource downloads don't count as a "first purchase" for referral bonuses.
    const isFirstPurchase = priorTestPurchases === 0 && priorBundlePurchases === 0 && priorResourcePurchases === 0 && pending.amount > 0;

    if (pending.kind === "resource") {
      const resource = await db.resources.findOne({ id: pending.itemId });
      const purchase = {
        id: "rp_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex"), resourceId: pending.itemId, sellerEmail: resource?.sellerEmail || null, buyerEmail,
        price: pending.amount, paymentId: paymentId || null, ts: Date.now(),
      };
      await db.resourcePurchases.insertOne(purchase);
      result = { purchase };
    } else if (pending.kind === "bundle") {
      const purchase = {
        id: "bp_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex"), bundleId: pending.itemId, buyerEmail,
        price: pending.amount, paymentId: paymentId || null, ts: Date.now(),
      };
      await db.bundlePurchases.insertOne(purchase);
      result = { purchase };
    } else {
      const purchase = {
        id: "p_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex"), testId: pending.itemId, buyerEmail,
        price: pending.amount, paymentId: paymentId || null, ts: Date.now(),
      };
      await db.purchases.insertOne(purchase);
      result = { purchase };
    }

    if (pending.couponId) {
      await db.coupons.updateOne({ id: pending.couponId }, { $inc: { usedCount: 1 } });
    }

    const buyer = await db.users.findOne({ email: buyerEmail });
    if (pending.rewardId) {
      const updatedRewards = (buyer.referralRewards || []).map((r) => (r.id === pending.rewardId ? { ...r, used: true } : r));
      await db.users.updateOne({ id: buyer.id }, { $set: { referralRewards: updatedRewards } });
    }
    if (isFirstPurchase && buyer.referredBy && !buyer.referralBonusGranted) {
      await db.users.updateOne({ id: buyer.id }, { $set: { referralBonusGranted: true } });
      const referrer = await db.users.findOne({ email: buyer.referredBy });
      if (referrer?.role === "seller") {
        // Seller referral program: the referring seller earns a flat ₹200
        // cash bonus (not a discount) once their referred buyer's first
        // purchase completes — credited straight to their payout balance.
        await db.users.updateOne(
          { email: buyer.referredBy },
          {
            $inc: { sellerReferralBonusTotal: 200 },
            $push: { sellerReferralHistory: { id: "srb_" + Date.now(), ts: Date.now(), amount: 200, type: "buyer_purchase", fromName: buyer.name } },
          }
        );
      } else if (referrer) {
        // Existing buyer-to-buyer program: 50%-off reward on the referrer's
        // own next purchase.
        await db.users.updateOne(
          { email: buyer.referredBy },
          { $push: { referralRewards: { id: "rw_" + Date.now(), ts: Date.now(), used: false, fromBuyerName: buyer.name } } }
        );
      }
    }
  }
  return result;
}

app.post("/api/checkout/verify", auth, async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: "Missing payment verification fields." });
  }

  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest("hex");
  if (expected !== razorpay_signature) {
    return res.status(400).json({ error: "Payment signature verification failed — this payment was not recorded." });
  }

  const pending = await db.pendingOrders.findOne({ orderId: razorpay_order_id, buyerEmail: req.user.email });
  if (!pending) return res.status(404).json({ error: "No matching pending order found for this account." });
  await db.pendingOrders.deleteOne({ orderId: razorpay_order_id });

  const result = await completeCheckout(pending, req.user.email, razorpay_payment_id);
  res.json({ success: true, ...result });
});

app.get("/api/purchases/mine", auth, requireRole("buyer"), async (req, res) => {
  const mine = await db.purchases.find({ buyerEmail: req.user.email }).toArray();
  res.json({ purchases: mine });
});

app.get("/api/bundle-purchases/mine", auth, requireRole("buyer"), async (req, res) => {
  const mine = await db.bundlePurchases.find({ buyerEmail: req.user.email }).toArray();
  res.json({ bundlePurchases: mine });
});

/* ------------------------------------------------------------------ */
/* Attempts                                                             */
/* ------------------------------------------------------------------ */
app.post("/api/attempts", auth, requireRole("buyer"), async (req, res) => {
  const { testId, answers, timeTakenSeconds, scheduledTestId } = req.body || {};
  const test = await db.tests.findOne({ id: testId });
  if (!test) return res.status(404).json({ error: "Test not found." });
  if (!(await hasTestAccess(db, req.user.email, test))) return res.status(403).json({ error: "You can only attempt tests you've purchased." });

  // Score and the topic breakdown are computed here, from the test's real
  // answer key, rather than trusting whatever score/total/topicMap the
  // client sent — a buyer's browser is not a trusted source for the number
  // their percentile, leaderboard rank, and score report get built from.
  // `answers` is still client-supplied (it's just which option they picked
  // per question), but every question gets checked against the real
  // `correct` index here before anything is stored.
  const safeAnswers = {};
  let score = 0;
  const topicMap = {};
  test.questions.forEach((qu, i) => {
    const picked = answers?.[i];
    if (picked !== undefined && picked !== null) safeAnswers[i] = picked;
    const topic = qu.topic || "General";
    topicMap[topic] = topicMap[topic] || { correct: 0, total: 0 };
    topicMap[topic].total += 1;
    if (picked === qu.correct) { score += 1; topicMap[topic].correct += 1; }
  });
  const total = test.questions.length;
  const safeTimeTakenSeconds = Math.max(1, Math.min(Number(timeTakenSeconds) || 1, test.duration * 60 + 300));

  // If this attempt claims to be part of a live/scheduled session, verify that
  // session actually exists, is for this same test, and is (or very recently
  // was) within its join window — never trust the client's word alone for
  // something a leaderboard will be ranked on.
  let verifiedScheduledTestId = null;
  if (scheduledTestId) {
    const scheduled = await db.scheduledTests.findOne({ id: scheduledTestId });
    const now = Date.now();
    const joinWindowMs = (scheduled?.joinWindowMinutes || 30) * 60 * 1000;
    const withinJoinWindow = scheduled && now >= scheduled.scheduledStart && now <= scheduled.scheduledStart + joinWindowMs;
    if (scheduled && scheduled.testId === testId && withinJoinWindow) verifiedScheduledTestId = scheduled.id;
  }

  const attempt = {
    id: "a_" + Date.now(), testId, buyerEmail: req.user.email,
    score, total, answers: safeAnswers, topicMap, timeTakenSeconds: safeTimeTakenSeconds, ts: Date.now(), ratingGiven: null,
    scheduledTestId: verifiedScheduledTestId,
  };
  await db.attempts.insertOne(attempt);

  // Percentile among everyone who's ever attempted this specific test —
  // computed fresh each time rather than stored, since it naturally shifts
  // as more people take the test. Scored as "beat or tied X% of attempts",
  // using accuracy (score/total) so it's fair even if total ever changes.
  const allAttempts = await db.attempts.find({ testId }).toArray();
  const myAccuracy = total > 0 ? score / total : 0;
  const beatenCount = allAttempts.filter((a) => (a.total > 0 ? a.score / a.total : 0) < myAccuracy).length;
  const percentile = allAttempts.length > 1 ? Math.round((beatenCount / (allAttempts.length - 1)) * 100) : null;

  res.json({ attempt, percentile });
});

app.get("/api/attempts/mine", auth, requireRole("buyer"), async (req, res) => {
  const mine = await db.attempts.find({ buyerEmail: req.user.email }).toArray();
  res.json({ attempts: mine });
});

app.get("/api/tests/:id/analytics", auth, requireRole("seller"), async (req, res) => {
  const test = await db.tests.findOne({ id: req.params.id, sellerEmail: req.user.email });
  if (!test) return res.status(404).json({ error: "Test not found, or it isn't one of yours." });

  const attempts = await db.attempts.find({ testId: test.id }).toArray();
  const totalAttempts = attempts.length;
  const avgTimeSeconds = totalAttempts > 0
    ? Math.round(attempts.reduce((s, a) => s + (a.timeTakenSeconds || 0), 0) / totalAttempts)
    : 0;

  // Per-question accuracy across every attempt — this is what actually tells
  // a seller which specific questions are confusing or mis-keyed, rather than
  // just an overall pass rate.
  const questions = test.questions.map((q, i) => {
    let correctCount = 0, answeredCount = 0;
    attempts.forEach((a) => {
      if (a.answers && a.answers[i] !== undefined && a.answers[i] !== null) {
        answeredCount++;
        if (a.answers[i] === q.correct) correctCount++;
      }
    });
    return {
      index: i, text: q.text, topic: q.topic || "",
      answeredCount, correctCount,
      accuracy: answeredCount > 0 ? Math.round((correctCount / answeredCount) * 100) : null,
    };
  });

  res.json({ totalAttempts, avgTimeSeconds, questions });
});

/* ------------------------------------------------------------------ */
/* Live / scheduled tests — a seller picks one of their existing tests   */
/* and a start time; buyers who already own that test can join during   */
/* the join window and see a shared leaderboard once it closes.         */
/* ------------------------------------------------------------------ */
app.post("/api/scheduled-tests", auth, requireRole("seller"), async (req, res) => {
  const { testId, scheduledStart, joinWindowMinutes } = req.body || {};
  if (!testId || !scheduledStart) return res.status(400).json({ error: "A test and a start time are required." });
  const test = await db.tests.findOne({ id: testId, sellerEmail: req.user.email });
  if (!test) return res.status(404).json({ error: "Test not found, or it isn't one of yours." });
  const start = Number(scheduledStart);
  if (!Number.isFinite(start) || start <= Date.now()) return res.status(400).json({ error: "Start time must be in the future." });

  const scheduled = {
    id: "sched_" + Date.now(), testId, sellerEmail: req.user.email,
    scheduledStart: start, joinWindowMinutes: Math.max(5, Math.min(180, Number(joinWindowMinutes) || 30)),
    createdAt: Date.now(),
  };
  await db.scheduledTests.insertOne(scheduled);
  res.json({ scheduledTest: scheduled });
});

app.get("/api/scheduled-tests", async (req, res) => {
  // Public list — the marketplace shows upcoming and currently-joinable live
  // sessions to everyone, same as regular tests; ownership is only checked
  // when someone actually tries to join one.
  // Test summaries come from the in-memory list instead of loading every
  // test (with all its questions) from MongoDB on each request.
  try {
    const [all, { byId: testById }] = await Promise.all([
      db.scheduledTests.find({}).toArray(),
      getTestList(),
    ]);
    const enriched = all
      .map((s) => ({ ...s, test: testById[s.testId] }))
      .filter((s) => s.test); // drop any orphaned entry if its test was ever deleted
    res.json({ scheduledTests: enriched });
  } catch (err) {
    console.error("Listing scheduled tests failed:", err.message);
    res.status(500).json({ error: "Couldn't load live tests right now." });
  }
});

app.get("/api/scheduled-tests/mine", auth, requireRole("seller"), async (req, res) => {
  const mine = await db.scheduledTests.find({ sellerEmail: req.user.email }).toArray();
  res.json({ scheduledTests: mine });
});

app.get("/api/scheduled-tests/:id/leaderboard", async (req, res) => {
  const scheduled = await db.scheduledTests.findOne({ id: req.params.id });
  if (!scheduled) return res.status(404).json({ error: "Live test not found." });
  const attempts = await db.attempts.find({ scheduledTestId: scheduled.id }).toArray();
  const users = await db.users.find({ email: { $in: attempts.map((a) => a.buyerEmail) } }).toArray();
  const nameByEmail = Object.fromEntries(users.map((u) => [u.email, u.name]));
  const ranked = attempts
    .map((a) => ({
      buyerName: nameByEmail[a.buyerEmail] || "A candidate",
      score: a.score, total: a.total, timeTakenSeconds: a.timeTakenSeconds || 0,
    }))
    .sort((a, b) => b.score - a.score || a.timeTakenSeconds - b.timeTakenSeconds) // higher score wins; faster time breaks ties
    .map((r, i) => ({ rank: i + 1, ...r }));
  res.json({ scheduledTest: scheduled, leaderboard: ranked });
});

/* ------------------------------------------------------------------ */
/* All-access passes — a seller offers unlimited access to every one of  */
/* their tests for a fixed price and duration, instead of per-test        */
/* purchases. Paid via the same one-time Razorpay flow as everything     */
/* else (see checkout's "pass" kind) — no recurring billing involved,    */
/* so a buyer renews manually rather than being auto-charged.            */
/* ------------------------------------------------------------------ */
app.post("/api/all-access-passes", auth, requireRole("seller"), async (req, res) => {
  const { price, durationDays } = req.body || {};
  const p = Number(price), d = Number(durationDays);
  if (!p || p <= 0) return res.status(400).json({ error: "Enter a valid price." });
  if (!d || d < 1 || d > 365) return res.status(400).json({ error: "Duration must be between 1 and 365 days." });

  // One active offering per seller — creating a new one replaces the old
  // price/duration going forward but never touches grants already issued.
  await db.allAccessPasses.deleteMany({ sellerEmail: req.user.email });
  const pass = { id: "pass_" + Date.now(), sellerEmail: req.user.email, price: p, durationDays: d, createdAt: Date.now() };
  await db.allAccessPasses.insertOne(pass);
  res.json({ pass });
});

app.get("/api/all-access-passes", async (req, res) => {
  const all = await db.allAccessPasses.find({}).toArray();
  const sellers = await db.users.find({ email: { $in: all.map((p) => p.sellerEmail) } }).toArray();
  const sellerByEmail = Object.fromEntries(sellers.map((s) => [s.email, s]));
  const enriched = all.map((p) => ({ ...p, sellerName: sellerByEmail[p.sellerEmail] ? sellerDisplayName(sellerByEmail[p.sellerEmail]) : "A seller" }));
  res.json({ passes: enriched });
});

app.get("/api/all-access-grants/mine", auth, requireRole("buyer"), async (req, res) => {
  const grants = await db.allAccessGrants.find({ buyerEmail: req.user.email, expiresAt: { $gt: Date.now() } }).toArray();
  res.json({ grants });
});

/* ------------------------------------------------------------------ */
/* Wishlist — buyers can save a test for later without buying yet.       */
/* ------------------------------------------------------------------ */
app.post("/api/wishlist/:testId", auth, requireRole("buyer"), async (req, res) => {
  await db.users.updateOne({ email: req.user.email }, { $addToSet: { wishlistTestIds: req.params.testId } });
  res.json({ ok: true });
});

app.delete("/api/wishlist/:testId", auth, requireRole("buyer"), async (req, res) => {
  await db.users.updateOne({ email: req.user.email }, { $pull: { wishlistTestIds: req.params.testId } });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Seller payouts                                                       */
/* ------------------------------------------------------------------ */
app.post("/api/payouts/bank", auth, requireRole("seller"), async (req, res) => {
  const { accName, accountNumber, ifsc, bankName, upiId, upiQrImage } = req.body || {};
  const hasBank = accountNumber?.trim() && ifsc?.trim() && bankName?.trim();
  const hasUpi = upiId?.trim();
  const hasQrImage = upiQrImage?.trim();
  if (!accName?.trim() || (!hasBank && !hasUpi && !hasQrImage)) {
    return res.status(400).json({ error: "Enter your name, plus a UPI ID, a UPI QR code image, or full bank details." });
  }
  // Loose but real validation — VPA-style id like name@bank.
  if (hasUpi && !/^[\w.+-]{2,}@[a-zA-Z]{2,}$/.test(upiId.trim())) {
    return res.status(400).json({ error: "That doesn't look like a valid UPI ID (e.g. yourname@upi)." });
  }
  if (hasQrImage && !/^data:image\/(png|jpe?g|webp);base64,/.test(upiQrImage.trim())) {
    return res.status(400).json({ error: "QR code must be a PNG, JPG, or WEBP image." });
  }
  // A rough cap so nobody accidentally stores a multi-megabyte image — a
  // scannable QR code is only ever a few tens of KB.
  if (hasQrImage && upiQrImage.length > 1_500_000) {
    return res.status(400).json({ error: "That image is too large — please use a smaller QR code image (under ~1MB)." });
  }

  const bankDetails = {
    accName: accName.trim(),
    ...(hasBank ? {
      // Full number is kept so admin can actually complete a manual bank
      // transfer — it's only ever shown to admins, never to other sellers or
      // buyers, and the frontend still masks it everywhere except the
      // admin's pending-payouts view.
      accountNumber: accountNumber.replace(/\s+/g, ""),
      last4: accountNumber.slice(-4), ifsc: ifsc.trim().toUpperCase(), bankName: bankName.trim(),
    } : {}),
    ...(hasUpi ? { upiId: upiId.trim().toLowerCase() } : {}),
    ...(hasQrImage ? { upiQrImage: upiQrImage.trim() } : {}),
  };
  const update = { bankDetails };

  if (RAZORPAYX_ENABLED && hasBank) {
    try {
      // Reuse an existing Contact for this seller if we've already made one,
      // rather than creating a new one every time they update their bank details.
      const existing = await db.users.findOne({ email: req.user.email });
      let contactId = existing?.razorpayContactId;
      if (!contactId) {
        const contact = await razorpayXRequest("/contacts", {
          name: accName.trim(), email: req.user.email, type: "vendor", reference_id: req.user.sub,
        });
        contactId = contact.id;
      }
      const fundAccount = await razorpayXRequest("/fund_accounts", {
        contact_id: contactId, account_type: "bank_account",
        bank_account: { name: accName.trim(), ifsc: ifsc.trim().toUpperCase(), account_number: accountNumber.replace(/\s+/g, "") },
      });
      update.razorpayContactId = contactId;
      update.razorpayFundAccountId = fundAccount.id;
      update.payoutsReady = true;
    } catch (err) {
      console.error("RazorpayX contact/fund-account creation failed:", err.message);
      // Still save the display bank details below — better than losing the
      // seller's input — but flag that real payouts aren't wired up for them yet.
      update.payoutsReady = false;
    }
  } else {
    // UPI-only sellers (or RazorpayX not configured) always go through manual
    // admin review — there's no automated UPI payout path here.
    update.payoutsReady = false;
  }

  await db.users.updateOne({ email: req.user.email }, { $set: update });
  res.json({ bankDetails, payoutsReady: update.payoutsReady ?? false });
});

async function sellerGrossEarnings(sellerEmail) {
  const myTests = await db.tests.find({ sellerEmail }).toArray();
  const myBundles = await db.bundles.find({ sellerEmail }).toArray();
  const myTestIds = myTests.map((t) => t.id);
  const myBundleIds = myBundles.map((b) => b.id);
  const testSales = await db.purchases.find({ testId: { $in: myTestIds } }).toArray();
  const bundleSales = await db.bundlePurchases.find({ bundleId: { $in: myBundleIds } }).toArray();
  const resourceSales = await db.resourcePurchases.find({ sellerEmail }).toArray();
  return testSales.reduce((s, p) => s + p.price, 0) + bundleSales.reduce((s, p) => s + p.price, 0)
    + resourceSales.reduce((s, p) => s + p.price, 0);
}

app.get("/api/payouts/mine", auth, requireRole("seller"), async (req, res) => {
  const user = await db.users.findOne({ email: req.user.email });
  const gross = await sellerGrossEarnings(req.user.email);
  const history = await db.payouts.find({ sellerEmail: req.user.email }).toArray();
  // A failed transfer never actually left the business account, so it must
  // not count against how much the seller has "used up" of their earnings —
  // otherwise a failed payout would permanently strand that money.
  const withdrawn = history.filter((p) => !["Failed", "Rejected"].includes(p.status)).reduce((s, p) => s + p.amount, 0);
  res.json({
    bankDetails: user.bankDetails, history, grossEarnings: gross, withdrawn,
    referralBonusTotal: user.sellerReferralBonusTotal || 0,
    payoutsReady: !!user.payoutsReady, // true = withdrawals are real bank transfers; false = simulated
  });
});

app.post("/api/payouts/withdraw", auth, requireRole("seller"), async (req, res) => {
  const user = await db.users.findOne({ email: req.user.email });
  if (!user.bankDetails) return res.status(400).json({ error: "Add your bank details first." });

  const sellerShare = await getSellerSharePercent();
  const gross = await sellerGrossEarnings(req.user.email);
  // Referral bonuses are a flat cash incentive funded entirely by the
  // platform, on top of (not reduced by) the normal seller/platform revenue
  // split on actual sales.
  const earn = Math.round(gross * (sellerShare / 100)) + (user.sellerReferralBonusTotal || 0);
  const history = await db.payouts.find({ sellerEmail: req.user.email }).toArray();
  const alreadyWithdrawn = history.filter((p) => !["Failed", "Rejected"].includes(p.status)).reduce((s, p) => s + p.amount, 0);
  const available = Math.max(0, earn - alreadyWithdrawn);
  if (available <= 0) return res.status(400).json({ error: "Nothing available to withdraw." });

  const record = { id: "w_" + Date.now(), sellerEmail: req.user.email, amount: available, status: "Processing", ts: Date.now() };

  if (RAZORPAYX_ENABLED && user.razorpayFundAccountId) {
    try {
      const payout = await razorpayXRequest("/payouts", {
        account_number: process.env.RAZORPAYX_ACCOUNT_NUMBER,
        fund_account_id: user.razorpayFundAccountId,
        amount: Math.round(available * 100), // paise
        currency: "INR",
        mode: "IMPS",
        purpose: "payout",
        queue_if_low_balance: true,
        reference_id: record.id,
        narration: "TestMandi seller earnings",
      }, { "X-Payout-Idempotency": crypto.randomUUID() });

      record.razorpayPayoutId = payout.id;
      record.status = mapPayoutStatus(payout.status);
      await db.payouts.insertOne(record);
      return res.json({ payout: record });
    } catch (err) {
      console.error("RazorpayX payout failed:", err.message);
      return res.status(502).json({ error: "The bank transfer couldn't be started — please try again shortly, or contact support if it keeps failing.", detail: err.message });
    }
  }

  // Fallback: no RazorpayX fund account on file for this seller (either
  // RazorpayX isn't configured on this deployment yet, or their bank-details
  // save didn't complete a fund account setup). Rather than pretending money
  // moved, this queues the request for an admin to pay manually (bank
  // transfer/UPI) and mark as paid — see /api/admin/payouts.
  record.status = "Pending admin review";
  await db.payouts.insertOne(record);
  res.json({ payout: record, manualReview: true });
});

// RazorpayX calls this when a payout's status changes asynchronously (e.g. a
// queued payout finally clears, or an IMPS transfer that started "processing"
// later completes or fails). Configure this URL as a webhook in your Razorpay
// dashboard (Account & Settings -> Webhooks) with the "payout" events enabled,
// using the same secret as RAZORPAYX_WEBHOOK_SECRET below.
app.post("/api/webhooks/razorpayx-payout", async (req, res) => {
  const secret = process.env.RAZORPAYX_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: "Webhook secret not configured." });

  const signature = req.headers["x-razorpay-signature"];
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  if (signature !== expected) return res.status(400).json({ error: "Invalid webhook signature." });

  const event = req.body;
  const payoutEntity = event?.payload?.payout?.entity;
  if (payoutEntity?.id) {
    await db.payouts.updateOne(
      { razorpayPayoutId: payoutEntity.id },
      { $set: { status: mapPayoutStatus(payoutEntity.status) } }
    );
  }
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Notifications                                                        */
/* ------------------------------------------------------------------ */
app.get("/api/notifications", auth, async (req, res) => {
  const relevant = await db.notifications.find({ $or: [{ audience: "both" }, { audience: req.user.role }] }).sort({ ts: -1 }).toArray();
  res.json({ notifications: relevant });
});

app.post("/api/notifications", auth, requireRole("admin"), async (req, res) => {
  const { title, message, audience, offerCode } = req.body || {};
  if (!title?.trim() || !message?.trim()) return res.status(400).json({ error: "Title and message are required." });
  const n = { id: "n_" + Date.now(), title: title.trim(), message: message.trim(), audience: audience || "both", offerCode: offerCode || null, ts: Date.now() };
  await db.notifications.insertOne(n);
  res.json({ notification: n });
});

/* ------------------------------------------------------------------ */
/* Admin                                                                */
/* ------------------------------------------------------------------ */
app.get("/api/admin/accounts", auth, requireRole("admin"), async (req, res) => {
  const all = await db.users.find({}).toArray();
  res.json({ users: all.map(publicUser) });
});

app.delete("/api/admin/accounts/:email", auth, requireRole("admin"), async (req, res) => {
  await db.users.deleteOne({ email: req.params.email });
  res.json({ ok: true });
});

app.get("/api/admin/overview", auth, requireRole("admin"), async (req, res) => {
  const purchases = await db.purchases.find({}).toArray();
  const gmv = purchases.reduce((s, p) => s + p.price, 0);
  res.json({
    gmv,
    testsLive: await db.tests.countDocuments(),
    sellers: await db.users.countDocuments({ role: "seller" }),
    buyers: await db.users.countDocuments({ role: "buyer" }),
  });
});

// Full data dump for the admin dashboard's revenue-by-seller and catalogue
// tables — small enough at this scale to just ship everything at once
// rather than build a dozen narrow aggregation endpoints.
app.get("/api/admin/all-data", auth, requireRole("admin"), async (req, res) => {
  const [tests, bundles, purchases, bundlePurchases, ads, resources, resourcePurchases] = await Promise.all([
    // The admin screens only list tests, so leave the (huge) question arrays out.
    db.tests.aggregate([
      { $addFields: { questionCount: { $size: { $ifNull: ["$questions", []] } } } },
      { $project: { questions: 0 } },
    ], { allowDiskUse: true }).toArray(),
    db.bundles.find({}).toArray(),
    db.purchases.find({}).toArray(),
    db.bundlePurchases.find({}).toArray(),
    db.ads.find({}).toArray(),
    db.resources.find({}, { projection: { fileKey: 0, coverKey: 0, previewKeys: 0 } }).toArray(),
    db.resourcePurchases.find({}).toArray(),
  ]);
  res.json({ tests, bundles, purchases, bundlePurchases, ads, resources, resourcePurchases });
});

// Sellers without a RazorpayX fund account get queued here instead of an
// automatic transfer — an admin pays them manually (bank transfer/UPI
// outside this system) and confirms it below.
app.get("/api/admin/payouts", auth, requireRole("admin"), async (req, res) => {
  const payouts = await db.payouts.find({ status: "Pending admin review" }).sort({ ts: 1 }).toArray();
  const emails = [...new Set(payouts.map((p) => p.sellerEmail))];
  const sellers = await db.users.find({ email: { $in: emails } }).toArray();
  const bankBySeller = Object.fromEntries(sellers.map((u) => [u.email, { name: u.businessName || u.name, bankDetails: u.bankDetails }]));
  res.json({ payouts: payouts.map((p) => ({ ...p, seller: bankBySeller[p.sellerEmail] })) });
});

app.post("/api/admin/payouts/:id/resolve", auth, requireRole("admin"), async (req, res) => {
  const { outcome, reference } = req.body || {}; // outcome: 'paid' | 'rejected'
  if (!["paid", "rejected"].includes(outcome)) return res.status(400).json({ error: "outcome must be 'paid' or 'rejected'." });
  const payout = await db.payouts.findOne({ id: req.params.id });
  if (!payout) return res.status(404).json({ error: "Payout not found." });
  if (payout.status !== "Pending admin review") return res.status(400).json({ error: "This payout has already been resolved." });

  await db.payouts.updateOne({ id: req.params.id }, { $set: {
    status: outcome === "paid" ? "Completed" : "Rejected",
    manualReference: reference || null,
    resolvedAt: Date.now(),
  } });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Support chatbot proxy (keeps the Anthropic API key server-side)      */
/* ------------------------------------------------------------------ */
const chatLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many chat messages — please slow down a little." },
});

app.post("/api/chat", chatLimiter, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY.includes("your-key-here")) {
    return res.status(503).json({ error: "Chatbot isn't configured yet — add ANTHROPIC_API_KEY to .env." });
  }
  const { messages, roleHint, name } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) return res.status(400).json({ error: "No messages supplied." });

  const catDoc = await db.meta.findOne({ _id: "categories" });
  const categories = (catDoc?.list || []).join(", ");
  const who = roleHint ? `They are logged in as a ${roleHint} named ${name || "a user"}.` : "They are not logged in yet.";
  const system = `You are the support assistant embedded in TestMandi, a B2B MCQ test marketplace for Indian competitive exams.
Sellers (teachers, institutes, schools, exam bodies) configure and publish MCQ tests via Seller Studio. Buyers (candidates)
browse the Marketplace by category (${categories}), buy a test through Razorpay checkout, attempt it under My Learning, and
get an instant score report with topic-wise analysis, accuracy, and time taken. Sellers withdraw earnings to their bank
account from a Bank & payouts panel. Buyers can rate a test 1-5 stars; a test with more than 10 ratings averaging below 3
stars is automatically hidden from the marketplace. Admins manage the profit split, exam categories, and accounts.
${who}
Answer briefly (2-5 sentences, plain language, no markdown headers). Don't invent policies you weren't told about here.`;

  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 400,
        system,
        messages: messages.map((m) => ({ role: m.role, content: m.text })),
      }),
    });
    const data = await response.json();
    const reply = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
    res.json({ reply: reply || "Sorry, I couldn't find an answer to that — try rephrasing?" });
  } catch (err) {
    res.status(502).json({ error: "Couldn't reach the chatbot right now.", detail: err.message });
  }
});

/* ------------------------------------------------------------------ */
/* Seller AI tools — generate questions from a topic, or extract them   */
/* from a scanned/photographed question paper image                    */
/* ------------------------------------------------------------------ */
const QUESTION_JSON_INSTRUCTIONS = `Return ONLY a JSON array, nothing else — no markdown fences, no preamble, no
explanation text before or after. Each element must have exactly this shape:
{"text": "question text", "options": ["opt A", "opt B", "opt C", "opt D"], "correct": 0, "topic": "short topic tag", "explanation": "why this answer is correct"}
"correct" is the 0-based index into "options" of the right answer. Always produce exactly 4 options per question.
If you cannot confidently produce any valid questions, return an empty array: []`;

function parseQuestionsJSON(text) {
  // Models occasionally wrap JSON in markdown fences despite instructions —
  // strip those defensively before parsing.
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const parsed = JSON.parse(cleaned);
  if (!Array.isArray(parsed)) throw new Error("Model did not return an array.");
  return parsed
    .filter((q) => q && typeof q.text === "string" && Array.isArray(q.options) && q.options.length === 4 && typeof q.correct === "number")
    .map((q) => ({
      text: q.text.trim(),
      options: q.options.map((o) => String(o).trim()),
      correct: Math.max(0, Math.min(3, Math.round(q.correct))),
      topic: (q.topic || "").trim() || "General",
      explanation: (q.explanation || "").trim(),
    }));
}

app.post("/api/seller/generate-questions", auth, requireRole("seller"), chatLimiter, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY.includes("your-key-here")) {
    return res.status(503).json({ error: "AI question generation isn't configured yet — add ANTHROPIC_API_KEY to .env." });
  }
  const { topic, count, category, difficulty } = req.body || {};
  if (!topic?.trim()) return res.status(400).json({ error: "Enter a topic to generate questions about." });
  const n = Math.max(1, Math.min(30, Number(count) || 10)); // capped per request to keep responses fast and reliable

  const system = `You are helping a teacher write multiple-choice questions for an exam-prep test on the platform
TestMandi. Generate exactly ${n} original, factually accurate MCQ questions on the topic: "${topic.trim()}"
${category ? `(for the exam category: ${category})` : ""}${difficulty ? ` at ${difficulty} difficulty` : ""}.
Vary the questions across sub-topics within the subject rather than repeating the same idea. ${QUESTION_JSON_INSTRUCTIONS}`;

  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 4000,
        system,
        messages: [{ role: "user", content: `Generate the ${n} questions now, as the JSON array only.` }],
      }),
    });
    const data = await response.json();
    const text = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
    const questions = parseQuestionsJSON(text);
    if (questions.length === 0) return res.status(502).json({ error: "The AI didn't return any usable questions — try a more specific topic." });
    res.json({ questions });
  } catch (err) {
    console.error("AI question generation failed:", err.message);
    res.status(502).json({ error: "Couldn't generate questions right now — please try again.", detail: err.message });
  }
});

app.post("/api/seller/scan-questions", auth, requireRole("seller"), chatLimiter, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY.includes("your-key-here")) {
    return res.status(503).json({ error: "Question scanning isn't configured yet — add ANTHROPIC_API_KEY to .env." });
  }
  const { imageBase64 } = req.body || {};
  if (!imageBase64?.trim()) return res.status(400).json({ error: "No image provided." });

  const match = imageBase64.match(/^data:image\/(png|jpe?g|webp);base64,(.+)$/);
  if (!match) return res.status(400).json({ error: "Image must be a PNG, JPG, or WEBP file." });
  const [, ext, base64Data] = match;
  const mediaType = `image/${ext === "jpg" ? "jpeg" : ext}`;
  if (base64Data.length > 7_000_000) return res.status(400).json({ error: "That image is too large — please use a smaller photo (under ~5MB)." });

  const system = `You are extracting multiple-choice questions from a photo or scan of a printed/handwritten question
paper for the exam-prep platform TestMandi. Read every MCQ question visible in the image, along with its answer options.
If the correct answer is marked/circled/underlined in the image, use that; otherwise make your best expert judgment of the
correct answer based on the subject matter, and lower your confidence is fine — just pick the most likely correct option.
Skip anything that isn't a clear 4-option multiple-choice question (e.g. skip essay questions, fill-in-the-blank, headers,
instructions). ${QUESTION_JSON_INSTRUCTIONS}`;

  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 4000,
        system,
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: mediaType, data: base64Data } },
            { type: "text", text: "Extract all the multiple-choice questions from this image, as the JSON array only." },
          ],
        }],
      }),
    });
    const data = await response.json();
    const text = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
    const questions = parseQuestionsJSON(text);
    if (questions.length === 0) return res.status(502).json({ error: "Couldn't find any clear multiple-choice questions in that image — try a clearer photo." });
    res.json({ questions });
  } catch (err) {
    console.error("Question scanning failed:", err.message);
    res.status(502).json({ error: "Couldn't process that image right now — please try again.", detail: err.message });
  }
});

/* ------------------------------------------------------------------ */
/* ---- Inactivity ("we miss you") reminder emails ----------------------- */
const INACTIVITY_DAYS = Number(process.env.INACTIVITY_DAYS) || 5;
const INACTIVITY_BATCH = 50; // max emails per hourly run

function unsubSig(uid) {
  return crypto.createHmac("sha256", JWT_SECRET).update(`unsub:${uid}`).digest("hex").slice(0, 32);
}

app.get("/api/email/unsubscribe", async (req, res) => {
  const { uid, sig } = req.query;
  const ok = typeof uid === "string" && typeof sig === "string" && sig.length === 32
    && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(unsubSig(uid)));
  if (!ok) return res.status(400).send("Invalid unsubscribe link.");
  await db.users.updateOne({ id: uid }, { $set: { reminderEmailsOptOut: true } });
  res.send("<div style='font-family:Arial;padding:40px;text-align:center'>You've been unsubscribed from TestMandi reminder emails.</div>");
});

function inactivityEmailHtml(user) {
  const first = (user.name || "there").split(" ")[0];
  const isSeller = user.role === "seller";
  const body = isSeller
    ? "Your students and sales dashboard are waiting. Log in to check your tests, earnings and payout balance — and refer another seller or student to earn ₹200 each."
    : user.role === "advertiser"
    ? "Students are on TestMandi every day. Log in to run your next ad — and refer another business to earn a free ad when they post their first one."
    : "Your tests and progress are waiting. Log in to continue practising — and refer a friend to get 50% off your next test when they buy their first.";
  const link = PUBLIC_APP_URL;
  const apiBase = (process.env.PUBLIC_API_URL || "https://testmandiserver-production.up.railway.app").replace(/\/$/, "");
  const unsubHref = `${apiBase}/api/email/unsubscribe?uid=${encodeURIComponent(user.id)}&sig=${unsubSig(user.id)}`;
  return `
    <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1B2A4A;">
      <h2 style="margin: 0 0 16px;">We miss you, ${first}!</h2>
      <p style="font-size: 14px; line-height: 1.6; color: #3B4C72;">It's been a few days since you last visited TestMandi. ${body}</p>
      <p style="text-align:center;margin:24px 0;"><a href="${link}" style="background:#1B2A4A;color:#FBF7EE;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:600;">Reactivate my account</a></p>
      <p style="font-size: 11px; color: #79705C;">Don't want these reminders? <a href="${unsubHref}" style="color:#79705C;">Unsubscribe</a>.</p>
    </div>`;
}

async function runInactivityReminders() {
  if (process.env.INACTIVITY_EMAILS === "off") return;
  try {
    const cutoff = Date.now() - INACTIVITY_DAYS * 24 * 60 * 60 * 1000;
    const due = await db.users.find({
      role: { $in: ["buyer", "seller", "advertiser"] },
      emailVerified: { $ne: false },
      reminderEmailsOptOut: { $ne: true },
      lastActiveAt: { $lt: cutoff },
      $expr: { $lt: [{ $ifNull: ["$inactiveReminderSentAt", 0] }, "$lastActiveAt"] },
    }).limit(INACTIVITY_BATCH).toArray();
    for (const u of due) {
      if (!u.email) continue;
      await sendPlainEmail(u.email, "We miss you at TestMandi — come back and keep going", inactivityEmailHtml(u));
      await db.users.updateOne({ id: u.id }, { $set: { inactiveReminderSentAt: Date.now() } });
    }
    if (due.length) console.log(`Inactivity reminders sent: ${due.length}`);
  } catch (err) {
    console.error("Inactivity reminder run failed:", err.message);
  }
}

async function startInactivityScheduler() {
  try {
    // Existing accounts have no lastActiveAt yet — start their 5-day clock now
    // so nobody gets a surprise blast on first deploy.
    const r = await db.users.updateMany(
      { role: { $in: ["buyer", "seller", "advertiser"] }, lastActiveAt: { $exists: false } },
      { $set: { lastActiveAt: Date.now() } }
    );
    if (r.modifiedCount) console.log(`Backfilled lastActiveAt for ${r.modifiedCount} user(s).`);
  } catch (err) {
    console.error("lastActiveAt backfill failed:", err.message);
  }
  setTimeout(runInactivityReminders, 2 * 60 * 1000);
  setInterval(runInactivityReminders, 60 * 60 * 1000);
}

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`TestMandi API listening on http://localhost:${PORT}`);
  startInactivityScheduler();
  try { startTestMandiCrmSync(db); } catch (e) { console.error("CRM sync start failed:", e.message); }
});
