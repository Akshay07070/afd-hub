const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { PDFDocument } = require('pdf-lib');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
app.use(cors({ origin: false }));
app.use(express.json());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(express.static('public'));

if (!fs.existsSync('uploads')) { fs.mkdirSync('uploads'); }
const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: 10 * 1024 * 1024, files: 20 },
  fileFilter: (req, file, callback) => callback(null, file.mimetype === 'application/pdf')
});

const DB_FILE = 'users.json';
let usersDB = {};
if (fs.existsSync(DB_FILE)) {
  try {
    usersDB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (error) {
    console.error('users.json could not be parsed. Starting with an empty database:', error);
  }
}

function saveDB() {
  fs.writeFileSync(DB_FILE, JSON.stringify(usersDB, null, 2));
}
const pendingUTRs = [];
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  console.warn('ADMIN_PASSWORD is not set. Owner login is disabled. Set it in the environment before starting the server.');
}
const sessions = new Map();
const adminSessions = new Set();

function createPasswordHash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, expected] = String(stored || '').split(':');
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

function parseCookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(part => {
    const index = part.indexOf('=');
    return index === -1 ? [part.trim(), ''] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}

function setSessionCookie(res, name, token, maxAge) {
  const secure = process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production';
  const securePart = secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${name}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${securePart}`);
}

function isValidPhone(phone) {
  return /^\d{10}$/.test(String(phone || '').trim());
}

function requireUser(req, res) {
  const token = parseCookies(req).session;
  const phone = token ? sessions.get(token) : null;
  if (!phone || !usersDB[phone]) {
    res.status(401).json({ error: 'Login required' });
    return null;
  }
  return usersDB[phone];
}

function requireAdmin(req, res) {
  if (!parseCookies(req).admin || !adminSessions.has(parseCookies(req).admin)) {
    res.status(403).json({ error: 'Access Denied' });
    return false;
  }
  return true;
}
const MERCHANT_UPI_ID = process.env.MERCHANT_UPI_ID || "";
const MERCHANT_NAME = process.env.MERCHANT_NAME || "AFD hub";
// 1. Registration & Login
app.post('/api/register', (req, res) => {
  const { phone: rawPhone, name: rawName, password } = req.body;
  const phone = String(rawPhone || '').trim();
  const name = String(rawName || '').trim();
  if (!isValidPhone(phone) || name.length < 2 || name.length > 50) return res.status(400).json({ error: "सही नाम और 10 अंकों का नंबर डालें।" });
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) return res.status(400).json({ error: "पासवर्ड कम से कम 8 अक्षरों का होना चाहिए।" });
  if (usersDB[phone]) return res.status(400).json({ error: "यह नंबर पहले से रजिस्टर्ड है।" });
  usersDB[phone] = { phone, name, expiry: 0, passwordHash: createPasswordHash(password) };
  saveDB();
  res.json({ success: true, message: "रजिस्ट्रेशन सफल!" });
});

app.post('/api/login', (req, res) => {
  const { phone: rawPhone, password } = req.body;
  const phone = String(rawPhone || '').trim();
  if (!usersDB[phone]) return res.status(404).json({ error: "यह नंबर रजिस्टर्ड नहीं है।" });
  if (!isValidPhone(phone) || typeof password !== 'string' || !verifyPassword(password, usersDB[phone].passwordHash)) {
    return res.status(401).json({ error: "गलत पासवर्ड!" });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, phone);
  setSessionCookie(res, 'session', token, 60 * 60 * 24 * 7);
  const { passwordHash, ...safeUser } = usersDB[phone];
  res.json({ success: true, user: safeUser });
});

app.get('/api/session', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const { passwordHash, ...safeUser } = user;
  res.json({ success: true, user: safeUser });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req).session;
  if (token) sessions.delete(token);
  setSessionCookie(res, 'session', '', 0);
  res.json({ success: true });
});

// 2. UTR सबमिट करना (Duplicate Check के साथ)
app.post('/api/submit-utr', (req, res) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;
    const { utr, amount, type, planId, serviceId } = req.body;
    const phone = user.phone;
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0 || numericAmount > 100000) {
      return res.status(400).json({ error: 'अवैध राशि!' });
    }
    if (!['plan', 'service'].includes(type)) {
      return res.status(400).json({ error: 'अवैध प्रकार!' });
    }
    
    const cleanUTR = String(utr || '').trim();
    if (!/^\d{12}$/.test(cleanUTR)) {
      return res.status(400).json({ error: "कृपया सही 12 अंकों का UTR नंबर डालें।" });
    }

    // 🛑 चेक करें कि UTR पहले इस्तेमाल हो चुका है या नहीं
    const isDuplicate = pendingUTRs.find(u => u.utr === cleanUTR);
    if (isDuplicate) {
      return res.status(400).json({ error: "❌ यह UTR पहले ही सबमिट किया जा चुका है! कृपया सही UTR डालें।" });
    }

    const reqId = 'REQ-' + Date.now();
    pendingUTRs.push({ reqId, phone, utr: cleanUTR, amount, type, planId, serviceId, status: 'PENDING' });
    
    console.log(`✅ New UTR: ${utr} by ${phone}`);
    res.json({ success: true, message: "UTR सबमिट हो गया!", reqId });

  } catch (err) {
    console.error("UTR Submit Error:", err);
    res.status(500).json({ error: "सर्वर एरर!" });
  }
});

// 3. UTR स्टेटस चेक करना (फ्रंटएंड के लिए)
app.get('/api/check-utr/:phone', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  if (req.params.phone !== user.phone) return res.status(403).json({ error: 'Access Denied' });
  const userReqs = pendingUTRs.filter(u => u.phone === user.phone);
  const latestReq = userReqs[userReqs.length - 1];
  if (!latestReq) return res.json({ status: 'NONE' });
  if (latestReq.status === 'APPROVED') return res.json({ status: 'APPROVED', data: latestReq });
  if (latestReq.status === 'REJECTED') return res.json({ status: 'REJECTED' });
  res.json({ status: 'PENDING' });
});

// 4. Admin APIs
app.get('/api/owner/pending-utrs', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ success: true, utrs: pendingUTRs.filter(u => u.status === 'PENDING') });
});

app.get('/api/owner/users', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ success: true, users: Object.values(usersDB).map(({ passwordHash, ...user }) => user) });
});

app.post('/api/owner/grant-premium', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const phone = String((req.body || {}).phone || '').trim();
  const user = usersDB[phone];
  if (!isValidPhone(phone) || !user) return res.status(404).json({ error: 'यूजर नहीं मिला।' });

  const now = Date.now();
  const currentExpiry = Number(user.expiry);
  const start = Number.isFinite(currentExpiry) ? Math.max(now, currentExpiry) : now;
  user.expiry = start + 30 * 24 * 60 * 60 * 1000;
  saveDB();
  res.json({ success: true, expiry: user.expiry, message: 'यूजर को 30 दिन का premium access दिया गया।' });
});

app.post('/api/owner/reset-user-password', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const body = req.body || {};
  const phone = String(body.phone || '').trim();
  const password = body.password;
  if (!isValidPhone(phone) || !usersDB[phone]) return res.status(404).json({ error: 'यूजर नहीं मिला।' });
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: 'पासवर्ड 8 से 72 अक्षरों का होना चाहिए।' });
  }

  usersDB[phone].passwordHash = createPasswordHash(password);
  saveDB();
  for (const [token, sessionPhone] of sessions) {
    if (sessionPhone === phone) sessions.delete(token);
  }
  res.json({ success: true, message: 'यूजर का पासवर्ड रीसेट हो गया।' });
});

app.post('/api/owner/approve-utr', (req, res) => {
  const { reqId } = req.body;
  if (!requireAdmin(req, res)) return;
  
  const utrReq = pendingUTRs.find(u => u.reqId === reqId);
  if (!utrReq) return res.status(404).json({ error: "Request not found" });

  utrReq.status = 'APPROVED';
  
  if (utrReq.type === 'plan' && usersDB[utrReq.phone]) {
    const planDays = utrReq.planId === 'monthly' ? 30 : utrReq.planId === 'quarterly' ? 90 : 365;
    const expiry = Date.now() + (planDays * 24 * 60 * 60 * 1000);
    usersDB[utrReq.phone].expiry = expiry;
    saveDB();
  }
  res.json({ success: true, message: "UTR Approved!" });
});

// 5. Config API (UPI ID भेजने के लिए)
app.get('/api/config', (req, res) => {
    res.json({ upiId: MERCHANT_UPI_ID, name: MERCHANT_NAME });
});

app.post('/api/owner/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'Owner password is not configured.' });
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const actual = Buffer.from(password);
  const expected = Buffer.from(ADMIN_PASSWORD);
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    return res.status(401).json({ error: 'गलत पासवर्ड!' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.add(token);
  setSessionCookie(res, 'admin', token, 60 * 60 * 8);
  res.json({ success: true });
});

app.post('/api/owner/logout', (req, res) => {
  const token = parseCookies(req).admin;
  if (token) adminSessions.delete(token);
  setSessionCookie(res, 'admin', '', 0);
  res.json({ success: true });
});

// 6. Merge PDF
app.post('/api/merge-pdf', upload.array('pdfs'), async (req, res) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;
    if (user.expiry <= Date.now()) return res.status(403).json({ error: 'Premium access required' });
    if (!req.files || req.files.length < 2 || req.files.length > 20) {
      for (const file of req.files || []) {
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      }
      return res.status(400).json({ error: '2 to 20 PDF files are required' });
    }
    const mergedPdf = await PDFDocument.create();
    for (const file of req.files) {
      const pdfBytes = fs.readFileSync(file.path);
      const pdf = await PDFDocument.load(pdfBytes);
      const copiedPages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
      copiedPages.forEach((page) => mergedPdf.addPage(page));
      fs.unlinkSync(file.path);
    }
    const mergedPdfBytes = await mergedPdf.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename=merged.pdf');
    res.send(Buffer.from(mergedPdfBytes));
  } catch (error) {
    for (const file of req.files || []) {
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    }
    res.status(500).json({ error: "PDF merge failed" });
  }
});

app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    return res.status(400).json({ error: 'Invalid JSON request body' });
  }
  if (error?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'PDF file is too large' });
  }
  if (error?.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({ error: 'Unexpected upload field' });
  }
  console.error(error);
  return res.status(500).json({ error: 'Server error' });
});

const PORT = Number(process.env.PORT) || 3000;
if (require.main === module) {
  app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
}

module.exports = app;