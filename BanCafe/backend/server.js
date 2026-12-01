const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { createSessionCookie, requireAdmin, passwordsMatch } = require('./admin_auth');
const { signToken, verifyToken, readCookie, sessionCookie } = require('./jwt_auth');
const { ensureCustomersSchema } = require('./customers');
const { createGmailMailer } = require('./gmail_mailer');
const gmailMailer = createGmailMailer();

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors({
  origin: '*' // Allow all origins for the web view
}));
app.use(express.json({ limit: '500mb' })); // Support large base64 image/video uploads
app.use(express.urlencoded({ extended: true, limit: '500mb' }));

// Serve uploaded media and, in the cloud image, the bundled storefront.
const uploadsDir = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');
const staticRoot = process.env.STATIC_ROOT || path.join(__dirname, '..', 'wwwroot');
app.use('/uploads', express.static(uploadsDir));
if (fs.existsSync(staticRoot)) {
  app.use(express.static(staticRoot));
}

// PostgreSQL Database Connection Pool
// Local Docker uses an unencrypted connection. Hosted databases can opt into
// SSL by setting DATABASE_SSL=true.
const useDatabaseSsl = process.env.DATABASE_SSL === 'true';
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: useDatabaseSsl ? {
    rejectUnauthorized: false // Required for Supabase / cloud DB connections
  } : false
});
const scrypt = promisify(crypto.scrypt);
const authAttempts = new Map();
const CODE_LIFETIME_MS = 10 * 60 * 1000;
const CODE_RESEND_MS = 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;

function verificationHash(email, code) {
  const key = process.env.JWT_SECRET || process.env.ADMIN_SESSION_SECRET;
  if (!key || Buffer.byteLength(key) < 32) throw new Error('JWT signing secret is required for email verification');
  return crypto.createHmac('sha256', key).update(`${email}:${code}`).digest('hex');
}

function emailSenderConfigured() {
  return gmailMailer.configured();
}

async function sendVerificationCode(email, code) {
  const message = `Your Durapure verification code is ${code}. It expires in 10 minutes. If you did not sign up, ignore this email.`;
  await gmailMailer.send({ to: email, subject: 'Your Durapure verification code', text: message });
}

function tooManyLoginAttempts(key) {
  const now = Date.now();
  if (authAttempts.size > 1000) {
    for (const [storedKey, value] of authAttempts) {
      if (value.until < now) authAttempts.delete(storedKey);
    }
  }
  const attempt = authAttempts.get(key);
  if (!attempt || attempt.until < now) {
    authAttempts.set(key, { count: 1, until: now + 15 * 60 * 1000 });
    return false;
  }
  attempt.count += 1;
  return attempt.count > 10;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt, 64);
  return `scrypt:${salt}:${hash.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !/^[a-f0-9]{32}$/.test(parts[1]) || !/^[a-f0-9]{128}$/.test(parts[2])) return false;
  const actual = await scrypt(password, parts[1], 64);
  return crypto.timingSafeEqual(actual, Buffer.from(parts[2], 'hex'));
}

function customerCookie(accountId) {
  return sessionCookie('durapure_customer', signToken(accountId, 'customer'), '/api');
}

async function currentCustomer(req) {
  const claims = verifyToken(readCookie(req, 'durapure_customer'), 'customer');
  if (!claims || !/^\d+$/.test(claims.sub)) return null;
  const result = await pool.query('SELECT id, fullname, email FROM customer_accounts WHERE id = $1', [claims.sub]);
  return result.rows[0] || null;
}

// Helper: Save Base64 Uploads to local disk
function saveBase64File(fileName, base64Data, req) {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  const uniqueName = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}${path.extname(fileName)}`;
  const filePath = path.join(uploadsDir, uniqueName);
  fs.writeFileSync(filePath, Buffer.from(base64Data, 'base64'));
  
  // Return absolute public URL
  const host = req.get('host');
  const protocol = req.protocol;
  return `${protocol}://${host}/uploads/${uniqueName}`;
}

// ==========================================
// API ROUTES
// ==========================================

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: 'durapure-api' });
  } catch (err) {
    res.status(503).json({ status: 'error', error: err.message });
  }
});

