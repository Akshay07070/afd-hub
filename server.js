const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { PDFDocument } = require('pdf-lib');
const ExcelJS = require('exceljs');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(cors({ origin: false }));
app.use(express.json());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  next();
});
app.use(express.static('public'));

if (!fs.existsSync('uploads')) { fs.mkdirSync('uploads'); }
const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: 10 * 1024 * 1024, files: 20 },
  fileFilter: (req, file, callback) => callback(null, file.mimetype === 'application/pdf')
});

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
const DB_FILE = path.resolve(process.env.USER_DB_FILE || path.join(DATA_DIR, 'users.json'));
const PRINT_QUEUE_FILE = path.resolve(process.env.PRINT_QUEUE_FILE || path.join(DATA_DIR, 'qr-print-jobs.json'));
const LEGACY_DB_FILE = path.join(__dirname, 'users.json');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
fs.mkdirSync(path.dirname(PRINT_QUEUE_FILE), { recursive: true });
if (process.env.DATA_DIR && DB_FILE !== LEGACY_DB_FILE && !fs.existsSync(DB_FILE) && fs.existsSync(LEGACY_DB_FILE)) {
  fs.copyFileSync(LEGACY_DB_FILE, DB_FILE);
  console.log('Migrated users.json to DATA_DIR.');
}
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

let qrPrintJobs = [];
if (fs.existsSync(PRINT_QUEUE_FILE)) {
  try {
    const storedJobs = JSON.parse(fs.readFileSync(PRINT_QUEUE_FILE, 'utf8'));
    if (Array.isArray(storedJobs)) qrPrintJobs = storedJobs;
  } catch (error) {
    console.error('QR print queue could not be parsed. Starting with an empty queue:', error);
  }
}

function savePrintQueue() {
  fs.writeFileSync(PRINT_QUEUE_FILE, JSON.stringify(qrPrintJobs, null, 2));
}

function getWalletBalance(user) {
  const balance = Number(user.walletBalance || 0);
  return Number.isSafeInteger(balance) && balance >= 0 ? balance : 0;
}

function recordWalletTransaction(user, type, amount, description, metadata = {}) {
  const balance = getWalletBalance(user);
  const nextBalance = type === 'credit' ? balance + amount : balance - amount;
  if (!Number.isSafeInteger(nextBalance) || nextBalance < 0) throw new Error('Insufficient wallet balance');
  user.walletBalance = nextBalance;
  const transactions = Array.isArray(user.walletTransactions) ? user.walletTransactions : [];
  transactions.unshift({
    id: crypto.randomBytes(12).toString('hex'),
    type,
    amount,
    description,
    createdAt: Date.now(),
    balanceAfter: nextBalance,
    ...metadata
  });
  user.walletTransactions = transactions.slice(0, 100);
  return nextBalance;
}

const pendingUTRs = [];
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  console.warn('ADMIN_PASSWORD is not set. Owner login is disabled. Set it in the environment before starting the server.');
}
const sessions = new Map();
const adminSessions = new Set();
const QR_PRINT_BRIDGE_TOKEN = process.env.QR_PRINT_BRIDGE_TOKEN || '';
let printBridgeLastSeen = 0;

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

