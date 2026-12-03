// Vote - server.js
// ENV on Render: PI_API_KEY, FIREBASE_SERVICE_ACCOUNT (JSON string),
// CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET,
// optional: VOTE_PACK_PRICE (default 0.1), VOTE_PACK_SIZE (default 10), MAX_ADS_PER_DAY (default 5)
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const admin = require("firebase-admin");
const cloudinary = require("cloudinary").v2;
const path = require("path");

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
// Cloudinary is optional (only used by /api/upload-sign)
if (process.env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

const PI = "https://api.minepi.com/v2";
const KEY = process.env.PI_API_KEY;
const PRICE = Number(process.env.VOTE_PACK_PRICE || 0.1);
const PACK = Number(process.env.VOTE_PACK_SIZE || 10);
const MAX_ADS = Number(process.env.MAX_ADS_PER_DAY || 5);

const app = express();
app.set("trust proxy", 1);
app.use(helmet({
  frameguard: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://*.minepi.com", "https://cdnjs.cloudflare.com"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", "https://*.minepi.com", "https://api.cloudinary.com"],
      frameSrc: ["https://*.minepi.com"],
      frameAncestors: ["'self'", "https://*.minepi.com", "https://minepi.com"],
    },
  },
}));
app.use(express.json({ limit: "10kb" }));
app.use("/api", rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false }));

const wrap = (f) => (req, res) =>
  f(req, res).catch((e) => {
    if (!e.status) console.error(e);
    res.status(e.status || 500).json({ error: e.msg || "server" });
  });
const bad = (status, msg) => Object.assign(new Error(msg), { status, msg });
const today = () => new Date().toISOString().slice(0, 10);
const yest = () => new Date(Date.now() - 864e5).toISOString().slice(0, 10);

// ---- Pi access-token verification (server side, never trust the client) ----
const cache = new Map();
async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || "").replace("Bearer ", "");
    if (!t || t.length > 2000) return res.sendStatus(401);
    let u = cache.get(t);
    if (!u || u.exp < Date.now()) {
      const r = await fetch(PI + "/me", { headers: { Authorization: "Bearer " + t } });
      if (!r.ok) return res.sendStatus(401);
      const j = await r.json();
      u = { uid: j.uid, username: j.username, exp: Date.now() + 5 * 60_000 };
      cache.set(t, u);
      if (cache.size > 5000) cache.clear();
    }
    req.user = u;
    next();
  } catch (e) { res.sendStatus(401); }
}

const view = (u, day) => {
  const same = u && u.day === day;
  const alive = u && (u.last === day || u.last === yest());
  return { freeLeft: !(same && u.free >= 1), credits: (u && u.credits) || 0, adsLeft: MAX_ADS - (same ? u.ads || 0 : 0), votes: (u && u.votes) || 0, streak: alive ? u.streak || 0 : 0, best: (u && u.best) || 0 };
};
const idxData = (s) => (s.exists ? s.data() : { score: 100, up: 0, down: 0 });

// ---- Routes ----
app.get("/api/index", wrap(async (req, res) => {
  const s = await db.doc("meta/index").get();
  res.json(idxData(s));
}));

app.get("/api/state", auth, wrap(async (req, res) => {
  const uref = db.doc("users/" + req.user.uid);
  const [i, u] = await Promise.all([db.doc("meta/index").get(), uref.get()]);
  // register the user in Firestore at first login, update name/lastLogin afterwards
  const now = admin.firestore.FieldValue.serverTimestamp();
  if (!u.exists) await uref.set({ name: req.user.username, credits: 0, votes: 0, createdAt: now, lastLogin: now });
  else await uref.set({ name: req.user.username, lastLogin: now }, { merge: true });
  res.json({ ...idxData(i), me: view(u.exists ? u.data() : null, today()), user: req.user.username, packPrice: PRICE, packSize: PACK });
}));

app.post("/api/vote", auth, wrap(async (req, res) => {
  const dir = req.body.dir;
  if (dir !== "up" && dir !== "down") throw bad(400, "dir");
  const day = today(), uref = db.doc("users/" + req.user.uid), iref = db.doc("meta/index");
  const out = await db.runTransaction(async (t) => {
    const [us, is] = await Promise.all([t.get(uref), t.get(iref)]);
    const u = us.exists ? us.data() : { credits: 0, votes: 0 };
    if (u.day !== day) { u.day = day; u.free = 0; u.ads = 0; }
    if (u.free < 1) u.free = 1;
    else if (u.credits > 0) u.credits -= 1;
    else return null;
    // daily streak: +1 bonus vote every 7th consecutive day
    let bonus = false;
    if (u.last !== day) {
      u.streak = u.last === yest() ? (u.streak || 0) + 1 : 1;
      u.best = Math.max(u.best || 0, u.streak);
      if (u.streak % 7 === 0) { u.credits += 1; bonus = true; }
      u.last = day;
    }
    u.votes = (u.votes || 0) + 1;
    u.name = req.user.username;
    const i = idxData(is);
    i.score += dir === "up" ? 1 : -1;
    i[dir] += 1;
    t.set(uref, u);
    t.set(iref, i);
    return { i, u, bonus };
  });
  if (!out) throw bad(409, "no_votes");
  lb.t = 0;
  res.json({ ...out.i, bonus: out.bonus, me: view(out.u, day) });
}));

