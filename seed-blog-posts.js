// Seeds two SEO blog posts for testmandi.in/blog. Upserts by slug, so it is
// safe to re-run: an existing post keeps its id, publish date and any edits
// made later in /admin/blog are overwritten only if FORCE_BLOG_SEED=true.
import "dotenv/config";
import crypto from "crypto";
import { MongoClient } from "mongodb";
import { sanitizeHtml } from "./blogHtml.js";

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "test";
const test = (id, title) => `<a href="/tests/${id}/${slugify(title)}">${title.replace(/&/g, "&amp;")}</a>`;

const NEET = {
  slug: "free-neet-mock-test-online",
  title: "Free NEET Mock Test Online: How to Practise and Improve Your Score",
  metaDescription: "Take a free NEET mock test online with instant results, topic-wise analysis and explanations. A step-by-step plan for chapter tests, subject tests and full NEET mocks.",
  bodyHtml: `
<p>The fastest way to improve your NEET score is not reading more. It is <strong>testing yourself in the real exam pattern, finding the topics where you lose marks, and fixing them</strong>. This guide shows how to use mock tests properly, and where to start with a free NEET mock test on TestMandi.</p>

<h2>Start with a free NEET practice test</h2>
<p>Before you buy anything, take a short free test to see where you stand:</p>
<ul>
<li>${test("free_neet_1", "NEET Free Practice — Biology & Physics Basics")} (free, 15 minutes)</li>
</ul>
<p>You get an instant score report with your accuracy, time taken, a topic-wise breakdown and an explanation for every question.</p>

<h2>The 3 types of NEET tests and when to use each</h2>
<table>
<thead><tr><th>Test type</th><th>Size</th><th>Use it when</th></tr></thead>
<tbody>
<tr><td>Chapter test</td><td>20 questions, 20 min</td><td>Right after you finish a chapter, to check you really understood it</td></tr>
<tr><td>Subject test</td><td>45 questions, 45 min</td><td>Every week, to revise one subject across many chapters</td></tr>
<tr><td>Half and full mock</td><td>90 or 180 questions</td><td>Every 1–2 weeks in the final months, to build speed and stamina</td></tr>
</tbody>
</table>
<p>Examples to try:</p>
<ul>
<li>${test("neet_ch_physics_alternating_current_1", "NEET Physics - Alternating Current: Chapter Test 1 (20 Questions)")}</li>
<li>${test("neet_biology_subj_01", "NEET Biology Practice Test 1 (45 Questions)")}</li>
<li>${test("neet_halfmock_01", "NEET Half Mock Test 1 (90 Questions - Physics, Chemistry & Biology)")}</li>
<li>${test("neet_fullmock_01", "NEET Full Mock Test 1 (180 Questions - Physics 45 + Chemistry 45 + Biology 90)")}</li>
</ul>

<h2>A simple weekly mock-test plan</h2>
<ol>
<li><strong>Monday to Friday:</strong> one chapter test a day for the chapter you studied.</li>
<li><strong>Saturday:</strong> one subject test, rotating Physics, Chemistry and Biology.</li>
<li><strong>Sunday:</strong> one half or full mock, in one sitting with a timer, like exam day.</li>
<li><strong>After every test:</strong> spend as long reviewing as you spent writing it.</li>
</ol>

<h2>How to review a mock test (the step most students skip)</h2>
<ul>
<li><strong>Read the explanation for every wrong answer</strong>, and for every guess you got right.</li>
<li><strong>Sort mistakes into three types:</strong> concept not known, silly mistake, or ran out of time. Each needs a different fix.</li>
<li><strong>Use the topic-wise chart:</strong> pick your two weakest topics and do a chapter test on each in the next three days.</li>
<li><strong>Watch your trend, not one score:</strong> your accuracy chart over many tests matters more than any single result.</li>
</ul>

<h2>Common mistakes with mock tests</h2>
<ul>
<li>Taking mocks without a timer, so the score doesn't reflect exam conditions.</li>
<li>Only taking full mocks and never fixing weak chapters in between.</li>
<li>Checking the score and moving on without reading explanations.</li>
<li>Repeating the same test until you remember the answers.</li>
</ul>

<h2>Practise on TestMandi</h2>
<p>TestMandi has hundreds of NEET tests, from ₹29 chapter tests to full 180-question mocks, each with instant results, your percentile rank and explanations. <a href="/">Create a free account</a> and start with the free practice test above.</p>
`,
};