function requirePrintBridge(req, res) {
  if (!QR_PRINT_BRIDGE_TOKEN) {
    res.status(503).json({ error: 'Shop print bridge is not configured.' });
    return false;
  }
  const authorization = String(req.headers.authorization || '');
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  const actual = Buffer.from(match ? match[1] : '');
  const expected = Buffer.from(QR_PRINT_BRIDGE_TOKEN);
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    res.status(403).json({ error: 'Print bridge access denied.' });
    return false;
  }
  printBridgeLastSeen = Date.now();
  return true;
}
const MERCHANT_UPI_ID = process.env.MERCHANT_UPI_ID || "";
const MERCHANT_NAME = process.env.MERCHANT_NAME || "AFD hub";
const WALLET_SERVICE_PRICES = {
  qrPrintWhatsApp: 5, passportPhoto12: 50, passportPhoto6: 30, cropImage: 10, resizeImage: 10,
  compressImage: 10, mirrorImage: 10, pdfToJpg: 20, imgToPdf: 20,
  mergePdf: 20, splitPdf: 20, compressPdf: 20, aadhaarPrint: 20
};
const WALLET_PLANS = {
  monthly: { price: 299, days: 30 },
  quarterly: { price: 799, days: 90 },
  yearly: { price: 2499, days: 365 }
};
// 1. Registration & Login
app.post('/api/register', (req, res) => {
  const { phone: rawPhone, name: rawName, password } = req.body;
  const phone = String(rawPhone || '').trim();
  const name = String(rawName || '').trim();
  if (!isValidPhone(phone) || name.length < 2 || name.length > 50) return res.status(400).json({ error: "सही नाम और 10 अंकों का नंबर डालें।" });
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) return res.status(400).json({ error: "पासवर्ड कम से कम 8 अक्षरों का होना चाहिए।" });
  if (usersDB[phone]) return res.status(400).json({ error: "यह नंबर पहले से रजिस्टर्ड है।" });
  usersDB[phone] = { phone, name, expiry: 0, walletBalance: 0, walletTransactions: [], passwordHash: createPasswordHash(password) };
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

app.get('/api/wallet', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  res.json({
    success: true,
    balance: getWalletBalance(user),
    transactions: Array.isArray(user.walletTransactions) ? user.walletTransactions.slice(0, 50) : []
  });
});

app.post('/api/wallet/charge', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const body = req.body || {};
  let amount;
  let plan;

  if (body.type === 'service' && Object.hasOwn(WALLET_SERVICE_PRICES, body.itemId)) {
    amount = WALLET_SERVICE_PRICES[body.itemId];
  } else if (body.type === 'plan' && Object.hasOwn(WALLET_PLANS, body.itemId)) {
    plan = WALLET_PLANS[body.itemId];
    amount = plan.price;
  } else {
    return res.status(400).json({ error: 'अमान्य सर्विस या प्लान।' });
  }

  if (getWalletBalance(user) < amount) {
    return res.status(400).json({ error: 'Wallet balance कम है। पहले wallet में पैसे जोड़ें।', balance: getWalletBalance(user) });
  }

  const balance = recordWalletTransaction(user, 'debit', amount, plan ? 'Premium plan' : 'Service payment');
  if (plan) {
    const currentExpiry = Number(user.expiry);
    user.expiry = Math.max(Date.now(), Number.isFinite(currentExpiry) ? currentExpiry : 0) + plan.days * 24 * 60 * 60 * 1000;
  }
  saveDB();
  res.json({ success: true, balance, expiry: user.expiry, message: 'Wallet payment successful.' });
});

app.get('/api/print-bridge/status', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  res.json({ online: Date.now() - printBridgeLastSeen < 30000 });
});