// Leaderboard (top voters, cached 30s)
const lb = { t: 0, d: [] };
app.get("/api/leaderboard", wrap(async (req, res) => {
  if (Date.now() - lb.t > 30_000) {
    const q = await db.collection("users").where("votes", ">", 0).orderBy("votes", "desc").limit(10).get();
    lb.d = q.docs.map((d) => ({ name: String(d.data().name || "Pioneer").slice(0, 30), votes: d.data().votes || 0, streak: d.data().best || 0 }));
    lb.t = Date.now();
  }
  res.json(lb.d);
}));

// Rewarded Pi Ad -> +1 vote credit (verified with Pi servers, one-time adId)
app.post("/api/ad", auth, wrap(async (req, res) => {
  const adId = String(req.body.adId || "");
  if (!/^[\w-]{6,100}$/.test(adId)) throw bad(400, "adId");
  const r = await fetch(PI + "/ads_network/status/" + adId, { headers: { Authorization: "Key " + KEY } });
  if (!r.ok) throw bad(400, "ad");
  const j = await r.json();
  if (j.mediator_ack_status !== "granted") throw bad(400, "ad_not_granted");
  const day = today(), uref = db.doc("users/" + req.user.uid), aref = db.doc("ads/" + adId);
  const u = await db.runTransaction(async (t) => {
    const [us, as] = await Promise.all([t.get(uref), t.get(aref)]);
    if (as.exists) throw bad(409, "ad_used");
    const x = us.exists ? us.data() : { credits: 0, votes: 0 };
    if (x.day !== day) { x.day = day; x.free = 0; x.ads = 0; }
    if (x.ads >= MAX_ADS) throw bad(429, "ad_limit");
    x.ads += 1; x.credits += 1;
    t.set(aref, { uid: req.user.uid, at: admin.firestore.FieldValue.serverTimestamp() });
    t.set(uref, x);
    return x;
  });
  res.json({ me: view(u, day) });
}));

// ---- Pi payments (buy vote packs) ----
async function getPay(id, uid) {
  const r = await fetch(PI + "/payments/" + encodeURIComponent(id), { headers: { Authorization: "Key " + KEY } });
  if (!r.ok) throw bad(400, "payment");
  const p = await r.json();
  if (p.user_uid !== uid || Number(p.amount) !== PRICE || !p.metadata || p.metadata.product !== "votepack") throw bad(400, "payment_mismatch");
  return p;
}
app.post("/api/pay/approve", auth, wrap(async (req, res) => {
  const id = String(req.body.paymentId || "");
  await getPay(id, req.user.uid);
  const r = await fetch(PI + "/payments/" + encodeURIComponent(id) + "/approve", { method: "POST", headers: { Authorization: "Key " + KEY } });
  if (!r.ok) throw bad(400, "approve");
  res.json({ ok: true });
}));
app.post("/api/pay/complete", auth, wrap(async (req, res) => {
  const id = String(req.body.paymentId || "");
  const p = await getPay(id, req.user.uid);
  const txid = p.transaction && p.transaction.txid;
  if (!txid) throw bad(400, "no_tx");
  if (!p.status.developer_completed) {
    const r = await fetch(PI + "/payments/" + encodeURIComponent(id) + "/complete", {
      method: "POST", headers: { Authorization: "Key " + KEY, "Content-Type": "application/json" }, body: JSON.stringify({ txid }),
    });
    if (!r.ok) throw bad(400, "complete");
  }
  const uref = db.doc("users/" + req.user.uid), pref = db.doc("payments/" + id);
  const u = await db.runTransaction(async (t) => {
    const [us, ps] = await Promise.all([t.get(uref), t.get(pref)]);
    const x = us.exists ? us.data() : { credits: 0, votes: 0 };
    if (!ps.exists) {
      x.credits += PACK;
      t.set(pref, { uid: req.user.uid, amount: PRICE, txid, at: admin.firestore.FieldValue.serverTimestamp() });
      t.set(uref, x);
    }
    return x;
  });
  res.json({ me: view(u, today()) });
}));

// ---- Cloudinary signed upload (avatars) ----
app.post("/api/upload-sign", auth, wrap(async (req, res) => {
  if (!process.env.CLOUDINARY_API_SECRET) throw bad(501, "cloudinary_off");
  const timestamp = Math.round(Date.now() / 1000);
  const folder = "vote/" + req.user.uid;
  const signature = cloudinary.utils.api_sign_request({ timestamp, folder }, process.env.CLOUDINARY_API_SECRET);
  res.json({ timestamp, folder, signature, apiKey: process.env.CLOUDINARY_API_KEY, cloudName: process.env.CLOUDINARY_CLOUD_NAME });
}));

app.get("/health", (req, res) => res.send("ok"));
app.get("/", (req, res) => { res.set("Cache-Control", "no-store"); res.sendFile(path.join(__dirname, "index.html")); });
app.get("/validation-key.txt", (req, res) => res.type("text").send(process.env.PI_VALIDATION_KEY || ""));
app.listen(process.env.PORT || 3000, () => console.log("Vote running"));