const JEE = {
  slug: "jee-main-practice-test-online",
  title: "JEE Main Practice Test Online: Chapter-wise Tests, Mocks and a Study Plan",
  metaDescription: "Practise for JEE Main online with free and low-cost Physics and Chemistry tests, instant results and explanations. Learn how to use chapter tests and mocks to improve.",
  bodyHtml: `
<p>JEE Main rewards speed and accuracy under time pressure. The best way to build both is <strong>regular timed practice tests followed by careful review</strong>. Here is how to use them, with tests you can start today on TestMandi.</p>

<h2>Start with a free JEE Main practice test</h2>
<ul>
<li>${test("free_jee_1", "JEE Main Free Practice — Coordinate Geometry Basics")} (free, 15 minutes)</li>
</ul>

<h2>Chapter-wise tests for Physics and Chemistry</h2>
<p>Short 20-question chapter tests are ideal right after you finish a chapter. They show quickly whether you can apply what you learned, before small gaps become big ones.</p>
<ul>
<li>${test("jee_ch_physics_alternating_current_1", "JEE Main Physics - Alternating Current: Chapter Test 1 (20 Questions)")}</li>
<li>${test("jee_ch_chemistry_alcohols_phenols_and_ethers_1", "JEE Main Chemistry - Alcohols, Phenols and Ethers: Chapter Test 1 (20 Questions)")}</li>
</ul>

<h2>Subject tests and mixed mocks</h2>
<ul>
<li>${test("jee_physics_subj_01", "JEE Main Physics Practice Test 1 (25 Questions)")}: 45 minutes of mixed Physics.</li>
<li>${test("jee_mixed_01", "JEE Main Mixed Practice Test 1 (50 Questions - Physics & Chemistry)")}: 90 minutes, switching between subjects as in the real exam.</li>
</ul>

<h2>How to use practice tests to raise your JEE Main score</h2>
<ol>
<li><strong>Always use the timer.</strong> Speed is half the exam; untimed practice hides that weakness.</li>
<li><strong>Attempt in rounds.</strong> First answer everything you are sure of, then return to the harder questions. Practise this habit in every mock.</li>
<li><strong>Review every wrong answer and every guess</strong> using the explanation, then redo the question without looking.</li>
<li><strong>Track your weak topics</strong> on the topic-wise chart and take a chapter test on each one within a few days.</li>
<li><strong>Increase test length gradually:</strong> chapter tests while learning, subject tests weekly, mixed mocks as the exam gets closer.</li>
</ol>

<h2>A sample week</h2>
<table>
<thead><tr><th>Day</th><th>Practice</th></tr></thead>
<tbody>
<tr><td>Mon–Fri</td><td>One 20-question chapter test for the chapter you studied</td></tr>
<tr><td>Saturday</td><td>One Physics or Chemistry subject test</td></tr>
<tr><td>Sunday</td><td>One mixed mock, then a full review of every mistake</td></tr>
</tbody>
</table>

<h2>Practise on TestMandi</h2>
<p>TestMandi has nearly 200 JEE Main tests, starting at ₹29, each with instant results, your rank among other students and an explanation for every question. <a href="/">Create a free account</a> and start with the free test above.</p>
`,
};

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const posts = client.db(process.env.MONGODB_DB_NAME || "testmandi").collection("blogPosts");
const force = process.env.FORCE_BLOG_SEED === "true";
let added = 0, updated = 0, kept = 0;
for (const p of [NEET, JEE]) {
  const now = Date.now();
  const fields = { title: p.title, slug: p.slug, metaDescription: p.metaDescription, coverImageUrl: "", bodyHtml: sanitizeHtml(p.bodyHtml) };
  const existing = await posts.findOne({ slug: p.slug });
  if (existing && !force) { kept++; continue; }
  if (existing) { await posts.updateOne({ slug: p.slug }, { $set: { ...fields, updatedAt: now } }); updated++; continue; }
  await posts.insertOne({ id: crypto.randomBytes(8).toString("hex"), ...fields, status: "published", publishedAt: now, createdAt: now, updatedAt: now, authorEmail: "raiseacademy999@gmail.com" });
  added++;
}
console.log(`BLOG SEED: ${added} added, ${updated} updated, ${kept} kept as they were`);
await client.close();