app.post('/api/qr-print-jobs', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  if (Date.now() - printBridgeLastSeen >= 30000) {
    return res.status(503).json({ error: 'Shop printer offline hai. Printer agent online hone par dobara try karein.' });
  }

  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 5000) return res.status(400).json({ error: 'QR text empty hai ya bahut lamba hai.' });

  const premiumExpiry = Number(user.expiry);
  const amountCharged = Number.isFinite(premiumExpiry) && premiumExpiry > Date.now() ? 0 : 10;
  if (getWalletBalance(user) < amountCharged) {
    return res.status(400).json({ error: 'Wallet balance कम है। पहले wallet में पैसे जोड़ें।', balance: getWalletBalance(user) });
  }

  const job = {
    id: `QR-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    userPhone: user.phone,
    text,
    amountCharged,
    status: 'queued',
    createdAt: Date.now(),
    attempts: 0
  };
  const previousBalance = user.walletBalance;
  const previousTransactions = Array.isArray(user.walletTransactions) ? [...user.walletTransactions] : user.walletTransactions;

  try {
    if (amountCharged > 0) recordWalletTransaction(user, 'debit', amountCharged, 'QR color print', { qrPrintJobId: job.id });
    qrPrintJobs.push(job);
    if (amountCharged > 0) saveDB();
    savePrintQueue();
  } catch (error) {
    qrPrintJobs = qrPrintJobs.filter(queuedJob => queuedJob.id !== job.id);
    if (amountCharged > 0) {
      user.walletBalance = previousBalance;
      user.walletTransactions = previousTransactions;
      try { saveDB(); } catch (rollbackError) { console.error('QR print charge rollback failed:', rollbackError); }
    }
    try { savePrintQueue(); } catch (rollbackError) { console.error('QR print queue rollback failed:', rollbackError); }
    console.error('QR print job could not be queued:', error);
    return res.status(500).json({ error: 'Print request queue nahi ho payi. Wallet charge nahi kiya gaya.' });
  }

  res.status(202).json({ success: true, jobId: job.id, status: job.status, amountCharged, balance: getWalletBalance(user) });
});

app.get('/api/qr-print-jobs/:jobId', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const job = qrPrintJobs.find(item => item.id === req.params.jobId && item.userPhone === user.phone);
  if (!job) return res.status(404).json({ error: 'Print job nahi mila.' });
  res.json({
    success: true,
    jobId: job.id,
    status: job.status,
    createdAt: job.createdAt,
    completedAt: job.completedAt || null,
    failureMessage: job.failureMessage || null,
    refunded: Boolean(job.refunded)
  });
});

app.get('/api/print-bridge/jobs/next', (req, res) => {
  if (!requirePrintBridge(req, res)) return;
  const now = Date.now();
  const activeJob = qrPrintJobs.find(job => job.status === 'printing' && now - job.claimedAt < 5 * 60 * 1000);
  if (activeJob) return res.status(204).end();

  const job = qrPrintJobs.find(item => item.status === 'queued' || (item.status === 'printing' && now - item.claimedAt >= 5 * 60 * 1000));
  if (!job) return res.status(204).end();

  const previousState = { status: job.status, claimedAt: job.claimedAt, attempts: job.attempts };
  job.status = 'printing';
  job.claimedAt = now;
  job.attempts += 1;
  try {
    savePrintQueue();
  } catch (error) {
    Object.assign(job, previousState);
    console.error('QR print job claim failed:', error);
    return res.status(500).json({ error: 'Print job claim nahi ho paya.' });
  }
  res.json({ job: { id: job.id, text: job.text, attempt: job.attempts } });
});

app.post('/api/print-bridge/jobs/:jobId/complete', (req, res) => {
  if (!requirePrintBridge(req, res)) return;
  const job = qrPrintJobs.find(item => item.id === req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Print job nahi mila.' });
  if (job.status !== 'printing') return res.status(409).json({ error: 'Print job ab active state mein nahi hai.' });
  const previousJobState = { status: job.status, failureMessage: job.failureMessage, completedAt: job.completedAt, refunded: job.refunded, text: job.text };

  if (req.body?.success === true) {
    job.status = 'completed';
  } else {
    const user = usersDB[job.userPhone];
    if (!user) return res.status(404).json({ error: 'यूजर नहीं मिला।' });
    const alreadyRefunded = (user.walletTransactions || []).some(transaction => transaction.qrPrintJobId === job.id && transaction.type === 'credit');
    if (job.amountCharged > 0 && !alreadyRefunded) {
      const previousBalance = user.walletBalance;
      const previousTransactions = Array.isArray(user.walletTransactions) ? [...user.walletTransactions] : user.walletTransactions;
      try {
        recordWalletTransaction(user, 'credit', job.amountCharged, 'QR printer failed refund', { qrPrintJobId: job.id });
        saveDB();
        job.refunded = true;
      } catch (error) {
        user.walletBalance = previousBalance;
        user.walletTransactions = previousTransactions;
        console.error('QR print refund failed:', error);
        return res.status(500).json({ error: 'Print failure refund nahi ho paya.' });
      }
    } else if (alreadyRefunded) {
      job.refunded = true;
    }
    job.status = 'failed';
    job.failureMessage = String(req.body?.error || 'Printer ne job complete nahi kiya.').slice(0, 240);
  }

  job.completedAt = Date.now();
  job.text = '';
  try {
    savePrintQueue();
  } catch (error) {
    Object.assign(job, previousJobState);
    console.error('QR print completion could not be saved:', error);
    return res.status(500).json({ error: 'Print status save nahi ho paya.' });
  }
  res.json({ success: true, status: job.status, refunded: Boolean(job.refunded) });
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
    if (type !== 'wallet') {
      return res.status(400).json({ error: 'सेवा और premium plan का भुगतान wallet से ही करें। UPI केवल wallet top-up के लिए है।' });
    }
    if (!Number.isSafeInteger(numericAmount)) return res.status(400).json({ error: 'राशि पूर्ण रुपये में डालें।' });
    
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
  res.json({ success: true, users: Object.values(usersDB).map(user => ({
    phone: user.phone,
    name: user.name,
    expiry: user.expiry,
    walletBalance: getWalletBalance(user)
  })) });
});

app.get('/api/owner/users.xlsx', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Registered Users');
    worksheet.columns = [
      { header: 'Name', key: 'name', width: 28 },
      { header: 'Mobile', key: 'phone', width: 18 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Premium Expiry', key: 'premiumExpiry', width: 20 },
      { header: 'Wallet Balance (INR)', key: 'walletBalance', width: 22 }
    ];
    worksheet.views = [{ state: 'frozen', ySplit: 1 }];
    worksheet.autoFilter = 'A1:E1';
    worksheet.getRow(1).font = { bold: true };

    for (const user of Object.values(usersDB)) {
      const expiry = Number(user.expiry);
      const isPremium = Number.isFinite(expiry) && expiry > Date.now();
      worksheet.addRow({
        name: user.name,
        phone: String(user.phone),
        status: isPremium ? 'Premium' : 'Free',
        premiumExpiry: isPremium ? new Date(expiry) : null,
        walletBalance: getWalletBalance(user)
      });
    }
    worksheet.getColumn('premiumExpiry').numFmt = 'dd/mm/yyyy';

    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="registered-users-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('User Excel export failed:', error);
    res.status(500).json({ error: 'Excel export नहीं हो सका।' });
  }
});

app.post('/api/owner/wallet-credit', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const body = req.body || {};
  const phone = String(body.phone || '').trim();
  const amount = Number(body.amount);
  const user = usersDB[phone];
  if (!isValidPhone(phone) || !user) return res.status(404).json({ error: 'यूजर नहीं मिला।' });
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100000) {
    return res.status(400).json({ error: 'राशि 1 से 100000 रुपये के बीच पूर्ण संख्या होनी चाहिए।' });
  }
  recordWalletTransaction(user, 'credit', amount, 'Admin wallet credit');
  saveDB();
  res.json({ success: true, balance: user.walletBalance, message: 'Wallet balance update ho gaya.' });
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
  if (utrReq.status !== 'PENDING') return res.status(409).json({ error: 'यह UTR पहले ही प्रोसेस हो चुका है।' });
  if (utrReq.type !== 'wallet') return res.status(400).json({ error: 'UPI approval केवल wallet top-up के लिए उपलब्ध है।' });
  const user = usersDB[utrReq.phone];
  if (!user) return res.status(404).json({ error: 'यूजर नहीं मिला।' });

  utrReq.status = 'APPROVED';
  recordWalletTransaction(user, 'credit', Number(utrReq.amount), 'UPI wallet top-up');
  saveDB();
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