// Raise network link: lets ClassCoach (classcoach.in) tutors sell their tests on
// TestMandi with one click, without a second sign-up.
//
// Server-to-server only. Every request needs the header X-Network-Key equal to
// NETWORK_API_KEY (24+ characters); without it these routes are switched off.
//   POST /api/partner/seller          find or open the seller account for a verified email
//   POST /api/partner/tests           publish or update a test (keyed by the partner's own test id)
//   POST /api/partner/resources       list or update a printable PDF (paper, bundle) as a teaching resource
//   GET  /api/partner/seller-summary  that seller's partner-published tests and resources with sales
//
// A new seller gets a "set your password" email so they can log in to testmandi.in
// later to see sales and withdraw earnings. Sellers keep the normal seller share.
import crypto from "crypto";
import bcrypt from "bcryptjs";

const clean = (s, max = 200) => String(s ?? "").trim().slice(0, max);
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const SOURCES = new Set(["classcoach", "yneet", "vasulbook"]);
const SET_PASSWORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function registerPartnerRoutes(app, { db, hashToken, sendEmail, publicAppUrl, sellerDisplayName, generateReferralCode, notifyAdminOfRegistration, refreshTestList, onPublished, savePartnerResource }) {
  function networkAuth(req, res, next) {
    const k = process.env.NETWORK_API_KEY || "";
    if (k.length < 24) return res.status(503).json({ error: "Partner link is not set up." });
    const a = crypto.createHash("sha256").update(String(req.get("x-network-key") || "")).digest();
    const b = crypto.createHash("sha256").update(k).digest();
    if (!crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Not allowed." });
    const src = clean(req.get("x-network-source"), 20).toLowerCase();
    req.partner = SOURCES.has(src) ? src : "partner";
    next();
  }
  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    console.error("[partner]", req.path, err.message);
    res.status(500).json({ error: "Something went wrong on TestMandi." });
  });

  async function categories() {
    const doc = await db.meta.findOne({ _id: "categories" });
    return doc?.list || [];
  }

  // ---- seller account ----
  app.post("/api/partner/seller", networkAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const email = clean(b.email).toLowerCase();
    if (!isEmail(email)) return res.status(400).json({ error: "Valid email needed." });
    if (b.emailVerified !== true) return res.status(403).json({ error: "Verify this email on your site first." });
    const existing = await db.users.findOne({ email });
    if (existing) {
      if (existing.role !== "seller") {
        return res.status(409).json({ error: `This email already has a TestMandi ${existing.role} account, so it can't sell. Use a different email for selling, or ask TestMandi support to switch it.` });
      }
      return res.json({ created: false, seller: { email, name: sellerDisplayName(existing) }, categories: await categories() });
    }
    const name = clean(b.name, 100) || email.split("@")[0];
    const user = {
      id: "u_" + Date.now() + crypto.randomBytes(2).toString("hex"),
      role: "seller", name, email, phone: clean(b.phone, 20),
      businessName: clean(b.businessName, 120) || name,
      passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10),
      bankDetails: null, createdAt: Date.now(),
      emailVerified: true, otpHash: null, otpExpiresAt: null, otpAttempts: 0,
      resetTokenHash: null, resetTokenExpiresAt: null, refreshTokens: [],
      referralCode: generateReferralCode(name), referredBy: null, referralBonusGranted: false,
      sellerReferralBonusTotal: 0, sellerReferralHistory: [],
      signupSource: req.partner,
    };
    const resetToken = crypto.randomBytes(24).toString("hex");
    user.resetTokenHash = hashToken(resetToken);
    user.resetTokenExpiresAt = Date.now() + SET_PASSWORD_TTL_MS;
    await db.users.insertOne(user);
    notifyAdminOfRegistration(user);
    sendEmail(
      user.email,
      "Your TestMandi seller account is ready — set your password",
      `${publicAppUrl}/?reset=${resetToken}&uid=${user.id}`,
      "Set my password"
    ).catch(() => {});
    console.log(`[partner] ${req.partner} opened TestMandi seller ${email}`);
    res.json({ created: true, seller: { email, name: sellerDisplayName(user) }, categories: await categories() });
  }));

  // ---- publish / update a test ----
  app.post("/api/partner/tests", networkAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const sellerEmail = clean(b.sellerEmail).toLowerCase();
    const seller = await db.users.findOne({ email: sellerEmail, role: "seller" });
    if (!seller) return res.status(404).json({ error: "Open the seller account first." });
    const ref = clean(b.ref, 80);
    if (!/^[\w:.-]{1,80}$/.test(ref)) return res.status(400).json({ error: "A test reference is needed." });
    const title = clean(b.title, 150);
    const category = clean(b.category, 60);
    const price = Math.round(Number(b.price));
    const duration = Math.round(Number(b.duration));
    if (!title) return res.status(400).json({ error: "Enter a title." });
    if (!(await categories()).includes(category)) return res.status(400).json({ error: "Pick one of TestMandi's exam categories." });
    if (!(price >= 9 && price <= 9999)) return res.status(400).json({ error: "Price must be between ₹9 and ₹9,999." });
    if (!(duration >= 5 && duration <= 360)) return res.status(400).json({ error: "Duration must be 5–360 minutes." });
    const questions = (Array.isArray(b.questions) ? b.questions : []).slice(0, 300).map((q) => ({
      text: clean(q.text, 4000),
      options: (Array.isArray(q.options) ? q.options : []).slice(0, 6).map((o) => clean(o, 1000)),
      correct: Number(q.correct),
      topic: clean(q.topic, 100),
      explanation: clean(q.explanation, 3000),
    })).filter((q) => q.text && q.options.length >= 2 && q.options.every(Boolean) && Number.isInteger(q.correct) && q.correct >= 0 && q.correct < q.options.length);
    if (questions.length < 5) return res.status(400).json({ error: "A test needs at least 5 complete multiple-choice questions." });

    const partnerRef = `${req.partner}:${ref}`;
    const existing = await db.tests.findOne({ sellerEmail, partnerRef });
    const fields = { title, category, price, duration, description: clean(b.description, 2000), questions, updatedAt: Date.now() };
    let test;
    if (existing) {
      await db.tests.updateOne({ id: existing.id }, { $set: fields });
      test = { ...existing, ...fields };
    } else {
      test = {
        id: "t_" + Date.now() + crypto.randomBytes(2).toString("hex"),
        ...fields, sellerEmail, sellerName: sellerDisplayName(seller),
        rating: 0, ratingCount: 0, createdAt: Date.now(), partnerRef,
      };
      await db.tests.insertOne(test);
      onPublished?.(test);
    }
    refreshTestList().catch(() => {});
    res.json({ created: !existing, test: { id: test.id, title: test.title, price: test.price, questionCount: questions.length }, url: `${publicAppUrl}/tests/${test.id}` });
  }));

  // ---- list / update a teaching resource (PDF sent as base64) ----
  app.post("/api/partner/resources", networkAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const sellerEmail = clean(b.sellerEmail).toLowerCase();
    const seller = await db.users.findOne({ email: sellerEmail, role: "seller" });
    if (!seller) return res.status(404).json({ error: "Open the seller account first." });
    const ref = clean(b.ref, 80);
    if (!/^[\w:.-]{1,80}$/.test(ref)) return res.status(400).json({ error: "A resource reference is needed." });
    const buf = (s) => (s ? Buffer.from(String(s), "base64") : null);
    try {
      const out = await savePartnerResource({
        seller,
        partnerRef: `${req.partner}:${ref}`,
        fields: {
          title: clean(b.title, 140), description: clean(b.description, 4000), resourceType: clean(b.resourceType, 40), grade: clean(b.grade, 40),
          subject: clean(b.subject, 60), category: clean(b.category, 60), language: clean(b.language, 20) || "English",
          tags: Array.isArray(b.tags) ? b.tags.map((t) => clean(t, 30)) : [], pages: b.pages, price: b.price, fileName: clean(b.fileName, 120),
        },
        pdf: buf(b.pdfBase64),
        cover: buf(b.coverBase64),
        previews: (Array.isArray(b.previewsBase64) ? b.previewsBase64 : []).slice(0, 4).map(buf),
      });
      const slug = out.resource.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
      res.json({ ...out, url: `${publicAppUrl}/resources/${out.resource.id}/${slug}` });
    } catch (e) {
      if (e.status) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  }));

  // ---- seller summary ----
  app.get("/api/partner/seller-summary", networkAuth, wrap(async (req, res) => {
    const sellerEmail = clean(req.query.email).toLowerCase();
    const seller = await db.users.findOne({ email: sellerEmail, role: "seller" });
    if (!seller) return res.json({ seller: null, tests: [] });
    const tests = await db.tests.find({ sellerEmail, partnerRef: { $regex: `^${req.partner}:` } }, { projection: { questions: 0 } }).toArray();
    const out = await Promise.all(tests.map(async (t) => {
      const sales = await db.purchases.find({ testId: t.id }).toArray();
      return { id: t.id, ref: t.partnerRef.slice(req.partner.length + 1), title: t.title, price: t.price, unitsSold: sales.length, gross: sales.reduce((s, p) => s + (p.price || 0), 0), url: `${publicAppUrl}/tests/${t.id}` };
    }));
    const resources = await db.resources.find({ sellerEmail, partnerRef: { $regex: `^${req.partner}:` }, status: { $ne: "removed" } }).toArray();
    const resOut = await Promise.all(resources.map(async (r) => {
      const sales = await db.resourcePurchases.find({ resourceId: r.id }).toArray();
      return { id: r.id, ref: r.partnerRef.slice(req.partner.length + 1), title: r.title, price: r.price, unitsSold: sales.length, gross: sales.reduce((s, p) => s + (p.price || 0), 0), url: `${publicAppUrl}/resources/${r.id}` };
    }));
    res.json({ seller: { email: sellerEmail, name: sellerDisplayName(seller) }, tests: out, resources: resOut });
  }));
}