// 1. GET Settings
app.get('/api/settings', async (req, res) => {
  try {
    const result = await pool.query("SELECT settingkey, settingvalue, description FROM settings WHERE settingkey NOT IN ('AdminUsername', 'AdminPassword')");
    // Map column names to PascalCase for frontend compatibility
    const settings = result.rows.map(row => ({
      SettingKey: row.settingkey,
      SettingValue: row.settingvalue,
      Description: row.description
    }));
    res.json(settings);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 2. GET Products (Active only)
app.get('/api/products', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM products WHERE isactive = TRUE ORDER BY id ASC');
    // Map database properties to PascalCase
    const products = result.rows.map(row => ({
      Id: row.id,
      Name: row.name,
      Price: parseFloat(row.price),
      Unit: row.unit,
      Description: row.description,
      ImageUrl: row.imageurl,
      RoastOptions: row.roastoptions,
      IsActive: row.isactive
    }));
    res.json(products);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 3. GET Blogs (Active only)
app.get('/api/blogs', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM blogs WHERE isactive = TRUE ORDER BY publishedat DESC');
    const blogs = result.rows.map(row => ({
      Id: row.id,
      Title: row.title,
      Slug: row.slug,
      Summary: row.summary,
      Content: row.content,
      ImageUrl: row.imageurl,
      PublishedAt: row.publishedat,
      IsVideo: row.isvideo,
      VideoUrl: row.videourl,
      IsActive: row.isactive
    }));
    res.json(blogs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 3.5 GET Farm Videos (Active only)
app.get('/api/farm-videos', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM farm_videos WHERE isactive = TRUE ORDER BY createdat DESC');
    const farmVideos = result.rows.map(row => ({
      Id: row.id,
      Title: row.title,
      Description: row.description,
      VideoUrl: row.videourl,
      ThumbnailUrl: row.thumbnailurl,
      CreatedAt: row.createdat,
      IsActive: row.isactive
    }));
    res.json(farmVideos);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Visitor Count
app.post('/api/visit', async (req, res) => {
  try {
    const checkRes = await pool.query('SELECT settingvalue FROM settings WHERE settingkey = $1', ['VisitorCount']);
    if (checkRes.rows.length > 0) {
      const current = parseInt(checkRes.rows[0].settingvalue) || 0;
      const newCount = current + 1;
      await pool.query('UPDATE settings SET settingvalue = $1 WHERE settingkey = $2', [newCount.toString(), 'VisitorCount']);
      res.json({ count: newCount });
    } else {
      // First time, start at 63 since we fake 62 beforehand
      await pool.query('INSERT INTO settings (settingkey, settingvalue, description) VALUES ($1, $2, $3)', ['VisitorCount', '63', 'Tổng lượt truy cập website']);
      res.json({ count: 63 });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  const body = req.body || {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = body.password;
  res.set('Cache-Control', 'no-store');
  if (!name || name.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      typeof password !== 'string' || password.length < 10 || password.length > 128) {
    return res.status(400).json({ success: false, message: 'Use a name, valid email, and password of 10 to 128 characters.' });
  }
  if (!emailSenderConfigured()) return res.status(503).json({ success: false, message: 'Email verification is not configured yet.' });
  if (tooManyLoginAttempts(`${req.ip}:register:${email}`)) {
    return res.status(429).json({ success: false, message: 'Too many requests. Try again later.' });
  }
  const client = await pool.connect().catch(err => {
    console.error(err);
    return null;
  });
  if (!client) return res.status(503).json({ success: false, message: 'Database unavailable.' });
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT 1 FROM customer_accounts WHERE email = $1', [email]);
    if (existing.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Email already registered.' });
    }
    const pending = await client.query('SELECT sentat FROM pending_customer_signups WHERE email = $1 FOR UPDATE', [email]);
    if (pending.rowCount && Date.now() - new Date(pending.rows[0].sentat).getTime() < CODE_RESEND_MS) {
      await client.query('ROLLBACK');
      return res.status(429).json({ success: false, message: 'Wait one minute before requesting another code.' });
    }
    const passwordHash = await hashPassword(password);
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const codeHash = verificationHash(email, code);
    await client.query(`INSERT INTO pending_customer_signups (email, fullname, passwordhash, codehash, expiresat, sentat, attempts)
      VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, 0)
      ON CONFLICT (email) DO UPDATE SET fullname = EXCLUDED.fullname, passwordhash = EXCLUDED.passwordhash,
        codehash = EXCLUDED.codehash, expiresat = EXCLUDED.expiresat, sentat = CURRENT_TIMESTAMP, attempts = 0`,
    [email, name, passwordHash, codeHash, new Date(Date.now() + CODE_LIFETIME_MS)]);
    await sendVerificationCode(email, code);
    await client.query('COMMIT');
    res.status(202).json({ success: true, verificationRequired: true, message: 'Verification code sent.' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(503).json({ success: false, message: 'Could not send verification code. Try again later.' });
  } finally {
    client.release();
  }
});

app.post('/api/auth/resend-code', async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  res.set('Cache-Control', 'no-store');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ success: false, message: 'Enter a valid email.' });
  }
  if (!emailSenderConfigured()) return res.status(503).json({ success: false, message: 'Email verification is not configured yet.' });
  if (tooManyLoginAttempts(`${req.ip}:resend:${email}`)) {
    return res.status(429).json({ success: false, message: 'Too many requests. Try again later.' });
  }
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await client.query('SELECT sentat FROM pending_customer_signups WHERE email = $1 FOR UPDATE', [email]);
    if (!result.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'No pending sign-up for this email. Please sign up again.' });
    }
    if (Date.now() - new Date(result.rows[0].sentat).getTime() < CODE_RESEND_MS) {
      await client.query('ROLLBACK');
      return res.status(429).json({ success: false, message: 'Wait one minute before requesting another code.' });
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    await client.query('UPDATE pending_customer_signups SET codehash = $2, expiresat = $3, sentat = CURRENT_TIMESTAMP, attempts = 0 WHERE email = $1',
      [email, verificationHash(email, code), new Date(Date.now() + CODE_LIFETIME_MS)]);
    await sendVerificationCode(email, code);
    await client.query('COMMIT');
    res.json({ success: true, message: 'New verification code sent.' });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(503).json({ success: false, message: 'Could not send verification code. Try again later.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/auth/verify-email', async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const code = req.body?.code;
  res.set('Cache-Control', 'no-store');
  if (!email || email.length > 254 || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ success: false, message: 'Enter the six-digit code.' });
  }
  if (tooManyLoginAttempts(`${req.ip}:verify:${email}`)) {
    return res.status(429).json({ success: false, message: 'Too many attempts. Try again later.' });
  }
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM pending_customer_signups WHERE email = $1 FOR UPDATE', [email]);
    const pending = result.rows[0];
    if (!pending || new Date(pending.expiresat).getTime() <= Date.now() || pending.attempts >= CODE_MAX_ATTEMPTS) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Code expired or unavailable. Request a new code.' });
    }
    const expected = Buffer.from(pending.codehash, 'hex');
    const actual = Buffer.from(verificationHash(email, code), 'hex');
    if (!crypto.timingSafeEqual(expected, actual)) {
      await client.query('UPDATE pending_customer_signups SET attempts = attempts + 1 WHERE email = $1', [email]);
      await client.query('COMMIT');
      return res.status(400).json({ success: false, message: 'Incorrect code. Please try again.' });
    }
    const created = await client.query(
      'INSERT INTO customer_accounts (fullname, email, passwordhash) VALUES ($1, $2, $3) RETURNING id, fullname, email',
      [pending.fullname, email, pending.passwordhash]
    );
    await client.query('DELETE FROM pending_customer_signups WHERE email = $1', [email]);
    await client.query('COMMIT');
    const account = created.rows[0];
    authAttempts.delete(`${req.ip}:verify:${email}`);
    res.set('Set-Cookie', customerCookie(account.id));
    res.status(201).json({ success: true, user: { name: account.fullname, email: account.email, isAdmin: false } });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'Email already registered.' });
    console.error(err);
    res.status(500).json({ success: false, message: 'Could not verify email.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/auth/login', async (req, res) => {
  const body = req.body || {};
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = body.password;
  res.set('Cache-Control', 'no-store');
  if (!email || email.length > 254 || typeof password !== 'string' || password.length > 128) {
    return res.status(401).json({ success: false, message: 'Invalid email or password.' });
  }
  const attemptKey = `${req.ip}:${email}`;
  if (tooManyLoginAttempts(attemptKey)) {
    return res.status(429).json({ success: false, message: 'Too many attempts. Try again later.' });
  }
  try {
    const result = await pool.query('SELECT id, fullname, email, passwordhash FROM customer_accounts WHERE email = $1', [email]);
    const account = result.rows[0];
    if (!account || !(await verifyPassword(password, account.passwordhash))) {
      return res.status(401).json({ success: false, message: 'Invalid email or password.' });
    }
    authAttempts.delete(attemptKey);
    res.set('Set-Cookie', customerCookie(account.id));
    res.json({ success: true, user: { name: account.fullname, email: account.email, isAdmin: false } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Could not sign in.' });
  }
});

app.get('/api/auth/me', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const account = await currentCustomer(req);
    if (!account) return res.status(401).json({ authenticated: false });
    res.json({ authenticated: true, user: { name: account.fullname, email: account.email, isAdmin: false } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load account.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  res.set('Set-Cookie', sessionCookie('durapure_customer', '', '/api'));
  res.set('Cache-Control', 'no-store');
  res.json({ success: true });
});

app.post('/api/admin/login', async (req, res) => {
  const { email, password } = req.body || {};
  const attemptKey = `${req.ip}:admin:${email}`;
  if (tooManyLoginAttempts(attemptKey)) {
    return res.status(429).json({ success: false, message: 'Too many attempts. Try again later.' });
  }
  try {
    const userRes = await pool.query('SELECT settingvalue FROM settings WHERE settingkey = \'AdminUsername\'');
    const dbEmail = userRes.rows[0]?.settingvalue;
    const expectedPassword = process.env.ADMIN_PASSWORD;

    res.set('Cache-Control', 'no-store');
    if (email === dbEmail && passwordsMatch(password, expectedPassword)) {
      authAttempts.delete(attemptKey);
      res.set('Set-Cookie', createSessionCookie());
      res.json({ success: true });
    } else {
      res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/logout', (req, res) => {
  res.set('Set-Cookie', sessionCookie('durapure_admin', '', '/api/admin'));
  res.set('Cache-Control', 'no-store');
  res.json({ success: true });
});

app.use('/api/admin', requireAdmin);

// 5. GET All Admin Data (Orders, Designs, Products, Blogs)
app.get('/api/admin/data', async (req, res) => {
  try {
    // 1. Get Orders
    const ordersRes = await pool.query('SELECT * FROM orders ORDER BY createdat DESC');
    const orders = ordersRes.rows.map(row => ({
      Id: row.id,
      CustomerName: row.customername,
      CustomerEmail: row.customeremail,
      CustomerPhone: row.customerphone,
      ShippingAddress: row.shippingaddress,
      TotalAmount: parseFloat(row.totalamount),
      CreatedAt: row.createdat,
      Status: row.status
    }));

    // 2. Get Order Items mapped with Product Name
    const itemsRes = await pool.query(`
      SELECT oi.*, p.name as productname 
      FROM orderitems oi 
      LEFT JOIN products p ON oi.productid = p.id
    `);
    const orderItems = itemsRes.rows.map(row => ({
      Id: row.id,
      OrderId: row.orderid,
      ProductId: row.productid,
      ProductName: row.productname,
      RoastLevel: row.roastlevel,
      Quantity: row.quantity,
      Price: parseFloat(row.price)
    }));

    // 3. Get Designs
    const designsRes = await pool.query('SELECT * FROM customdesigns ORDER BY createdat DESC');
    const designs = designsRes.rows.map(row => ({
      Id: row.id,
      CustomerName: row.customername,
      CustomerEmail: row.customeremail,
      CustomerPhone: row.customerphone,
      Description: row.description,
      DesignFileUrl: row.designfileurl,
      CreatedAt: row.createdat,
      Status: row.status
    }));

    // 4. Get Products
    const productsRes = await pool.query('SELECT * FROM products ORDER BY id ASC');
    const products = productsRes.rows.map(row => ({
      Id: row.id,
      Name: row.name,
      Price: parseFloat(row.price),
      Unit: row.unit,
      Description: row.description,
      ImageUrl: row.imageurl,
      RoastOptions: row.roastoptions,
      IsActive: row.isactive
    }));

    // 5. Get Blogs
    const blogsRes = await pool.query('SELECT * FROM blogs ORDER BY publishedat DESC');
    const blogs = blogsRes.rows.map(row => ({
      Id: row.id,
      Title: row.title,
      Slug: row.slug,
      Summary: row.summary,
      Content: row.content,
      ImageUrl: row.imageurl,
      PublishedAt: row.publishedat,
      IsVideo: row.isvideo,
      VideoUrl: row.videourl,
      IsActive: row.isactive
    }));

    // 5.5 Get Farm Videos
    const farmVideosRes = await pool.query('SELECT * FROM farm_videos ORDER BY createdat DESC');
    const farmVideos = farmVideosRes.rows.map(row => ({
      Id: row.id,
      Title: row.title,
      Description: row.description,
      VideoUrl: row.videourl,
      ThumbnailUrl: row.thumbnailurl,
      CreatedAt: row.createdat,
      IsActive: row.isactive
    }));

    // 6. Get Settings
    const settingsRes = await pool.query('SELECT settingkey, settingvalue, description FROM settings');
    const settings = settingsRes.rows.map(row => ({
      SettingKey: row.settingkey,
      SettingValue: row.settingvalue,
      Description: row.description
    }));

    res.json({
      orders,
      orderItems,
      designs,
      products,
      blogs,
      farmVideos,
      settings
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 6. Submit Checkout Order (Transaction)
app.post('/api/checkout', async (req, res) => {
  const { customerName, customerPhone, customerEmail, shippingAddress, totalAmount, items } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Insert Order
    const orderQuery = `
      INSERT INTO orders (customername, customeremail, customerphone, shippingaddress, totalamount) 
      VALUES ($1, $2, $3, $4, $5) 
      RETURNING id
    `;
    const orderResult = await client.query(orderQuery, [customerName, customerEmail, customerPhone, shippingAddress, totalAmount]);
    const orderId = orderResult.rows[0].id;
    const orderCode = `PV-${orderId + 1000}`;
    
    // Insert Order Items
    const itemQuery = `
      INSERT INTO orderitems (orderid, productid, roastlevel, quantity, price) 
      VALUES ($1, $2, $3, $4, $5)
    `;
    let itemsListHtml = '';
    for (const item of items) {
      await client.query(itemQuery, [orderId, item.id, item.roastLevel || null, item.quantity, item.price]);
      itemsListHtml += `<li>${item.name} (x${item.quantity}) - ${item.price.toLocaleString('vi-VN')}đ</li>`;
    }
    
    await client.query('COMMIT');

    // Send Confirmation Email
    if (customerEmail && emailSenderConfigured()) {
      const mailOptions = {
        to: customerEmail,
        subject: `Xác nhận đơn hàng ${orderCode} từ Durapure`,
        html: `
          <h3>Cảm ơn ${customerName} đã đặt hàng tại Durapure!</h3>
          <p>Mã đơn hàng của bạn là: <strong style="color: #634A36; font-size: 16px;">${orderCode}</strong></p>
          <p><strong>Danh sách sản phẩm:</strong></p>
          <ul>
            ${itemsListHtml}
          </ul>
          <p><strong>Tổng thanh toán:</strong> <span style="color: #d35400; font-size: 18px; font-weight: bold;">${totalAmount.toLocaleString('vi-VN')}đ</span></p>
          <p><strong>Địa chỉ nhận hàng:</strong> ${shippingAddress}</p>
          <hr/>
          <h4>HƯỚNG DẪN THANH TOÁN</h4>
          <p>Để hoàn tất đơn hàng, bạn vui lòng dùng ứng dụng ngân hàng quét mã QR dưới đây hoặc chuyển khoản số tiền <strong>${totalAmount.toLocaleString('vi-VN')}đ</strong> vào tài khoản sau:</p>
          <ul>
            <li>Ngân hàng: <strong>VietinBank</strong></li>
            <li>Chủ tài khoản: <strong>DO HUU MINH TOAN</strong></li>
            <li>Số tài khoản: <strong>103879522106</strong></li>
            <li>Nội dung chuyển khoản: <strong>${orderCode}</strong></li>
          </ul>
          <p><em>(Quét mã QR dưới đây để tự động điền số tiền và nội dung chuyển khoản)</em></p>
          <img src="https://img.vietqr.io/image/970415-103879522106-V5TjV6h.jpg?amount=${totalAmount}&addInfo=${orderCode}&accountName=DO%20HUU%20MINH%20TOAN" alt="Mã QR Thanh Toán" width="300" style="margin-top: 10px; border: 1px solid #ccc; border-radius: 8px;"/>
          <p style="margin-top: 20px;">Chúng tôi sẽ liên hệ lại với bạn ngay sau khi nhận được thanh toán.</p>
        `
      };
      
      gmailMailer.send(mailOptions).catch(error => console.error('Order email failed:', error.message));
    }

    res.json({ success: true, orderId: orderCode });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

// 7. Submit Packaging Custom Design
app.post('/api/designs', async (req, res) => {
  const { customerName, customerPhone, customerEmail, description, designFileUrl, designFileName, designFileBase64 } = req.body;
  try {
    let finalFileUrl = designFileUrl;
    
    // Handle local storage upload if file base64 is provided
    if (designFileName && designFileBase64) {
      finalFileUrl = saveBase64File(designFileName, designFileBase64, req);
    }
    
    const query = `
      INSERT INTO customdesigns (customername, customeremail, customerphone, description, designfileurl) 
      VALUES ($1, $2, $3, $4, $5)
    `;
    await pool.query(query, [customerName, customerEmail, customerPhone, description, finalFileUrl || '']);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==========================================
// ADMIN CRUD API ROUTES
// ==========================================

// Update Order Status
app.post('/api/admin/orders/status', async (req, res) => {
  const { id, status } = req.body;
  try {
    await pool.query('UPDATE orders SET status = $1 WHERE id = $2', [status, id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Delete Order
app.post('/api/admin/orders/delete', async (req, res) => {
  const { id } = req.body;
  try {
    await pool.query('DELETE FROM orders WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update Packaging Design Request Status
app.post('/api/admin/designs/status', async (req, res) => {
  const { id, status } = req.body;
  try {
    await pool.query('UPDATE customdesigns SET status = $1 WHERE id = $2', [status, id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Delete Packaging Design Request
app.post('/api/admin/designs/delete', async (req, res) => {
  const { id } = req.body;
  try {
    await pool.query('DELETE FROM customdesigns WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Create or Save Product
app.post('/api/admin/products/save', async (req, res) => {
  const { id, name, price, unit, description, imageUrl, roastOptions, isActive, imgFileName, imgFileBase64 } = req.body;
  try {
    let finalImageUrl = imageUrl;
    
    // Save image if uploaded
    if (imgFileName && imgFileBase64) {
      finalImageUrl = saveBase64File(imgFileName, imgFileBase64, req);
    }
    if (!finalImageUrl) {
      finalImageUrl = 'https://images.unsplash.com/photo-1497935586351-b67a49e012bf?q=80&w=800';
    }

    if (id) {
      // UPDATE
      const query = `
        UPDATE products 
        SET name = $1, price = $2, unit = $3, description = $4, imageurl = $5, roastoptions = $6, isactive = $7
        WHERE id = $8
      `;
      await pool.query(query, [name, price, unit, description, finalImageUrl, roastOptions, isActive !== false, id]);
    } else {
      // INSERT
      const query = `
        INSERT INTO products (name, price, unit, description, imageurl, roastoptions, isactive) 
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `;
      await pool.query(query, [name, price, unit, description, finalImageUrl, roastOptions, isActive !== false]);
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Delete Product
app.post('/api/admin/products/delete', async (req, res) => {
  const { id } = req.body;
  try {
    // Check if product has orders
    const checkRes = await pool.query('SELECT COUNT(*) FROM orderitems WHERE productid = $1', [id]);
    const hasOrders = parseInt(checkRes.rows[0].count, 10) > 0;
    
    if (hasOrders) {
      // Soft delete: deactivate the product
      await pool.query('UPDATE products SET isactive = false WHERE id = $1', [id]);
      res.json({ success: true, message: 'Sản phẩm đã có đơn hàng nên hệ thống chuyển thành ngưng hoạt động (Ẩn khỏi cửa hàng).' });
    } else {
      // Hard delete: remove completely
      await pool.query('DELETE FROM products WHERE id = $1', [id]);
      res.json({ success: true });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Create or Save Blog
app.post('/api/admin/blogs/save', async (req, res) => {
  const { id, title, slug, summary, content, imageUrl, isVideo, videoUrl, isActive, imgFileName, imgFileBase64, vidFileName, vidFileBase64 } = req.body;
  try {
    let finalImageUrl = imageUrl;
    let finalVideoUrl = videoUrl;

    if (imgFileName && imgFileBase64) {
      finalImageUrl = saveBase64File(imgFileName, imgFileBase64, req);
    }
    if (!finalImageUrl) {
      finalImageUrl = 'https://images.unsplash.com/photo-1495474472287-4d71bcdd2085?q=80&w=800';
    }

    if (isVideo && vidFileName && vidFileBase64) {
      finalVideoUrl = saveBase64File(vidFileName, vidFileBase64, req);
    }

    if (id) {
      // UPDATE
      const query = `
        UPDATE blogs 
        SET title = $1, slug = $2, summary = $3, content = $4, imageurl = $5, isvideo = $6, videourl = $7, isactive = $8
        WHERE id = $9
      `;
      await pool.query(query, [title, slug, summary, content, finalImageUrl, isVideo === true, finalVideoUrl, isActive !== false, id]);
    } else {
      // INSERT
      const query = `
        INSERT INTO blogs (title, slug, summary, content, imageurl, isvideo, videourl, isactive, publishedat) 
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
      `;
      await pool.query(query, [title, slug, summary, content, finalImageUrl, isVideo === true, finalVideoUrl, isActive !== false]);
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Delete Blog
app.post('/api/admin/blogs/delete', async (req, res) => {
  const { id } = req.body;
  try {
    await pool.query('DELETE FROM blogs WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Create or Save Farm Video
app.post('/api/admin/farm-videos/save', async (req, res) => {
  const { id, title, description, videoUrl, thumbnailUrl, isActive, vidFileName, vidFileBase64, imgFileName, imgFileBase64 } = req.body;
  try {
    let finalVideoUrl = videoUrl;
    let finalThumbnailUrl = thumbnailUrl;

    if (vidFileName && vidFileBase64) {
      finalVideoUrl = saveBase64File(vidFileName, vidFileBase64, req);
    }
    if (imgFileName && imgFileBase64) {
      finalThumbnailUrl = saveBase64File(imgFileName, imgFileBase64, req);
    }

    if (id) {
      const query = `
        UPDATE farm_videos 
        SET title = $1, description = $2, videourl = $3, thumbnailurl = $4, isactive = $5
        WHERE id = $6
      `;
      await pool.query(query, [title, description, finalVideoUrl, finalThumbnailUrl, isActive !== false, id]);
    } else {
      const query = `
        INSERT INTO farm_videos (title, description, videourl, thumbnailurl, isactive) 
        VALUES ($1, $2, $3, $4, $5)
      `;
      await pool.query(query, [title, description, finalVideoUrl, finalThumbnailUrl, isActive !== false]);
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Delete Farm Video
app.post('/api/admin/farm-videos/delete', async (req, res) => {
  const { id } = req.body;
  try {
    await pool.query('DELETE FROM farm_videos WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Save All System Settings
app.post('/api/admin/settings/save', async (req, res) => {
  const { settings } = req.body; // Array of { SettingKey, SettingValue }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const query = 'UPDATE settings SET settingvalue = $1 WHERE settingkey = $2';
    
    for (const key of Object.keys(settings)) {
      await client.query(query, [settings[key], key]);
    }
    
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
});

// Start the HTTP server after optional cloud database initialization.
async function startServer() {
  if (process.env.AUTO_INIT_DATABASE === 'true') {
    const { initializeDatabase } = require('./setup_db');
    await initializeDatabase();
  }

  await ensureCustomersSchema(pool);

  app.listen(PORT, () => {
    console.log(`Durapure API server running on port ${PORT}`);
  });
}

startServer().catch(err => {
  console.error('Durapure failed to start:', err);
  process.exit(1);
});
