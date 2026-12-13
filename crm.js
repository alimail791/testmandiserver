// TestMandi → Raise CRM: buyers, sellers and advertisers (product "testmandi").
// Read-only. Buyers with any purchase are "paid"; sellers who have listed a test
// are "paid" (active sellers); everyone else is a "lead". See crmSync.js.
import { createCrmSync } from "./crmSync.js";

export function startTestMandiCrmSync(db) {
  async function spentByEmail(coll) {
    const rows = await coll.aggregate([
      { $group: { _id: "$buyerEmail", total: { $sum: { $ifNull: ["$price", 0] } }, n: { $sum: 1 }, last: { $max: "$ts" } } },
    ]).toArray();
    return rows;
  }

  async function collect() {
    const spend = new Map();
    for (const coll of [db.purchases, db.bundlePurchases, db.resourcePurchases]) {
      for (const r of await spentByEmail(coll)) {
        if (!r._id) continue;
        const s = spend.get(r._id) || { total: 0, n: 0, last: 0 };
        s.total += Number(r.total) || 0; s.n += r.n; s.last = Math.max(s.last, r.last || 0);
        spend.set(r._id, s);
      }
    }
    const passHolders = new Set((await db.allAccessGrants.distinct("buyerEmail")).filter(Boolean));
    const sellers = new Set((await db.tests.distinct("sellerEmail")).filter(Boolean));

    const users = await db.users
      .find({}, { projection: { id: 1, role: 1, name: 1, email: 1, phone: 1, businessName: 1, lastActiveAt: 1, createdAt: 1, blocked: 1 } })
      .toArray();

    const out = [];
    for (const u of users) {
      if (u.role === "admin") continue;
      const s = spend.get(u.email);
      let status = "lead";
      if (u.role === "buyer" && (s || passHolders.has(u.email))) status = "paid";
      if (u.role === "seller" && sellers.has(u.email)) status = "paid";
      if (u.blocked) status = "churned";
      out.push({
        phone: u.phone,
        name: u.businessName ? `${u.name} (${u.businessName})` : u.name,
        email: u.email,
        role: u.role || "buyer",
        product: "testmandi",
        status,
        amount_inr: u.role === "buyer" && s ? s.total : null,
        last_active_at: u.lastActiveAt ? new Date(u.lastActiveAt) : s?.last ? new Date(s.last) : null,
        segment: u.role || "buyer",
        external_id: u.id,
      });
    }
    return out;
  }

  const sync = createCrmSync({ name: "testmandi", collect });
  sync.start();
  return sync;
}
