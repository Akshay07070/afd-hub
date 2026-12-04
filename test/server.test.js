const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'css-app-test-'));
const previousDbFile = process.env.USER_DB_FILE;
const previousAdminPassword = process.env.ADMIN_PASSWORD;
process.env.USER_DB_FILE = path.join(testDirectory, 'database', 'users.json');
process.env.ADMIN_PASSWORD = 'test-owner-password';
const app = require('../server');

let server;
let baseUrl;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(testDirectory, { recursive: true, force: true });
  if (previousDbFile === undefined) delete process.env.USER_DB_FILE;
  else process.env.USER_DB_FILE = previousDbFile;
  if (previousAdminPassword === undefined) delete process.env.ADMIN_PASSWORD;
  else process.env.ADMIN_PASSWORD = previousAdminPassword;
});

test('homepage loads successfully', async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
});

test('unauthenticated session and owner routes are protected', async () => {
  const session = await fetch(`${baseUrl}/api/session`);
  assert.equal(session.status, 401);

  const owner = await fetch(`${baseUrl}/api/owner/users`);
  assert.equal(owner.status, 403);

  const userExport = await fetch(`${baseUrl}/api/owner/users.xlsx`);
  assert.equal(userExport.status, 403);

  const wallet = await fetch(`${baseUrl}/api/wallet`);
  assert.equal(wallet.status, 401);
});

test('wallet top-ups are credited once and wallet charges use server prices', async () => {
  const phone = '5551234567';
  const password = 'wallet-test-pass';
  const register = await fetch(`${baseUrl}/api/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, name: 'Wallet Test', password })
  });
  assert.equal(register.status, 200);
  const savedUsers = JSON.parse(fs.readFileSync(process.env.USER_DB_FILE, 'utf8'));
  assert.equal(savedUsers[phone].name, 'Wallet Test');

  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password })
  });
  const userCookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(userCookie.startsWith('session='));

  const directServicePayment = await fetch(`${baseUrl}/api/submit-utr`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: userCookie },
    body: JSON.stringify({ utr: '123456789013', amount: 30, type: 'service', serviceId: 'passportPhoto6' })
  });
  assert.equal(directServicePayment.status, 400);

  const submitTopup = await fetch(`${baseUrl}/api/submit-utr`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: userCookie },
    body: JSON.stringify({ utr: '123456789012', amount: 100, type: 'wallet' })
  });
  const topup = await submitTopup.json();
  assert.equal(submitTopup.status, 200);

  const ownerLogin = await fetch(`${baseUrl}/api/owner/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-owner-password' })
  });
  const ownerCookie = (ownerLogin.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(ownerCookie.startsWith('admin='));

  const userExport = await fetch(`${baseUrl}/api/owner/users.xlsx`, { headers: { Cookie: ownerCookie } });
  assert.equal(userExport.status, 200);
  assert.match(userExport.headers.get('content-type') || '', /spreadsheetml\.sheet/);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await userExport.arrayBuffer()));
  const userSheet = workbook.getWorksheet('Registered Users');
  assert.deepEqual(userSheet.getRow(1).values.slice(1), [
    'Name', 'Mobile', 'Status', 'Premium Expiry', 'Wallet Balance (INR)'
  ]);
  assert.equal(userSheet.getRow(2).getCell(1).value, 'Wallet Test');
  assert.equal(userSheet.getRow(2).getCell(2).value, phone);
  assert.equal(userSheet.getRow(2).getCell(3).value, 'Free');
  assert.equal(userSheet.getRow(2).getCell(4).value, null);
  assert.equal(userSheet.getRow(2).getCell(5).value, 0);

  const approve = () => fetch(`${baseUrl}/api/owner/approve-utr`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ reqId: topup.reqId })
  });
  assert.equal((await approve()).status, 200);
  assert.equal((await approve()).status, 409);

  const charge = await fetch(`${baseUrl}/api/wallet/charge`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: userCookie },
    body: JSON.stringify({ type: 'service', itemId: 'passportPhoto6' })
  });
  const chargeResult = await charge.json();
  assert.equal(charge.status, 200);
  assert.equal(chargeResult.balance, 70);

  const colorPrintCharge = await fetch(`${baseUrl}/api/wallet/charge`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: userCookie },
    body: JSON.stringify({ type: 'service', itemId: 'qrPrintColor' })
  });
  const colorPrintResult = await colorPrintCharge.json();
  assert.equal(colorPrintCharge.status, 200);
  assert.equal(colorPrintResult.balance, 60);

  const whatsAppPrintCharge = await fetch(`${baseUrl}/api/wallet/charge`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: userCookie },
    body: JSON.stringify({ type: 'service', itemId: 'qrPrintWhatsApp' })
  });
  const whatsAppPrintResult = await whatsAppPrintCharge.json();
  assert.equal(whatsAppPrintCharge.status, 200);
  assert.equal(whatsAppPrintResult.balance, 55);

  const insufficientPlan = await fetch(`${baseUrl}/api/wallet/charge`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: userCookie },
    body: JSON.stringify({ type: 'plan', itemId: 'monthly' })
  });
  assert.equal(insufficientPlan.status, 400);

  const credit = await fetch(`${baseUrl}/api/owner/wallet-credit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ phone, amount: 1000 })
  });
  assert.equal(credit.status, 200);

  const planPayment = await fetch(`${baseUrl}/api/wallet/charge`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: userCookie },
    body: JSON.stringify({ type: 'plan', itemId: 'monthly' })
  });
  const planResult = await planPayment.json();
  assert.equal(planPayment.status, 200);
  assert.equal(planResult.balance, 756);
  assert.ok(planResult.expiry > Date.now());

  const wallet = await fetch(`${baseUrl}/api/wallet`, { headers: { Cookie: userCookie } });
  const walletResult = await wallet.json();
  assert.equal(walletResult.balance, 756);
  assert.equal(walletResult.transactions.length, 6);
  assert.equal(walletResult.transactions[0].type, 'debit');
  assert.equal(walletResult.transactions[0].description, 'Premium plan');
  assert.equal(walletResult.transactions[1].type, 'credit');
  assert.equal(walletResult.transactions[2].description, 'Service payment');
  assert.equal(walletResult.transactions[3].description, 'Service payment');
  assert.equal(walletResult.transactions[4].description, 'Service payment');
  assert.equal(walletResult.transactions[5].type, 'credit');
});

test('invalid JSON returns a clear 400 response', async () => {
  const response = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{invalid'
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'Invalid JSON request body');
});

test('registration validates phone, name, and password', async () => {
  const response = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '123', name: 'A', password: 'short' })
  });
  assert.equal(response.status, 400);
});

test('security headers are present', async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(response.headers.get('permissions-policy'), 'camera=(self), microphone=(), geolocation=()');
});
