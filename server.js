
require('dotenv').config();

const express = require('express');
const mysql = require('mysql2/promise');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Razorpay = require('razorpay');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === 'production';
const SESSION_COOKIE_NAME = 'shopmart.sid';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const sessionSecret = process.env.SESSION_SECRET;

const PLACEHOLDER_SECRETS = new Set([
    'replace-this-session-secret',
    'replace-with-a-long-random-secret'
]);

if (!sessionSecret || sessionSecret.trim().length < 32 || PLACEHOLDER_SECRETS.has(sessionSecret.trim())) {
    console.error('Startup failed: SESSION_SECRET must be configured with a strong secret (at least 32 characters).');
    process.exit(1);
}

const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const adminPassword = String(process.env.ADMIN_PASSWORD || '');

const DEFAULT_ADMIN_EMAILS = new Set([
    'admin@shopmart.local'
]);
const WEAK_OR_PLACEHOLDER_ADMIN_PASSWORDS = new Set([
    'admin@123',
    'changethisadminpassword123!',
    'password',
    'password123',
    'admin123456',
    '123456789012'
]);

function isWeakProductionAdminCredentials(email, password) {
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || DEFAULT_ADMIN_EMAILS.has(email)) {
        return true;
    }
    const trimmedPassword = password.trim();
    if (trimmedPassword.length < 12) {
        return true;
    }
    if (WEAK_OR_PLACEHOLDER_ADMIN_PASSWORDS.has(trimmedPassword.toLowerCase())) {
        return true;
    }
    return !(/[A-Za-z]/.test(trimmedPassword) && /\d/.test(trimmedPassword));
}

if (isProduction && isWeakProductionAdminCredentials(adminEmail, adminPassword)) {
    console.error(
        'Startup failed: In production, ADMIN_EMAIL and ADMIN_PASSWORD must be configured with non-default values (ADMIN_PASSWORD must be at least 12 characters and include letters and numbers).'
    );
    process.exit(1);
}

const razorpayKeyId = String(process.env.RAZORPAY_KEY_ID || '').trim();
const razorpayKeySecret = String(process.env.RAZORPAY_KEY_SECRET || '').trim();
const razorpayWebhookSecret = String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();

const PLACEHOLDER_RAZORPAY = new Set([
    'rzp_test_replace_with_key_id',
    'replace_with_razorpay_key_secret',
    'replace_with_razorpay_webhook_secret'
]);

const isRazorpayConfigured = Boolean(
    razorpayKeyId &&
    razorpayKeySecret &&
    !PLACEHOLDER_RAZORPAY.has(razorpayKeyId) &&
    !PLACEHOLDER_RAZORPAY.has(razorpayKeySecret)
);

const isWebhookConfigured = Boolean(
    razorpayWebhookSecret &&
    !PLACEHOLDER_RAZORPAY.has(razorpayWebhookSecret)
);

const razorpayClient = isRazorpayConfigured
    ? new Razorpay({ key_id: razorpayKeyId, key_secret: razorpayKeySecret })
    : null;

const dbHost = String(process.env.DB_HOST || 'localhost').trim();
const allowPublicKeyRetrieval =
    process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true' ||
    dbHost.toLowerCase().endsWith('.railway.internal');

const pool = mysql.createPool({
    host: dbHost,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'shopmart',
    allowPublicKeyRetrieval,
    waitForConnections: true,
    connectionLimit: 10,
    decimalNumbers: true
});

const sessionStore = new MySQLStore({
    createDatabaseTable: true,
    clearExpired: true,
    checkExpirationInterval: 15 * 60 * 1000,
    expiration: SESSION_TTL_MS
}, pool);

// Attach readiness listener immediately so early init rejections are captured cleanly.
const sessionStoreReady = sessionStore.onReady();
sessionStoreReady.catch(() => {});

if (isProduction) {
    app.set('trust proxy', 1);
}

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", 'https://checkout.razorpay.com'],
            scriptSrcAttr: ["'unsafe-inline'"],
            styleSrc: [
                "'self'",
                "'unsafe-inline'",
                'https://fonts.googleapis.com',
                'https://cdnjs.cloudflare.com'
            ],
            fontSrc: [
                "'self'",
                'https://fonts.gstatic.com',
                'https://cdnjs.cloudflare.com'
            ],
            imgSrc: ["'self'", 'data:', 'https:'],
            frameSrc: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
            connectSrc: ["'self'", 'https://api.razorpay.com', 'https://lumberjack.razorpay.com'],
            objectSrc: ["'none'"],
            frameAncestors: ["'none'"],
            upgradeInsecureRequests: isProduction ? [] : null
        }
    },
    hsts: isProduction ? undefined : false,
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));

app.get('/health', (req, res) => {
    res.status(200).json({ ok: true, status: 'ok' });
});

const createAuthLimiter = (limit, message, skipSuccessfulRequests = true) => rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    skipSuccessfulRequests,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { message }
});

const customerRegisterLimiter = createAuthLimiter(
    10,
    'Too many account registration attempts. Please try again in 15 minutes.',
    false
);
const customerLoginLimiter = createAuthLimiter(
    10,
    'Too many sign-in attempts. Please try again in 15 minutes.'
);
const adminLoginLimiter = createAuthLimiter(
    5,
    'Too many administrator sign-in attempts. Please try again in 15 minutes.'
);
const paymentCreateLimiter = createAuthLimiter(
    20,
    'Too many payment attempts. Please try again shortly.',
    false
);
const paymentVerifyLimiter = createAuthLimiter(
    30,
    'Too many payment verification attempts. Please try again shortly.',
    false
);

// Raw body must precede express.json() so Razorpay webhook HMAC is verified over exact raw bytes.
app.post(
    '/api/payments/razorpay/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    (req, res, next) => Promise.resolve(handleRazorpayWebhook(req, res, next)).catch(next)
);

app.use(express.json({ limit: '1mb' }));

const sessionCookieOptions = {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
    path: '/'
};

app.use(session({
    name: SESSION_COOKIE_NAME,
    secret: sessionSecret,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
        ...sessionCookieOptions,
        maxAge: SESSION_TTL_MS
    }
}));

app.use(express.static(path.join(__dirname, 'public')));

const asyncRoute = fn =>
    (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const httpError = (status, message) =>
    Object.assign(new Error(message), { status, expose: true });

const roundMoney = value => Math.round(Number(value) * 100) / 100;

const ALLOWED_PAYMENT_METHODS = new Set([
    'Cash on Delivery',
    'Online Payment (Razorpay)',
    'UPI (Google Pay / PhonePe)',
    'Credit / Debit Card',
    'Net Banking',
    'Online Payment'
]);

const ALLOWED_ORDER_STATUSES = [
    'Pending',
    'Processing',
    'Shipped',
    'Delivered',
    'Cancelled'
];

const FULFILMENT_ORDER = [
    'Pending',
    'Processing',
    'Shipped',
    'Delivered'
];

function timingSafeEqualHex(expectedHex, receivedHex) {
    if (typeof expectedHex !== 'string' || typeof receivedHex !== 'string') {
        return false;
    }
    const exp = expectedHex.trim();
    const rec = receivedHex.trim();
    if (!exp || exp.length !== rec.length || exp.length % 2 !== 0) {
        return false;
    }
    if (!/^[0-9a-f]+$/i.test(exp) || !/^[0-9a-f]+$/i.test(rec)) {
        return false;
    }
    const a = Buffer.from(exp, 'hex');
    const b = Buffer.from(rec, 'hex');
    return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function redactSensitiveText(text) {
    return String(text || '')
        .replace(/rzp_(?:test|live)_[A-Za-z0-9]+/g, '[REDACTED_RZP_KEY]')
        .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, '$1 [REDACTED_AUTH]')
        .replace(/(key_secret|webhook_secret|razorpay_signature|password)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
        .slice(0, 500);
}

function sanitizeErrorForLog(err) {
    if (!err || typeof err !== 'object') {
        return { message: redactSensitiveText(err) };
    }
    const summary = {
        name: err.name || 'Error',
        message: redactSensitiveText(err.message || err.error?.description || 'Unknown error')
    };
    if (err.code) summary.code = String(err.code);
    if (err.errno !== undefined) summary.errno = err.errno;
    if (err.sqlState) summary.sqlState = String(err.sqlState);
    if (err.statusCode) summary.statusCode = Number(err.statusCode);
    if (err.error && typeof err.error === 'object') {
        summary.razorpayError = {
            code: err.error.code ? String(err.error.code) : undefined,
            description: err.error.description ? redactSensitiveText(err.error.description) : undefined,
            reason: err.error.reason ? String(err.error.reason) : undefined,
            source: err.error.source ? String(err.error.source) : undefined,
            step: err.error.step ? String(err.error.step) : undefined
        };
    }
    if (err.stack && !err.config && !err.request) {
        summary.stack = redactSensitiveText(err.stack);
    }
    return summary;
}

function validateCapturedPaymentRecord(rpPayment, expectedOrderId, expectedTotal) {
    if (!rpPayment || typeof rpPayment !== 'object') {
        return { valid: false, reason: 'Missing payment record from gateway.' };
    }
    if (!rpPayment.id || typeof rpPayment.id !== 'string') {
        return { valid: false, reason: 'Invalid payment ID from gateway.' };
    }
    if (rpPayment.order_id !== expectedOrderId) {
        return { valid: false, reason: 'Payment order ID mismatch.' };
    }
    if (String(rpPayment.currency || '').toUpperCase() !== 'INR') {
        return { valid: false, reason: 'Payment currency mismatch.' };
    }
    const expectedPaise = Math.round(Number(expectedTotal) * 100);
    const actualPaise = Number(rpPayment.amount);
    if (!Number.isInteger(actualPaise) || actualPaise !== expectedPaise) {
        return { valid: false, reason: 'Payment amount mismatch.' };
    }
    if (rpPayment.status !== 'captured') {
        return { valid: false, reason: `Payment status is ${rpPayment.status || 'unknown'}, not captured.` };
    }
    return { valid: true };
}

async function applyCapturedPaymentInTx(conn, order, { paymentId, signature = null }) {
    if (order.payment_status === 'Paid') {
        if (order.razorpay_payment_id && order.razorpay_payment_id !== paymentId) {
            const conflictNote = `Conflicting captured payment (${String(paymentId).slice(0, 64)}) requires refund investigation.`;
            await conn.execute(
                'UPDATE orders SET last_payment_error = ? WHERE id = ?',
                [conflictNote.slice(0, 255), order.id]
            );
            console.warn(`[PAYMENT CONFLICT] Order ${order.order_number} already paid (${order.razorpay_payment_id}); conflicting captured payment ${paymentId} flagged for investigation.`);
            return { outcome: 'conflict', conflictNote };
        }
        return { outcome: 'already_paid' };
    }

    if (order.status === 'Cancelled') {
        const refundNote = `Late captured payment (${String(paymentId).slice(0, 64)}) after cancellation; manual refund required.`;
        await conn.execute(
            `UPDATE orders
            SET payment_status = 'Refund Required',
                razorpay_payment_id = COALESCE(razorpay_payment_id, ?),
                paid_at = COALESCE(paid_at, NOW()),
                last_payment_error = ?
            WHERE id = ?`,
            [paymentId, refundNote.slice(0, 255), order.id]
        );
        console.error(`[CRITICAL PAYMENT MISMATCH] Order ${order.order_number} is Cancelled, but payment ${paymentId} was captured. Flagged as Refund Required.`);
        return { outcome: 'refund_required' };
    }

    await conn.execute(
        `UPDATE orders
        SET payment_status = 'Paid',
            status = 'Pending',
            razorpay_payment_id = ?,
            razorpay_signature = COALESCE(?, razorpay_signature),
            paid_at = COALESCE(paid_at, NOW()),
            last_payment_error = NULL
        WHERE id = ?`,
        [paymentId, signature, order.id]
    );

    order.payment_status = 'Paid';
    order.status = 'Pending';
    order.razorpay_payment_id = paymentId;
    return { outcome: 'paid' };
}

async function fetchOrderReceipt(db, orderRow) {
    const [items] = await db.execute(
        `SELECT product_name AS name, quantity, line_total AS lineTotal
        FROM order_items
        WHERE order_id = ?
        ORDER BY id`,
        [orderRow.id]
    );

    return {
        orderNumber: orderRow.order_number,
        createdAt: orderRow.created_at instanceof Date
            ? orderRow.created_at.toISOString()
            : orderRow.created_at,
        total: Number(orderRow.total),
        paymentMethod: orderRow.payment_method,
        paymentStatus: orderRow.payment_status,
        status: orderRow.status,
        items
    };
}

async function cancelOrderAndRestoreStock(conn, orderRow, nextPaymentStatus = null) {
    if (!orderRow.stock_restored) {
        const [orderItems] = await conn.execute(
            `SELECT product_id, quantity
            FROM order_items
            WHERE order_id = ? AND product_id IS NOT NULL
            ORDER BY product_id`,
            [orderRow.id]
        );

        for (const item of orderItems) {
            await conn.execute(
                'UPDATE products SET stock = stock + ? WHERE id = ?',
                [item.quantity, item.product_id]
            );
        }
    }

    if (nextPaymentStatus) {
        await conn.execute(
            'UPDATE orders SET status = ?, payment_status = ?, stock_restored = 1 WHERE id = ?',
            ['Cancelled', nextPaymentStatus, orderRow.id]
        );
    } else {
        await conn.execute(
            'UPDATE orders SET status = ?, stock_restored = 1 WHERE id = ?',
            ['Cancelled', orderRow.id]
        );
    }
}

// AUTHENTICATION MIDDLEWARE

const adminOnly = (req, res, next) => {
    if (req.session?.admin?.id) {
        return next();
    }
    if (req.session?.customer?.id) {
        return res.status(403).json({
            message: 'Administrator access required.'
        });
    }
    return res.status(401).json({
        message: 'Please sign in as administrator.'
    });
};

const customerOnly = (req, res, next) =>
    req.session?.customer?.id
        ? next()
        : res.status(401).json({
            message: 'Please sign in to your customer account.'
        });

// SESSION HELPERS

function saveSession(req) {
    return new Promise((resolve, reject) => {
        req.session.save(err => (err ? reject(err) : resolve()));
    });
}

async function startRoleSession(req, roleKey, roleData) {
    const preservedCustomer = roleKey === 'customer' ? null : req.session.customer;
    const preservedAdmin = roleKey === 'admin' ? null : req.session.admin;

    await new Promise((resolve, reject) => {
        req.session.regenerate(err =>
            err ? reject(err) : resolve()
        );
    });

    if (preservedCustomer) {
        req.session.customer = preservedCustomer;
    }
    if (preservedAdmin) {
        req.session.admin = preservedAdmin;
    }
    req.session[roleKey] = roleData;

    await saveSession(req);
}

async function endRoleSession(req, res, roleKey) {
    const otherRoleKey = roleKey === 'customer' ? 'admin' : 'customer';

    if (req.session[otherRoleKey]) {
        delete req.session[roleKey];
        await saveSession(req);
        return;
    }

    await new Promise((resolve, reject) => {
        req.session.destroy(err =>
            err
                ? reject(Object.assign(new Error('Could not sign out.'), { status: 500 }))
                : resolve()
        );
    });

    res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions);
}

// DATABASE INITIALIZATION

async function init() {
    await sessionStoreReady;

    const schema = fs.readFileSync(
        path.join(__dirname, 'schema.sql'),
        'utf8'
    );

    for (const statement of schema.split(';').map(s => s.trim()).filter(Boolean)) {
        await pool.query(statement);
    }

    const [orderColumns] = await pool.query(
        `SELECT COLUMN_NAME
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'`
    );
    const existingOrderCols = new Set(orderColumns.map(c => c.COLUMN_NAME));

    if (!existingOrderCols.has('idempotency_key')) {
        await pool.query(
            'ALTER TABLE orders ADD COLUMN idempotency_key VARCHAR(64) NULL UNIQUE'
        );
    }

    if (!existingOrderCols.has('stock_restored')) {
        await pool.query(
            'ALTER TABLE orders ADD COLUMN stock_restored TINYINT(1) NOT NULL DEFAULT 0'
        );
    }

    if (!existingOrderCols.has('payment_status')) {
        await pool.query(
            "ALTER TABLE orders ADD COLUMN payment_status VARCHAR(30) NOT NULL DEFAULT 'COD Pending'"
        );
    }

    if (!existingOrderCols.has('razorpay_order_id')) {
        await pool.query(
            'ALTER TABLE orders ADD COLUMN razorpay_order_id VARCHAR(64) NULL UNIQUE'
        );
    }

    if (!existingOrderCols.has('razorpay_payment_id')) {
        await pool.query(
            'ALTER TABLE orders ADD COLUMN razorpay_payment_id VARCHAR(64) NULL UNIQUE'
        );
    }

    if (!existingOrderCols.has('razorpay_signature')) {
        await pool.query(
            'ALTER TABLE orders ADD COLUMN razorpay_signature VARCHAR(128) NULL'
        );
    }

    if (!existingOrderCols.has('paid_at')) {
        await pool.query(
            'ALTER TABLE orders ADD COLUMN paid_at TIMESTAMP NULL'
        );
    }

    if (!existingOrderCols.has('last_payment_error')) {
        await pool.query(
            'ALTER TABLE orders ADD COLUMN last_payment_error VARCHAR(255) NULL'
        );
    }

    const [[{ count }]] = await pool.query(
        'SELECT COUNT(*) AS count FROM products'
    );

    if (!count) {
        const seed = JSON.parse(
            fs.readFileSync(
                path.join(__dirname, 'data/products.json'),
                'utf8'
            )
        );

        for (const p of seed) {
            await pool.execute(
                `INSERT INTO products
                (name, description, category, categories, price, rating,
                image, image_alt, badge, stock, active)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    p.name,
                    p.description,
                    p.category,
                    p.categories,
                    p.price,
                    p.rating,
                    p.image,
                    p.imageAlt,
                    p.badge,
                    p.stock,
                    p.active
                ]
            );
        }

        console.log(`Seeded ${seed.length} products.`);
    }

    const email = isProduction ? adminEmail : (adminEmail || 'admin@shopmart.local');
    const password = isProduction ? adminPassword : (adminPassword || 'Admin@123');

    const [admins] = await pool.execute(
        'SELECT id FROM admins WHERE email = ?',
        [email]
    );

    if (!admins.length) {
        const hash = await bcrypt.hash(password, 12);

        await pool.execute(
            'INSERT INTO admins (email, password_hash) VALUES (?, ?)',
            [email, hash]
        );

        console.log(`Initial admin created: ${email}`);
    }
}

// CUSTOMER REGISTRATION

app.post('/api/customer/register', customerRegisterLimiter, asyncRoute(async (req, res) => {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const phone = String(req.body.phone || '').trim();
    const password = String(req.body.password || '');

    if (!name || !email || !password) {
        return res.status(400).json({
            message: 'Please complete all required fields.'
        });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({
            message: 'Enter a valid email address.'
        });
    }

    if (password.length < 8) {
        return res.status(400).json({
            message: 'Password must contain at least 8 characters.'
        });
    }

    if (phone && !/^\d{10}$/.test(phone)) {
        return res.status(400).json({
            message: 'Enter a valid 10-digit phone number.'
        });
    }

    const hash = await bcrypt.hash(password, 12);

    try {
        const [result] = await pool.execute(
            `INSERT INTO customers
            (name, email, phone, password_hash)
            VALUES (?, ?, ?, ?)`,
            [name, email, phone, hash]
        );

        const customer = {
            id: result.insertId,
            name,
            email,
            phone
        };

        await startRoleSession(req, 'customer', customer);

        res.status(201).json({
            message: 'Account created successfully.',
            customer
        });

    } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({
                message: 'An account with this email already exists.'
            });
        }

        throw e;
    }
}));

// CUSTOMER LOGIN

app.post('/api/customer/login', customerLoginLimiter, asyncRoute(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    const [rows] = await pool.execute(
        `SELECT id, name, email, phone, password_hash
        FROM customers WHERE email = ?`,
        [email]
    );

    if (!rows.length || !await bcrypt.compare(password, rows[0].password_hash)) {
        return res.status(401).json({
            message: 'Incorrect email or password.'
        });
    }

    const c = rows[0];

    const customer = {
        id: c.id,
        name: c.name,
        email: c.email,
        phone: c.phone
    };

    await startRoleSession(req, 'customer', customer);

    res.json({
        message: 'Login successful.',
        customer
    });
}));

// CHECK CUSTOMER LOGIN STATUS

app.get('/api/customer/me', customerOnly, (req, res) => {
    res.json({
        customer: req.session.customer
    });
});

// UPDATE CUSTOMER PROFILE

app.put('/api/customer/me', customerOnly, asyncRoute(async (req, res) => {
    const name = String(req.body.name || '').trim();
    const phone = String(req.body.phone || '').trim();

    if (!name) {
        return res.status(400).json({
            message: 'Name is required.'
        });
    }

    if (phone && !/^\d{10}$/.test(phone)) {
        return res.status(400).json({
            message: 'Enter a valid 10-digit phone number.'
        });
    }

    await pool.execute(
        'UPDATE customers SET name = ?, phone = ? WHERE id = ?',
        [name, phone, req.session.customer.id]
    );

    req.session.customer.name = name;
    req.session.customer.phone = phone;
    await saveSession(req);

    res.json({
        message: 'Account updated successfully.',
        customer: req.session.customer
    });
}));

// CUSTOMER LOGOUT

app.post('/api/customer/logout', customerOnly, asyncRoute(async (req, res) => {
    await endRoleSession(req, res, 'customer');

    res.json({
        message: 'Signed out successfully.'
    });
}));

// GET PRODUCTS

app.get('/api/products', asyncRoute(async (req, res) => {
    const [rows] = await pool.query(
        `SELECT id, name, description, category, categories, price,
        rating, image, image_alt AS imageAlt, badge, stock, active
        FROM products
        WHERE active = 1
        ORDER BY id`
    );

    res.json(rows);
}));

// SHARED ORDER CREATION & PAYMENT CONFIG

function parseValidatedOrderPayload(req) {
    const customer = req.session.customer;
    const {
        customerName: guestName,
        email: guestEmail,
        phone: checkoutPhone,
        address: rawAddress,
        paymentMethod: rawPaymentMethod,
        couponCode: rawCouponCode,
        idempotencyKey: rawIdempotencyKey,
        items
    } = req.body || {};

    const customerName = String(customer ? customer.name : guestName || '').trim();
    const email = String(customer ? customer.email : guestEmail || '').trim().toLowerCase();
    const phone = String(checkoutPhone || customer?.phone || '').trim();
    const address = String(rawAddress || '').trim();
    const paymentMethod = String(rawPaymentMethod || '').trim();
    const couponCode = String(rawCouponCode || '').trim().toUpperCase();
    const idempotencyKey = rawIdempotencyKey === undefined || rawIdempotencyKey === null
        ? null
        : String(rawIdempotencyKey).trim() || null;

    if (
        !customerName ||
        !email ||
        !phone ||
        !address ||
        !paymentMethod ||
        !Array.isArray(items) ||
        !items.length
    ) {
        throw httpError(400, 'Please complete all checkout fields and add at least one item.');
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw httpError(400, 'Enter a valid email address.');
    }

    if (!/^\d{10}$/.test(phone)) {
        throw httpError(400, 'Enter a valid 10-digit phone number.');
    }

    if (!ALLOWED_PAYMENT_METHODS.has(paymentMethod)) {
        throw httpError(400, 'Please select a valid payment method.');
    }

    if (idempotencyKey && idempotencyKey.length > 64) {
        throw httpError(400, 'Invalid order submission key.');
    }

    // Consolidate duplicate product IDs and sort ascending to prevent intra-cart overselling and lock deadlocks.
    const consolidated = new Map();
    for (const item of items) {
        const productId = Number(item?.productId);
        const qty = Number(item?.quantity);

        if (!Number.isInteger(productId) || productId < 1) {
            throw httpError(400, 'Invalid product selection.');
        }

        if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
            throw httpError(400, 'Invalid item quantity.');
        }

        const nextQty = (consolidated.get(productId) || 0) + qty;
        if (nextQty > 99) {
            throw httpError(400, 'Invalid item quantity.');
        }
        consolidated.set(productId, nextQty);
    }

    return {
        customer,
        customerName,
        email,
        phone,
        address,
        paymentMethod,
        couponCode,
        idempotencyKey,
        orderedItems: [...consolidated.entries()].sort((a, b) => a[0] - b[0])
    };
}

async function resolveIdempotentOrder(db, idempotencyKey, customerId) {
    const [existingRows] = await db.execute(
        `SELECT id, customer_id, order_number, payment_method, payment_status,
        razorpay_order_id, status, created_at, total
        FROM orders WHERE idempotency_key = ?`,
        [idempotencyKey]
    );

    if (!existingRows.length) {
        return null;
    }

    const existing = existingRows[0];
    if (existing.customer_id !== null && existing.customer_id !== (customerId ?? null)) {
        throw httpError(409, 'This submission key cannot be reused.');
    }

    const receipt = await fetchOrderReceipt(db, existing);
    return { existing, receipt };
}

async function createOrderInTransaction(req, { initialStatus, initialPaymentStatus, createGatewayOrder }) {
    const parsed = parseValidatedOrderPayload(req);
    const {
        customer,
        customerName,
        email,
        phone,
        address,
        paymentMethod,
        couponCode,
        idempotencyKey,
        orderedItems
    } = parsed;

    const conn = await pool.getConnection();

    try {
        await conn.beginTransaction();

        if (idempotencyKey) {
            const found = await resolveIdempotentOrder(conn, idempotencyKey, customer?.id);
            if (found) {
                await conn.commit();
                return { duplicate: true, ...found };
            }
        }

        let subtotal = 0;
        const locked = [];

        for (const [productId, qty] of orderedItems) {
            const [rows] = await conn.execute(
                `SELECT id, name, price, image, stock, active
                FROM products WHERE id = ? FOR UPDATE`,
                [productId]
            );

            const p = rows[0];

            if (!p || !p.active) {
                throw httpError(409, 'A product in your bag is no longer available.');
            }

            if (p.stock < qty) {
                throw httpError(409, `${p.name}: only ${p.stock} item(s) remain in stock.`);
            }

            const lineTotal = roundMoney(Number(p.price) * qty);
            locked.push({
                ...p,
                price: roundMoney(p.price),
                quantity: qty,
                lineTotal
            });

            subtotal = roundMoney(subtotal + lineTotal);
        }

        const discount = couponCode === 'NEXTGEN20'
            ? Math.round(subtotal * 0.2)
            : 0;

        const total = roundMoney(subtotal - discount);
        const orderNumber =
            'SM' +
            Date.now().toString().slice(-8) +
            crypto.randomBytes(3).toString('hex').toUpperCase();

        const razorpayOrder = createGatewayOrder
            ? await createGatewayOrder({ orderNumber, total })
            : null;

        const [orderResult] = await conn.execute(
            `INSERT INTO orders
            (customer_id, order_number, customer_name, email, phone,
            address, payment_method, subtotal, discount, total, status,
            payment_status, razorpay_order_id, idempotency_key)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                customer ? customer.id : null,
                orderNumber,
                customerName,
                email,
                phone,
                address,
                paymentMethod,
                subtotal,
                discount,
                total,
                initialStatus,
                initialPaymentStatus,
                razorpayOrder ? razorpayOrder.id : null,
                idempotencyKey
            ]
        );

        for (const item of locked) {
            await conn.execute(
                `INSERT INTO order_items
                (order_id, product_id, product_name, unit_price,
                quantity, line_total)
                VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    orderResult.insertId,
                    item.id,
                    item.name,
                    item.price,
                    item.quantity,
                    item.lineTotal
                ]
            );

            const [stockUpdate] = await conn.execute(
                'UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?',
                [item.quantity, item.id, item.quantity]
            );

            if (stockUpdate.affectedRows !== 1) {
                throw httpError(409, `${item.name}: stock changed during checkout. Please try again.`);
            }
        }

        await conn.commit();

        return {
            duplicate: false,
            razorpayOrder,
            receipt: {
                orderNumber,
                createdAt: new Date().toISOString(),
                total,
                paymentMethod,
                paymentStatus: initialPaymentStatus,
                status: initialStatus,
                items: locked.map(x => ({
                    name: x.name,
                    quantity: x.quantity,
                    lineTotal: x.lineTotal
                }))
            }
        };
    } catch (e) {
        await conn.rollback();

        if (e.code === 'ER_DUP_ENTRY' && idempotencyKey) {
            const found = await resolveIdempotentOrder(pool, idempotencyKey, customer?.id);
            if (found) {
                return { duplicate: true, ...found };
            }
        }

        throw e;
    } finally {
        conn.release();
    }
}

app.get('/api/payments/config', (req, res) => {
    res.json({
        razorpayEnabled: isRazorpayConfigured,
        keyId: isRazorpayConfigured ? razorpayKeyId : null
    });
});

// PLACE CASH ON DELIVERY ORDER - GUEST OR LOGGED-IN CUSTOMER

app.post('/api/orders', asyncRoute(async (req, res) => {
    const requestedMethod = String(req.body?.paymentMethod || '').trim();
    if (requestedMethod && requestedMethod !== 'Cash on Delivery') {
        if (ALLOWED_PAYMENT_METHODS.has(requestedMethod)) {
            return res.status(400).json({
                message: 'Online payments must be completed through Razorpay checkout.'
            });
        }
        return res.status(400).json({
            message: 'Please select a valid payment method.'
        });
    }

    const result = await createOrderInTransaction(req, {
        initialStatus: 'Pending',
        initialPaymentStatus: 'COD Pending'
    });

    if (result.duplicate) {
        return res.status(200).json({
            order: result.receipt,
            duplicate: true
        });
    }

    res.status(201).json({
        order: result.receipt
    });
}));

// CREATE RAZORPAY ORDER + RESERVE STOCK

app.post('/api/payments/razorpay/create-order', paymentCreateLimiter, asyncRoute(async (req, res) => {
    if (!razorpayClient) {
        return res.status(503).json({
            message: 'Online payments are currently unavailable. Please use Cash on Delivery.'
        });
    }

    const requestedMethod = String(req.body?.paymentMethod || '').trim();
    if (requestedMethod === 'Cash on Delivery') {
        return res.status(400).json({
            message: 'Cash on Delivery orders should be placed directly without Razorpay.'
        });
    }

    const result = await createOrderInTransaction(req, {
        initialStatus: 'Payment Pending',
        initialPaymentStatus: 'Pending',
        createGatewayOrder: async ({ orderNumber, total }) => {
            const amountPaise = Math.round(total * 100);
            if (!Number.isInteger(amountPaise) || amountPaise < 100) {
                throw httpError(400, 'Order total must be at least ₹1 for online payment.');
            }
            return razorpayClient.orders.create({
                amount: amountPaise,
                currency: 'INR',
                receipt: orderNumber,
                notes: { shopmartOrderNumber: orderNumber }
            });
        }
    });

    if (result.duplicate) {
        const existing = result.existing;
        if (existing.payment_status === 'Paid') {
            return res.status(200).json({
                alreadyPaid: true,
                order: result.receipt,
                duplicate: true
            });
        }
        if (existing.status === 'Cancelled') {
            throw httpError(409, 'This payment attempt was cancelled. Please place a new order.');
        }
        return res.status(200).json({
            keyId: razorpayKeyId,
            razorpayOrderId: existing.razorpay_order_id,
            amount: Math.round(Number(existing.total) * 100),
            currency: 'INR',
            order: result.receipt,
            duplicate: true
        });
    }

    res.status(201).json({
        keyId: razorpayKeyId,
        razorpayOrderId: result.razorpayOrder.id,
        amount: result.razorpayOrder.amount,
        currency: result.razorpayOrder.currency || 'INR',
        order: result.receipt
    });
}));

// VERIFY RAZORPAY PAYMENT SIGNATURE & GATEWAY RECORD

app.post('/api/payments/razorpay/verify', paymentVerifyLimiter, asyncRoute(async (req, res) => {
    if (!razorpayClient) {
        return res.status(503).json({
            message: 'Online payments are currently unavailable.'
        });
    }

    const razorpayOrderId = String(req.body?.razorpay_order_id || '').trim();
    const razorpayPaymentId = String(req.body?.razorpay_payment_id || '').trim();
    const razorpaySignature = String(req.body?.razorpay_signature || '').trim();

    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
        return res.status(400).json({
            message: 'Incomplete payment verification details.'
        });
    }

    const expectedSignature = crypto
        .createHmac('sha256', razorpayKeySecret)
        .update(`${razorpayOrderId}|${razorpayPaymentId}`)
        .digest('hex');

    if (!timingSafeEqualHex(expectedSignature, razorpaySignature)) {
        return res.status(400).json({
            message: 'Payment signature verification failed.'
        });
    }

    let rpPayment;
    try {
        rpPayment = await razorpayClient.payments.fetch(razorpayPaymentId);
    } catch (err) {
        console.error('[Razorpay Verify Fetch Error]', sanitizeErrorForLog(err));
        throw httpError(502, 'Could not verify payment with Razorpay. Please try again shortly.');
    }

    const conn = await pool.getConnection();

    try {
        await conn.beginTransaction();

        const [orderRows] = await conn.execute(
            `SELECT id, order_number, payment_method, payment_status,
            razorpay_payment_id, status, created_at, total
            FROM orders WHERE razorpay_order_id = ? FOR UPDATE`,
            [razorpayOrderId]
        );

        const order = orderRows[0];
        if (!order) {
            throw httpError(404, 'Order not found for this payment.');
        }

        const validation = validateCapturedPaymentRecord(rpPayment, razorpayOrderId, order.total);
        if (!validation.valid) {
            throw httpError(409, validation.reason);
        }

        const result = await applyCapturedPaymentInTx(conn, order, {
            paymentId: rpPayment.id,
            signature: razorpaySignature
        });

        if (result.outcome === 'conflict') {
            await conn.commit();
            return res.status(409).json({
                message: 'This order has already been paid with another transaction.'
            });
        }

        if (result.outcome === 'refund_required') {
            await conn.commit();
            return res.status(409).json({
                message: 'This order was cancelled before payment verification completed. Your payment has been flagged for refund.'
            });
        }

        const receipt = await fetchOrderReceipt(conn, order);
        await conn.commit();

        res.json({
            order: receipt,
            ...(result.outcome === 'already_paid' ? { alreadyVerified: true } : {})
        });
    } catch (e) {
        await conn.rollback();
        if (e.code === 'ER_DUP_ENTRY') {
            console.warn('[PAYMENT DUPLICATE KEY]', sanitizeErrorForLog(e));
            throw httpError(409, 'This payment transaction has already been applied to another order.');
        }
        throw e;
    } finally {
        conn.release();
    }
}));

// CANCEL UNPAID RAZORPAY CHECKOUT & RESTORE RESERVED STOCK

app.post('/api/payments/razorpay/cancel', paymentVerifyLimiter, asyncRoute(async (req, res) => {
    const razorpayOrderId = String(req.body?.razorpayOrderId || '').trim();
    const orderNumber = String(req.body?.orderNumber || '').trim();
    const customerId = req.session.customer?.id ?? null;

    if (!razorpayOrderId || !orderNumber) {
        return res.status(400).json({
            message: 'Missing payment cancellation details.'
        });
    }

    const [preRows] = await pool.execute(
        `SELECT id, customer_id, order_number, payment_method, payment_status,
        razorpay_payment_id, status, stock_restored, created_at, total
        FROM orders
        WHERE razorpay_order_id = ? AND order_number = ?`,
        [razorpayOrderId, orderNumber]
    );

    const preOrder = preRows[0];
    if (!preOrder) {
        return res.status(404).json({ message: 'Order not found.' });
    }
    if (preOrder.customer_id !== null && preOrder.customer_id !== customerId) {
        return res.status(403).json({ message: 'You are not authorized to cancel this payment.' });
    }
    if (preOrder.payment_status === 'Paid') {
        const receipt = await fetchOrderReceipt(pool, preOrder);
        return res.status(409).json({
            message: 'Payment has already been completed for this order.',
            alreadyPaid: true,
            order: receipt
        });
    }
    if (preOrder.status === 'Cancelled') {
        return res.json({ message: 'Payment cancelled.' });
    }
    if (preOrder.status !== 'Payment Pending') {
        return res.status(409).json({ message: 'Only pending online payments can be cancelled here.' });
    }

    let capturedPayment = null;
    if (razorpayClient) {
        let rpPayments;
        try {
            rpPayments = await razorpayClient.orders.fetchPayments(razorpayOrderId);
        } catch (err) {
            console.error('[Razorpay Cancel FetchPayments Error]', sanitizeErrorForLog(err));
            throw httpError(503, 'Could not verify payment status with gateway. Please wait a moment and try again.');
        }

        const items = Array.isArray(rpPayments?.items) ? rpPayments.items : [];
        capturedPayment = items.find(
            p => validateCapturedPaymentRecord(p, razorpayOrderId, preOrder.total).valid
        ) || null;

        if (!capturedPayment) {
            const inProgress = items.find(
                p => p && p.order_id === razorpayOrderId && (p.status === 'authorized' || p.status === 'created')
            );
            if (inProgress) {
                throw httpError(409, 'Payment is currently being processed. Please wait a moment for confirmation.');
            }
        }
    }

    const conn = await pool.getConnection();

    try {
        await conn.beginTransaction();

        const [orderRows] = await conn.execute(
            `SELECT id, customer_id, order_number, payment_method, payment_status,
            razorpay_payment_id, status, stock_restored, created_at, total
            FROM orders
            WHERE razorpay_order_id = ? AND order_number = ?
            FOR UPDATE`,
            [razorpayOrderId, orderNumber]
        );

        const order = orderRows[0];
        if (!order) {
            throw httpError(404, 'Order not found.');
        }

        if (order.payment_status === 'Paid') {
            const receipt = await fetchOrderReceipt(conn, order);
            await conn.commit();
            return res.status(409).json({
                message: 'Payment has already been completed for this order.',
                alreadyPaid: true,
                order: receipt
            });
        }

        if (order.status === 'Cancelled') {
            await conn.commit();
            return res.json({ message: 'Payment cancelled.' });
        }

        if (order.status !== 'Payment Pending') {
            throw httpError(409, 'Only pending online payments can be cancelled here.');
        }

        if (capturedPayment) {
            const reconciled = await applyCapturedPaymentInTx(conn, order, {
                paymentId: capturedPayment.id,
                signature: null
            });
            const receipt = await fetchOrderReceipt(conn, order);
            await conn.commit();
            if (reconciled.outcome === 'conflict') {
                return res.status(409).json({
                    message: 'This order has already been paid with another transaction.'
                });
            }
            return res.status(409).json({
                message: 'Payment was already captured for this order.',
                alreadyPaid: true,
                order: receipt
            });
        }

        await cancelOrderAndRestoreStock(conn, order, 'Failed');
        await conn.commit();

        res.json({
            message: 'Payment cancelled and stock restored.'
        });
    } catch (e) {
        await conn.rollback();
        if (e.code === 'ER_DUP_ENTRY') {
            console.warn('[PAYMENT RECONCILE DUPLICATE KEY]', sanitizeErrorForLog(e));
            throw httpError(409, 'This payment transaction has already been applied to another order.');
        }
        throw e;
    } finally {
        conn.release();
    }
}));

// RAZORPAY WEBHOOK HANDLER (RAW BODY)

async function handleRazorpayWebhook(req, res) {
    if (!isWebhookConfigured) {
        return res.status(503).json({
            message: 'Razorpay webhook is not configured.'
        });
    }

    const signature = req.get('x-razorpay-signature');
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');

    if (!signature || !rawBody.length) {
        return res.status(400).json({
            message: 'Invalid webhook signature.'
        });
    }

    const expectedSignature = crypto
        .createHmac('sha256', razorpayWebhookSecret)
        .update(rawBody)
        .digest('hex');

    if (!timingSafeEqualHex(expectedSignature, signature)) {
        return res.status(400).json({
            message: 'Invalid webhook signature.'
        });
    }

    let payload;
    try {
        payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
        return res.status(400).json({
            message: 'Invalid webhook JSON payload.'
        });
    }

    const eventType = String(payload?.event || '').trim();
    const paymentEntity = payload?.payload?.payment?.entity || null;
    const orderEntity = payload?.payload?.order?.entity || null;
    const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id || null;
    const razorpayPaymentId = paymentEntity?.id || null;
    const eventId = String(
        req.get('x-razorpay-event-id') ||
        `${eventType}:${razorpayPaymentId || razorpayOrderId || crypto.createHash('sha256').update(rawBody).digest('hex')}`
    ).slice(0, 100);

    // Fast-path duplicate check before any external fetch
    const [fastDup] = await pool.execute(
        'SELECT event_id FROM payment_webhook_events WHERE event_id = ?',
        [eventId]
    );
    if (fastDup.length) {
        return res.json({ received: true, duplicate: true });
    }

    // For order.paid without an embedded payment entity, verify a captured payment from Razorpay API.
    let verifiedOrderPaidPayment = paymentEntity;
    if (eventType === 'order.paid' && !verifiedOrderPaidPayment && razorpayOrderId && razorpayClient) {
        try {
            const rpPayments = await razorpayClient.orders.fetchPayments(razorpayOrderId);
            const items = Array.isArray(rpPayments?.items) ? rpPayments.items : [];
            verifiedOrderPaidPayment = items.find(
                p => p && p.order_id === razorpayOrderId && p.status === 'captured'
            ) || null;
        } catch (err) {
            console.error('[Razorpay Webhook FetchPayments Error]', sanitizeErrorForLog(err));
            throw httpError(502, 'Could not verify order.paid payment record.');
        }
    }

    const conn = await pool.getConnection();

    try {
        await conn.beginTransaction();

        const [eventInsert] = await conn.execute(
            'INSERT IGNORE INTO payment_webhook_events (event_id, event_type, razorpay_order_id) VALUES (?, ?, ?)',
            [eventId, eventType || 'unknown', razorpayOrderId]
        );
        if (eventInsert.affectedRows === 0) {
            await conn.commit();
            return res.json({ received: true, duplicate: true });
        }

        if (razorpayOrderId && (eventType === 'payment.captured' || eventType === 'order.paid')) {
            const [orderRows] = await conn.execute(
                `SELECT id, order_number, total, status, payment_status, razorpay_payment_id
                FROM orders WHERE razorpay_order_id = ? FOR UPDATE`,
                [razorpayOrderId]
            );

            const order = orderRows[0];
            if (order) {
                const paymentRecord = eventType === 'order.paid' ? verifiedOrderPaidPayment : paymentEntity;
                const validation = validateCapturedPaymentRecord(paymentRecord, razorpayOrderId, order.total);

                if (validation.valid) {
                    await applyCapturedPaymentInTx(conn, order, {
                        paymentId: paymentRecord.id,
                        signature: null
                    });
                } else {
                    console.warn(`[WEBHOOK SKIPPED] ${eventType} for order ${order.order_number}: ${validation.reason}`);
                }
            }
        } else if (razorpayOrderId && eventType === 'payment.failed') {
            const [orderRows] = await conn.execute(
                `SELECT id, status, payment_status, stock_restored
                FROM orders WHERE razorpay_order_id = ? FOR UPDATE`,
                [razorpayOrderId]
            );

            const order = orderRows[0];
            if (order && order.status === 'Payment Pending' && order.payment_status !== 'Paid') {
                const code = paymentEntity?.error_code ? `[${String(paymentEntity.error_code).slice(0, 40)}] ` : '';
                const desc = String(paymentEntity?.error_description || 'Payment attempt failed.').trim();
                const errorNote = redactSensitiveText(`${code}${desc}`).slice(0, 255);

                await conn.execute(
                    `UPDATE orders
                    SET payment_status = 'Payment Failed',
                        last_payment_error = ?
                    WHERE id = ?`,
                    [errorNote, order.id]
                );
            }
        }

        await conn.commit();
        res.json({ received: true });
    } catch (e) {
        await conn.rollback();
        if (e.code === 'ER_DUP_ENTRY') {
            console.warn('[WEBHOOK PAYMENT DUPLICATE KEY]', sanitizeErrorForLog(e));
            throw httpError(409, 'Conflicting payment transaction ID.');
        }
        throw e;
    } finally {
        conn.release();
    }
}

// CUSTOMER ORDER HISTORY - ONLY OWN ORDERS

app.get('/api/my-orders', customerOnly, asyncRoute(async (req, res) => {
    const [orders] = await pool.execute(
        `SELECT * FROM orders
        WHERE customer_id = ?
        ORDER BY created_at DESC`,
        [req.session.customer.id]
    );

    const result = [];

    for (const o of orders) {
        const [items] = await pool.execute(
            `SELECT product_name AS name, quantity,
            unit_price AS price, line_total AS lineTotal
            FROM order_items WHERE order_id = ?`,
            [o.id]
        );

        result.push({
            orderNumber: o.order_number,
            createdAt: o.created_at,
            total: o.total,
            status: o.status,
            paymentMethod: o.payment_method,
            paymentStatus: o.payment_status,
            items
        });
    }

    res.json(result);
}));

// ADMIN LOGIN

app.post('/api/admin/login', adminLoginLimiter, asyncRoute(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    const [rows] = await pool.execute(
        'SELECT id, email, password_hash FROM admins WHERE email = ?',
        [email]
    );

    if (!rows.length || !await bcrypt.compare(password, rows[0].password_hash)) {
        return res.status(401).json({
            message: 'Incorrect email or password.'
        });
    }

    await startRoleSession(req, 'admin', {
        id: rows[0].id,
        email: rows[0].email
    });

    res.json({
        message: 'Signed in.'
    });
}));

// ADMIN SESSION CHECK

app.get('/api/admin/me', adminOnly, (req, res) => {
    res.json({
        admin: req.session.admin
    });
});

// ADMIN LOGOUT

app.post('/api/admin/logout', adminOnly, asyncRoute(async (req, res) => {
    await endRoleSession(req, res, 'admin');

    res.json({
        message: 'Signed out.'
    });
}));

// ADMIN PRODUCT MANAGEMENT

app.get('/api/admin/products', adminOnly, asyncRoute(async (req, res) => {
    const [rows] = await pool.query(
        `SELECT id, name, description, categories, price,
        rating, image, badge, stock, active
        FROM products ORDER BY id`
    );

    res.json(rows);
}));

function validateProduct(p) {
    if (
        !p.name ||
        !Number.isFinite(Number(p.price)) ||
        Number(p.price) < 0 ||
        !Number.isInteger(Number(p.stock)) ||
        Number(p.stock) < 0 ||
        !p.image ||
        !p.categories
    ) {
        throw httpError(
            400,
            'Enter a name, valid price, non-negative whole-number stock, category and image URL.'
        );
    }
}

// ADD PRODUCT

app.post('/api/admin/products', adminOnly, asyncRoute(async (req, res) => {
    const p = req.body;

    validateProduct(p);

    const [r] = await pool.execute(
        `INSERT INTO products
        (name, description, category, categories, price, rating,
        image, image_alt, badge, stock, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
            p.name,
            p.description || '',
            p.categories.split(/\s+/)[0],
            p.categories,
            Number(p.price),
            Number(p.rating || 4.5),
            p.image,
            p.name,
            p.badge || '',
            Number(p.stock)
        ]
    );

    res.status(201).json({
        id: r.insertId
    });
}));

// UPDATE PRODUCT

app.put('/api/admin/products/:id', adminOnly, asyncRoute(async (req, res) => {
    const p = req.body;

    validateProduct(p);

    await pool.execute(
        `UPDATE products SET
        name = ?, description = ?, category = ?, categories = ?,
        price = ?, rating = ?, image = ?, image_alt = ?, badge = ?, stock = ?
        WHERE id = ?`,
        [
            p.name,
            p.description || '',
            p.categories.split(/\s+/)[0],
            p.categories,
            Number(p.price),
            Number(p.rating || 4.5),
            p.image,
            p.name,
            p.badge || '',
            Number(p.stock),
            req.params.id
        ]
    );

    res.json({
        message: 'Product updated.'
    });
}));

// UPDATE PRODUCT STOCK

app.patch('/api/admin/products/:id', adminOnly, asyncRoute(async (req, res) => {
    const stock = Number(req.body.stock);

    if (!Number.isInteger(stock) || stock < 0) {
        return res.status(400).json({
            message: 'Stock must be a non-negative whole number.'
        });
    }

    const [r] = await pool.execute(
        'UPDATE products SET stock = ? WHERE id = ?',
        [stock, req.params.id]
    );

    if (!r.affectedRows) {
        return res.status(404).json({
            message: 'Product not found.'
        });
    }

    res.json({
        message: 'Stock updated.'
    });
}));

// REMOVE PRODUCT

app.delete('/api/admin/products/:id', adminOnly, asyncRoute(async (req, res) => {
    await pool.execute(
        'UPDATE products SET active = 0 WHERE id = ?',
        [req.params.id]
    );

    res.json({
        message: 'Product removed from the store.'
    });
}));

// ADMIN ORDER MANAGEMENT

app.get('/api/admin/orders', adminOnly, asyncRoute(async (req, res) => {
    const [rows] = await pool.query(
        `SELECT o.id, o.order_number AS orderNumber,
        o.customer_name AS customerName, o.created_at AS createdAt,
        o.total, o.status, o.payment_method AS paymentMethod,
        o.payment_status AS paymentStatus,
        o.last_payment_error AS lastPaymentError,
        COALESCE(SUM(oi.quantity), 0) AS itemCount
        FROM orders o
        LEFT JOIN order_items oi ON oi.order_id = o.id
        GROUP BY o.id
        ORDER BY o.created_at DESC`
    );

    res.json(rows);
}));

// UPDATE ORDER STATUS

app.patch('/api/admin/orders/:id', adminOnly, asyncRoute(async (req, res) => {
    const nextStatus = String(req.body?.status || '').trim();

    if (!ALLOWED_ORDER_STATUSES.includes(nextStatus)) {
        return res.status(400).json({
            message: 'Invalid order status.'
        });
    }

    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId < 1) {
        return res.status(400).json({
            message: 'Invalid order ID.'
        });
    }

    const conn = await pool.getConnection();

    try {
        await conn.beginTransaction();

        const [orderRows] = await conn.execute(
            'SELECT id, status, payment_method, payment_status, stock_restored FROM orders WHERE id = ? FOR UPDATE',
            [orderId]
        );

        const order = orderRows[0];
        if (!order) {
            throw httpError(404, 'Order not found.');
        }

        if (order.status === 'Cancelled') {
            throw httpError(409, 'Cancelled orders cannot be modified or cancelled again.');
        }

        if (order.status === 'Delivered') {
            throw httpError(409, 'Delivered orders cannot be modified or cancelled again.');
        }

        if (
            nextStatus !== 'Cancelled' &&
            (order.status === 'Payment Pending' ||
                (order.payment_method !== 'Cash on Delivery' && order.payment_status !== 'Paid'))
        ) {
            throw httpError(409, 'Online payment has not been completed for this order yet.');
        }

        if (order.status === nextStatus) {
            await conn.commit();
            return res.json({
                message: 'Order status updated.'
            });
        }

        if (nextStatus !== 'Cancelled') {
            const currentIdx = FULFILMENT_ORDER.indexOf(order.status);
            const nextIdx = FULFILMENT_ORDER.indexOf(nextStatus);
            if (currentIdx !== -1 && nextIdx !== -1 && nextIdx < currentIdx) {
                throw httpError(
                    409,
                    `Orders cannot move backward from ${order.status} to ${nextStatus}.`
                );
            }
        }

        if (nextStatus === 'Cancelled') {
            const nextPaymentStatus =
                order.payment_status === 'Pending' || order.payment_status === 'Payment Failed'
                    ? 'Failed'
                    : null;
            await cancelOrderAndRestoreStock(conn, order, nextPaymentStatus);
        } else {
            await conn.execute(
                'UPDATE orders SET status = ? WHERE id = ?',
                [nextStatus, orderId]
            );
        }

        await conn.commit();

        res.json({
            message: 'Order status updated.'
        });
    } catch (e) {
        await conn.rollback();
        throw e;
    } finally {
        conn.release();
    }
}));

// API 404 & ERROR HANDLING

app.use('/api', (req, res) => {
    res.status(404).json({
        message: 'API endpoint not found.'
    });
});

app.use((err, req, res, next) => {
    console.error(`[Error] ${req.method} ${req.originalUrl}:`, sanitizeErrorForLog(err));

    if (err.type === 'entity.parse.failed') {
        return res.status(400).json({
            message: 'Invalid JSON request body.'
        });
    }

    if (err.type === 'entity.too.large') {
        return res.status(413).json({
            message: 'Request payload is too large.'
        });
    }

    const status = Number.isInteger(err.status) ? err.status : 500;
    const isSafeClientError = err.expose === true && status >= 400 && status < 600;

    res.status(isSafeClientError ? status : 500).json({
        message: isSafeClientError
            ? err.message
            : 'Internal server error. Please try again later.'
    });
});

// START SERVER

init()
    .then(() => {
        app.listen(PORT, () => {
            console.log(`ShopMart running at http://localhost:${PORT}`);
        });
    })
    .catch(err => {
        console.error('Startup failed:', sanitizeErrorForLog(err));
        process.exit(1);
    });
