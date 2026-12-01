
const API = '/api';

let products = [];
let cart = JSON.parse(localStorage.getItem('shopmart_cart') || '[]');
let orderHistory = [];
let currentProduct = null;
let modalQuantity = 1;
let activeCategory = 'all';
let discountMultiplier = 0;
let currentCustomer = null;
let checkoutIdempotencyKey = null;
let razorpayConfig = { razorpayEnabled: false, keyId: null };

function generateIdempotencyKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const $ = (id) => document.getElementById(id);
const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');

async function api(url, options = {}) {
    const response = await fetch(API + url, {
        credentials: 'same-origin',
        ...options,
        headers: {
            'Content-Type': 'application/json',
            ...(options.headers || {})
        }
    });

    const data = await response.json().catch(() => ({
        message: 'Unexpected server response'
    }));

    if (!response.ok) {
        throw Object.assign(new Error(data.message || 'Request failed'), {
            status: response.status,
            data
        });
    }

    return data;
}

function showToast(message) {
    const container = $('toastContainer');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = 'toast';

    const icon = document.createElement('i');
    icon.className = 'fas fa-info-circle';
    icon.style.color = '#ff4b2b';

    toast.append(icon, document.createTextNode(' ' + message));
    container.appendChild(toast);

    setTimeout(() => toast.remove(), 2800);
}

/* =========================
   PRODUCTS
========================= */

async function loadProducts() {
    products = await api('/products');
    renderProducts();
}

function stockMarkup(stock) {
    if (stock <= 0) {
        return '<span class="stock-label stock-out">Out of Stock</span>';
    }

    if (stock <= 5) {
        return `<span class="stock-label stock-low">Only ${stock} left in stock</span>`;
    }

    return `<span class="stock-label stock-in">In Stock (${stock} available)</span>`;
}

const SEARCH_STOP_WORDS = new Set([
    'a', 'an', 'and', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with'
]);

const SEARCH_SYNONYM_GROUPS = [
    ['mobile', 'phone', 'smartphone', 'cellphone', 'handset', 'android', 'galaxy', 'samsung', 'iphone', '5g'],
    ['headphone', 'headset', 'earphone', 'earbud', 'airpod', 'bud', 'tws', 'audio', 'music', 'sony', 'realme', 'anc'],
    ['laptop', 'notebook', 'macbook', 'computer', 'pc', 'desktop', 'workstation', 'apple', 'mac'],
    ['keyboard', 'keypad', 'mechanical', 'gaming', 'razer', 'rgb'],
    ['monitor', 'display', 'screen', '4k', 'uhd', 'ips', 'hdr', 'tv'],
    ['tech', 'electronic', 'electronics', 'gadget', 'device', 'diy', 'hardware', 'circuit', 'solder', 'soldering', 'iron', 'multimeter', 'motherboard', 'connector', 'jack', 'wire', 'wiring', 'raspberry', 'pi', 'robotics', 'microcontroller'],
    ['shoe', 'sneaker', 'trainer', 'running', 'footwear', 'kick', 'nike', 'jogging'],
    ['tshirt', 't-shirt', 'tee', 'shirt', 'top', 'cotton', 'apparel'],
    ['dress', 'maxi', 'gown', 'frock', 'floral', 'women', 'womens', 'ladies'],
    ['jacket', 'coat', 'hoodie', 'cloak', 'robe', 'denim', 'outerwear'],
    ['clothes', 'clothing', 'fashion', 'wear', 'outfit', 'garment', 'apparel'],
    ['watch', 'smartwatch', 'timepiece', 'wrist', 'wristband', 'tracker', 'fitness', 'fossil'],
    ['sunglass', 'sunglasses', 'glass', 'glasses', 'eyewear', 'shade', 'shades', 'goggle', 'goggles', 'aviator', 'specs'],
    ['perfume', 'fragrance', 'scent', 'cologne', 'deodorant', 'deo', 'edp', 'parfum', 'chanel', 'aroma'],
    ['skincare', 'skin', 'lotion', 'cream', 'moisturizer', 'moisturiser', 'serum', 'face', 'facial', 'spf', 'sunscreen', 'cerave', 'vitaminc'],
    ['makeup', 'cosmetic', 'cosmetics', 'beauty', 'brush', 'palette', 'kit'],
    ['sofa', 'couch', 'settee', 'seater', 'furniture', 'chair', 'seating', 'living'],
    ['lamp', 'light', 'lighting', 'bulb', 'table', 'desk', 'bedside'],
    ['candle', 'aromatherapy', 'scented', 'wax', 'soy', 'lavender', 'vanilla'],
    ['plant', 'pot', 'potted', 'monstera', 'greenery', 'indoor', 'flower', 'leaf', 'garden'],
    ['gym', 'fitness', 'workout', 'exercise', 'dumbbell', 'weight', 'barbell', 'sport', 'sports', 'training'],
    ['yoga', 'mat', 'pilates', 'stretching', 'exercise'],
    ['book', 'novel', 'read', 'reading', 'paperback', 'guide', 'programming', 'coding', 'web', 'habit', 'atomic', 'bestseller', 'self', 'help', 'selfhelp', 'motivation'],
    ['manga', 'comic', 'anthology', 'graphic', 'anime', 'otaku'],
    ['anime', 'otaku', 'naruto', 'shippuden', 'dbz', 'dragonball', 'saiyan', 'goku', 'demonslayer', 'katana', 'sword', 'blade', 'onepiece', 'luffy', 'hat', 'straw', 'akatsuki', 'cosplay', 'figure', 'figurine', 'action', 'collectible', 'toy'],
    ['art', 'artwork', 'poster', 'wall', 'canvas', 'painting', 'portrait', 'print', 'frame', 'framed', 'cyberpunk', 'neon', 'decor', 'decoration']
];

function stemSearchWord(word) {
    if (word.length <= 3) return word;
    if (word.endsWith('ies') && word.length > 4) return word.slice(0, -3) + 'y';
    if (word.endsWith('es') && word.length > 4 && !word.endsWith('shoes')) return word.slice(0, -2);
    if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) return word.slice(0, -1);
    return word;
}

function tokenizeSearchText(text) {
    const raw = String(text || '').toLowerCase();
    const baseWords = raw.match(/[a-z0-9]+/g) || [];
    const joinedHyphens = raw.replace(/-/g, '').match(/[a-z0-9]+/g) || [];
    const tokens = new Set();

    for (const w of [...baseWords, ...joinedHyphens]) {
        if (!w) continue;
        tokens.add(w);
        tokens.add(stemSearchWord(w));
    }
    for (let i = 0; i < baseWords.length - 1; i++) {
        const pair = baseWords[i] + baseWords[i + 1];
        tokens.add(pair);
        tokens.add(stemSearchWord(pair));
    }
    return Array.from(tokens);
}

const SEARCH_SYNONYM_MAP = (() => {
    const map = new Map();
    for (const group of SEARCH_SYNONYM_GROUPS) {
        const expandedGroup = new Set();
        for (const item of group) {
            const clean = item.replace(/-/g, '');
            expandedGroup.add(item);
            expandedGroup.add(clean);
            expandedGroup.add(stemSearchWord(clean));
        }
        for (const key of expandedGroup) {
            if (!map.has(key)) map.set(key, new Set());
            const target = map.get(key);
            for (const val of expandedGroup) {
                target.add(val);
            }
        }
    }
    return map;
})();

const SEARCH_SYNONYM_KEYS = Array.from(SEARCH_SYNONYM_MAP.keys());

function editDistanceBounded(a, b, maxDist) {
    if (a === b) return 0;
    const lenA = a.length;
    const lenB = b.length;
    if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;

    let prev = Array.from({ length: lenB + 1 }, (_, j) => j);
    for (let i = 1; i <= lenA; i++) {
        const curr = [i];
        let rowMin = i;
        for (let j = 1; j <= lenB; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            curr.push(val);
            if (val < rowMin) rowMin = val;
        }
        if (rowMin > maxDist) return maxDist + 1;
        prev = curr;
    }
    return prev[lenB];
}

function getSearchCandidates(token) {
    const stem = stemSearchWord(token);
    const direct = new Set([token, stem]);
    const expanded = new Set();

    for (const base of direct) {
        const syns = SEARCH_SYNONYM_MAP.get(base);
        if (syns) {
            for (const s of syns) expanded.add(s);
        }
    }

    const fuzzySynKeys = new Set();
    const maxSynDist = token.length >= 6 ? 2 : token.length >= 4 ? 1 : 0;
    if (maxSynDist > 0 && expanded.size === 0) {
        for (const key of SEARCH_SYNONYM_KEYS) {
            if (key.length >= 4 && editDistanceBounded(token, key, maxSynDist) <= maxSynDist) {
                fuzzySynKeys.add(key);
                const syns = SEARCH_SYNONYM_MAP.get(key);
                if (syns) {
                    for (const s of syns) expanded.add(s);
                }
            }
        }
    }

    return { direct, expanded, fuzzySynKeys };
}

function scoreProductSearch(product, rawQuery) {
    const q = String(rawQuery || '').trim().toLowerCase();
    if (!q) return 1;

    const nameText = String(product.name || '').toLowerCase();
    const fullText = `${nameText} ${product.description || ''} ${product.category || ''} ${product.categories || ''}`.toLowerCase();

    let score = 0;
    if (nameText.includes(q)) score += 100;
    else if (fullText.includes(q)) score += 60;

    const rawWords = q.match(/[a-z0-9]+/g) || [];
    const meaningfulWords = rawWords.filter(w => !SEARCH_STOP_WORDS.has(w));
    const queryTokens = meaningfulWords.length ? meaningfulWords : rawWords;
    if (!queryTokens.length) return 1;

    const nameTokens = tokenizeSearchText(nameText);
    const allTokens = tokenizeSearchText(fullText);
    const nameSet = new Set(nameTokens);
    const allSet = new Set(allTokens);

    for (const token of queryTokens) {
        const { direct, expanded } = getSearchCandidates(token);
        let tokenScore = 0;

        for (const cand of direct) {
            if (nameSet.has(cand)) tokenScore = Math.max(tokenScore, 45);
            else if (allSet.has(cand)) tokenScore = Math.max(tokenScore, 28);
            else if (cand.length >= 3) {
                if (nameTokens.some(t => t.startsWith(cand))) tokenScore = Math.max(tokenScore, 32);
                else if (allTokens.some(t => t.startsWith(cand))) tokenScore = Math.max(tokenScore, 20);
            }
        }

        if (!tokenScore && expanded.size > 0) {
            for (const syn of expanded) {
                if (nameSet.has(syn)) tokenScore = Math.max(tokenScore, 18);
                else if (allSet.has(syn)) tokenScore = Math.max(tokenScore, 12);
                else if (syn.length >= 4 && allTokens.some(t => t.startsWith(syn))) {
                    tokenScore = Math.max(tokenScore, 10);
                }
            }
        }

        const maxDist = token.length >= 6 ? 2 : token.length >= 4 ? 1 : 0;
        if (!tokenScore && maxDist > 0) {
            const bestName = nameTokens.some(t => t.length >= 4 && editDistanceBounded(token, t, maxDist) <= maxDist);
            const bestAny = !bestName && allTokens.some(t => t.length >= 4 && editDistanceBounded(token, t, maxDist) <= maxDist);
            if (bestName) tokenScore = 9;
            else if (bestAny) tokenScore = 6;
        }

        if (!tokenScore) {
            // Also try bigram collapse if query had spaced compound like "t shirt" or "smart watch"
            const joined = queryTokens.join('');
            if (joined !== token && queryTokens.length > 1) {
                const { direct: jDirect, expanded: jExpanded } = getSearchCandidates(joined);
                const matchesJoined = Array.from(jDirect).some(c => allSet.has(c)) ||
                    Array.from(jExpanded).some(s => allSet.has(s));
                if (matchesJoined) {
                    tokenScore = 15;
                }
            }
        }

        if (!tokenScore) {
            return 0;
        }
        score += tokenScore;
    }

    return score;
}

function renderProducts() {
    const grid = $('productGrid');
    if (!grid) return;

    grid.innerHTML = '';

    let shown = products.filter(p =>
        p.active &&
        (
            activeCategory === 'all' ||
            String(p.categories || '').split(/\s+/).includes(activeCategory)
        )
    );

    const q = $('searchInput').value.trim().toLowerCase();
    const department = $('searchCategorySelect').value;

    shown = shown
        .filter(p => {
            const categories = String(p.categories || '').split(/\s+/);
            return (
                department === 'all' ||
                categories.includes(department) ||
                (department === 'tech' && String(p.categories || '').includes('diy'))
            );
        })
        .map(p => ({ ...p, _searchScore: scoreProductSearch(p, q) }))
        .filter(p => p._searchScore > 0);

    const sort = $('sortSelect').value;

    if (sort === 'featured' && q) {
        shown.sort((a, b) => b._searchScore - a._searchScore || a.id - b.id);
    }
    if (sort === 'low-high') shown.sort((a, b) => a.price - b.price);
    if (sort === 'high-low') shown.sort((a, b) => b.price - a.price);
    if (sort === 'rating') shown.sort((a, b) => b.rating - a.rating);

    $('catalogCount').textContent = `Showing ${shown.length} products`;
    $('emptySearchState').style.display = shown.length ? 'none' : 'flex';

    shown.forEach(p => {
        const card = document.createElement('div');
        card.className = 'product-card';
        card.dataset.id = p.id;

        if (p.badge) {
            const badge = document.createElement('div');
            badge.className = 'badge';
            badge.textContent = p.badge;
            card.appendChild(badge);
        }

        const img = document.createElement('img');
        img.className = 'product-image';
        img.src = p.image;
        img.alt = p.imageAlt || p.name;
        card.appendChild(img);

        const title = document.createElement('div');
        title.className = 'product-title';
        title.textContent = p.name;
        card.appendChild(title);

        const rating = document.createElement('div');
        rating.innerHTML = `<span class="product-rating"><i class="fas fa-star"></i> ${Number(p.rating).toFixed(1)}</span>`;
        card.appendChild(rating);

        const price = document.createElement('div');
        price.className = 'price-container';
        price.innerHTML = `<div class="product-price">${money(p.price)}</div>`;
        card.appendChild(price);

        const stock = document.createElement('div');
        stock.innerHTML = stockMarkup(p.stock);
        card.appendChild(stock);

        const button = document.createElement('button');
        button.className = 'add-to-cart quick-add';
        button.textContent = p.stock > 0 ? 'Add to Bag' : 'Out of Stock';
        button.disabled = p.stock <= 0;

        button.addEventListener('click', e => {
            e.stopPropagation();
            addToCart(p, 1);
        });

        card.appendChild(button);
        card.addEventListener('click', () => openProduct(p.id));

        grid.appendChild(card);
    });
}

function openProduct(id) {
    const p = products.find(x => x.id === id);
    if (!p) return;

    currentProduct = p;
    modalQuantity = 1;

    $('modalImg').src = p.image;
    $('modalTitle').textContent = p.name;
    $('modalPrice').textContent = money(p.price);
    $('modalDesc').textContent = p.description;
    $('modalCredit').textContent = '';
    $('modalQtyVal').textContent = '1';

    const existing = $('modalStock');

    if (existing) {
        existing.innerHTML = stockMarkup(p.stock);
    } else {
        const el = document.createElement('div');
        el.id = 'modalStock';
        el.innerHTML = stockMarkup(p.stock);
        $('modalDesc').after(el);
    }

    $('modalAddToCart').disabled = p.stock <= 0;
    $('modalAddToCart').textContent = p.stock > 0 ? 'Add to Bag' : 'Out of Stock';

    $('productModalOverlay').style.display = 'flex';
}

function changeModalQty(delta) {
    if (!currentProduct) return;

    modalQuantity = Math.max(
        1,
        Math.min(currentProduct.stock, modalQuantity + delta)
    );

    $('modalQtyVal').textContent = modalQuantity;
}

/* =========================
   SHOPPING CART
========================= */

function saveCart() {
    localStorage.setItem('shopmart_cart', JSON.stringify(cart));
}

function addToCart(product, qty) {
    const current = cart.find(x => x.productId === product.id)?.qty || 0;

    if (current + qty > product.stock) {
        showToast(`Only ${product.stock} item(s) are currently available.`);
        return;
    }

    const item = cart.find(x => x.productId === product.id);

    if (item) {
        item.qty += qty;
    } else {
        cart.push({
            productId: product.id,
            name: product.name,
            price: Number(product.price),
            image: product.image,
            qty
        });
    }

    checkoutIdempotencyKey = null;
    saveCart();
    updateCartUI();
    showToast(`${qty} × ${product.name} added to your bag.`);
}

function updateCartUI() {
    const container = $('cartFullItemsContainer');
    if (!container) return;

    container.innerHTML = '';

    let count = 0;
    let subtotal = 0;

    if (!cart.length) {
        container.innerHTML =
            '<div style="padding:60px;text-align:center;color:#888;font-size:18px;">Your bag is completely empty.</div>';
    }

    cart.forEach((item, index) => {
        count += item.qty;
        subtotal += item.price * item.qty;

        const row = document.createElement('div');
        row.className = 'cart-item-row';

        row.innerHTML = `
            <div class="cart-item-info">
                <img src="${item.image}" alt="Product">
                <div class="cart-item-text"></div>
            </div>
            <div class="qty-controls">
                <button class="qty-btn" data-action="minus">-</button>
                <div class="qty-display">${item.qty}</div>
                <button class="qty-btn" data-action="plus">+</button>
            </div>
            <div class="cart-item-price-total">${money(item.price * item.qty)}</div>
            <div>
                <button class="btn-remove"><i class="fas fa-trash-alt"></i></button>
            </div>
        `;

        const text = row.querySelector('.cart-item-text');
        text.append(document.createTextNode(item.name));

        const meta = document.createElement('span');
        meta.textContent = `${money(item.price)} × ${item.qty}`;
        text.append(meta);

        row.querySelector('[data-action="minus"]').onclick =
            () => changeCartQty(index, -1);

        row.querySelector('[data-action="plus"]').onclick =
            () => changeCartQty(index, 1);

        row.querySelector('.btn-remove').onclick = () => {
            cart.splice(index, 1);
            checkoutIdempotencyKey = null;
            updateCartUI();
        };

        container.appendChild(row);
    });

    const discount = Math.round(subtotal * discountMultiplier);
    const total = subtotal - discount;

    $('cartCount').textContent = count;
    $('summaryTotalItems').textContent = count;
    $('summarySubtotal').textContent = money(subtotal);

    $('discountRow').style.display = discount ? 'flex' : 'none';
    $('summaryDiscount').textContent = '-' + money(discount);

    $('summaryTotalAmount').textContent = money(total);
    $('checkoutTotalItems').textContent = count;
    $('checkoutTotalAmount').textContent = money(total);

    saveCart();
}

function changeCartQty(index, delta) {
    const item = cart[index];
    if (!item) return;

    const p = products.find(x => x.id === item.productId);
    const max = p ? p.stock : 0;

    if (delta > 0 && item.qty >= max) {
        showToast(`Only ${max} available.`);
        return;
    }

    item.qty += delta;

    if (item.qty <= 0) {
        cart.splice(index, 1);
    }

    checkoutIdempotencyKey = null;
    updateCartUI();
}

function clearCart() {
    if (confirm('Are you sure you want to clear your entire bag?')) {
        cart = [];
        discountMultiplier = 0;
        checkoutIdempotencyKey = null;
        updateCartUI();
        showToast('Your bag is cleared.');
    }
}

function applyCoupon() {
    const code = $('couponCodeInput').value.trim().toUpperCase();

    if (code === 'NEXTGEN20') {
        discountMultiplier = 0.2;
        showToast('Coupon applied: 20% off.');
    } else {
        discountMultiplier = 0;
        showToast('Invalid promo code. Try NEXTGEN20.');
    }

    checkoutIdempotencyKey = null;
    updateCartUI();
}

function openCart() {
    if (!cart.length) showToast('Your bag is empty.');

    $('homePage').style.display = 'none';
    $('checkoutPageOverlay').style.display = 'none';
    $('cartPageOverlay').style.display = 'block';

    window.scrollTo(0, 0);
}

function openCheckout() {
    if (!cart.length) {
        showToast('Your bag is empty! Add products first.');
        return;
    }

    if (!checkoutIdempotencyKey) {
        checkoutIdempotencyKey = generateIdempotencyKey();
    }

    $('cartPageOverlay').style.display = 'none';
    $('checkoutPageOverlay').style.display = 'block';

    window.scrollTo(0, 0);
}

function closePages() {
    $('cartPageOverlay').style.display = 'none';
    $('checkoutPageOverlay').style.display = 'none';
    $('homePage').style.display = 'block';

    window.scrollTo(0, 0);
}

/* =========================
   CUSTOMER ACCOUNT
========================= */

function buildAccountInterface() {
    const modal = $('loginModalOverlay');

    modal.innerHTML = `
        <div class="modal-content small-modal"
             style="max-width:550px;text-align:left;max-height:90vh;overflow-y:auto;">

            <span class="close-btn" id="accountClose">
                <i class="fas fa-times"></i>
            </span>

            <h2 style="margin-bottom:18px;font-size:23px;">Your Account</h2>

            <div id="accountContent"></div>
        </div>
    `;

    $('accountClose').onclick = () => {
        modal.style.display = 'none';
    };
}

function showAccountLogin() {
    $('accountContent').innerHTML = `
        <div style="background:#f8fafc;padding:15px;border-radius:12px;margin-bottom:18px;">
            <h3 style="margin-bottom:5px;">Welcome to ShopMart</h3>
            <p style="font-size:13px;color:#64748b;">
                Login to manage your account and track your orders.
            </p>
        </div>

        <form id="customerLoginForm">
            <div class="form-group">
                <label>Email Address</label>
                <input class="form-input" id="loginEmail"
                       type="email" required placeholder="Enter your email">
            </div>

            <div class="form-group">
                <label>Password</label>
                <input class="form-input" id="loginPassword"
                       type="password" required placeholder="Enter your password">
            </div>

            <button class="btn-proceed" type="submit">Login</button>
        </form>

        <p style="text-align:center;margin-top:18px;font-size:14px;">
            Don't have an account?
            <a href="#" id="showRegister"
               style="color:#ff4b2b;font-weight:700;">Create Account</a>
        </p>

        <p style="text-align:center;margin-top:10px;font-size:13px;">
            You can also continue shopping and checkout as a guest.
        </p>
    `;

    $('customerLoginForm').addEventListener('submit', customerLogin);

    $('showRegister').onclick = e => {
        e.preventDefault();
        showAccountRegister();
    };
}

function showAccountRegister() {
    $('accountContent').innerHTML = `
        <h3 style="margin-bottom:15px;">Create Your Account</h3>

        <form id="customerRegisterForm">
            <div class="form-group">
                <label>Full Name</label>
                <input class="form-input" id="registerName"
                       type="text" required placeholder="Enter your full name">
            </div>

            <div class="form-group">
                <label>Email Address</label>
                <input class="form-input" id="registerEmail"
                       type="email" required placeholder="Enter your email">
            </div>

            <div class="form-group">
                <label>Phone Number</label>
                <input class="form-input" id="registerPhone"
                       type="tel" placeholder="10-digit mobile number">
            </div>

            <div class="form-group">
                <label>Password</label>
                <input class="form-input" id="registerPassword"
                       type="password" minlength="6" required
                       placeholder="Create a password (minimum 6 characters)">
            </div>

            <button class="btn-proceed" type="submit">Create Account</button>
        </form>

        <p style="text-align:center;margin-top:18px;font-size:14px;">
            Already have an account?
            <a href="#" id="showLogin"
               style="color:#ff4b2b;font-weight:700;">Login</a>
        </p>
    `;

    $('customerRegisterForm').addEventListener('submit', customerRegister);

    $('showLogin').onclick = e => {
        e.preventDefault();
        showAccountLogin();
    };
}

function getCustomer(data) {
    return data.customer || data.user || data;
}

async function customerLogin(e) {
    e.preventDefault();

    const button = $('customerLoginForm').querySelector('[type="submit"]');
    button.disabled = true;
    button.textContent = 'Logging in...';

    try {
        const result = await api('/customer/login', {
            method: 'POST',
            body: JSON.stringify({
                email: $('loginEmail').value.trim(),
                password: $('loginPassword').value
            })
        });

        currentCustomer = getCustomer(result);

        await finishCustomerLogin();

        showToast('Login successful. Welcome back!');
    } catch (error) {
        showToast(error.message);
        button.disabled = false;
        button.textContent = 'Login';
    }
}

async function customerRegister(e) {
    e.preventDefault();

    const button = $('customerRegisterForm').querySelector('[type="submit"]');
    button.disabled = true;
    button.textContent = 'Creating account...';

    try {
        const result = await api('/customer/register', {
            method: 'POST',
            body: JSON.stringify({
                name: $('registerName').value.trim(),
                email: $('registerEmail').value.trim(),
                phone: $('registerPhone').value.trim(),
                password: $('registerPassword').value
            })
        });

        currentCustomer = getCustomer(result);

        await finishCustomerLogin();

        showToast('Your ShopMart account has been created!');
    } catch (error) {
        showToast(error.message);
        button.disabled = false;
        button.textContent = 'Create Account';
    }
}

async function finishCustomerLogin() {
    updateNavigation();

    await loadOrders();
    showCustomerDashboard();

    prefillCheckout();
}

async function checkCustomerSession() {
    try {
        const result = await api('/customer/me');
        currentCustomer = getCustomer(result);
        updateNavigation();
        prefillCheckout();
    } catch (error) {
        currentCustomer = null;
        updateNavigation();
    }
}

function updateNavigation() {
    const loginButton = $('loginBtn');

    if (!loginButton) return;

    if (currentCustomer) {
        const name = currentCustomer.name || 'Customer';

        loginButton.innerHTML =
            `Hello, ${name.split(' ')[0]}<br/><b>Your Account</b>`;
    } else {
        loginButton.innerHTML = 'Hello, Sign In<br/><b>Your Account</b>';
    }
}

function prefillCheckout() {
    if (!currentCustomer) return;

    if ($('chkName') && currentCustomer.name) {
        $('chkName').value = currentCustomer.name;
    }

    if ($('chkEmail') && currentCustomer.email) {
        $('chkEmail').value = currentCustomer.email;
    }

    if ($('chkPhone') && currentCustomer.phone) {
        $('chkPhone').value = currentCustomer.phone;
    }
}

async function loadOrders() {
    if (!currentCustomer) {
        orderHistory = [];
        renderAccountOrders();
        return;
    }

    try {
        const result = await api('/my-orders');

        orderHistory = Array.isArray(result)
            ? result
            : (result.orders || []);

        renderAccountOrders();
    } catch (error) {
        orderHistory = [];
        renderAccountOrders();
        console.error('Could not load customer orders:', error.message);
    }
}

function renderAccountOrders() {
    const list = $('accountOrdersList');
    if (!list) return;

    list.innerHTML = '';

    if (!orderHistory.length) {
        list.textContent = 'No past orders yet. Start shopping!';
        return;
    }

    orderHistory.forEach(ord => {
        const card = document.createElement('div');
        card.className = 'order-card';

        const header = document.createElement('div');
        header.className = 'order-header';

        const orderNumber = document.createElement('span');
        orderNumber.textContent = ord.orderNumber;

        const total = document.createElement('span');
        total.style.color = '#ff4b2b';
        total.textContent = money(ord.total);

        header.append(orderNumber, total);

        const meta = document.createElement('div');
        meta.className = 'order-meta';
        meta.textContent =
            `${new Date(ord.createdAt).toLocaleDateString('en-IN')} · ${ord.items.length} item(s) · ${ord.status}${ord.paymentStatus ? ' · ' + ord.paymentStatus : ''}`;

        const toggle = document.createElement('button');
        toggle.className = 'order-details-toggle';
        toggle.textContent = 'View Items';

        const details = document.createElement('div');
        details.className = 'order-items-list';

        ord.items.forEach(it => {
            const line = document.createElement('div');
            line.className = 'order-item-mini';

            const itemDetails = document.createElement('div');
            itemDetails.className = 'order-item-mini-details';
            itemDetails.textContent = `${it.name} · Qty: ${it.quantity}`;

            const itemPrice = document.createElement('div');
            itemPrice.className = 'order-item-mini-price';
            itemPrice.textContent = money(it.lineTotal);

            line.append(itemDetails, itemPrice);
            details.appendChild(line);
        });

        details.style.display = 'none';

        toggle.onclick = () => {
            details.style.display =
                details.style.display === 'block' ? 'none' : 'block';
        };

        header.onclick = toggle.onclick;

        card.append(header, meta, toggle, details);
        list.appendChild(card);
    });
}

function showCustomerDashboard() {
    $('accountContent').innerHTML = `
        <div style="background:#f8fafc;padding:16px;border-radius:12px;margin-bottom:18px;border:1px solid #e2e8f0;">
            <div style="font-size:17px;font-weight:700;color:#111;" id="accountWelcome">
                Welcome!
            </div>
            <div style="font-size:13px;color:#64748b;" id="accountEmail"></div>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:20px;">
            <button type="button" class="btn-proceed" id="accountOrdersTab"
                    style="flex:1;margin:0;">My Orders</button>
            <button type="button" class="btn-proceed" id="accountProfileTab"
                    style="flex:1;margin:0;background:#334155;">My Profile</button>
        </div>

        <div id="accountOrdersSection">
            <h3 style="font-size:16px;margin-bottom:12px;">Recent Orders</h3>
            <div id="accountOrdersList"
                 style="max-height:350px;overflow-y:auto;padding-right:5px;">
                Loading orders...
            </div>
        </div>

        <div id="accountProfileSection" style="display:none;">
            <h3 style="font-size:16px;margin-bottom:12px;">Personal Details</h3>

            <form id="customerProfileForm">
                <div class="form-group">
                    <label>Full Name</label>
                    <input class="form-input" id="profileName" required>
                </div>

                <div class="form-group">
                    <label>Email Address</label>
                    <input class="form-input" id="profileEmail" type="email" required>
                </div>

                <div class="form-group">
                    <label>Phone Number</label>
                    <input class="form-input" id="profilePhone" type="tel">
                </div>

                <button class="btn-proceed" type="submit">Save Changes</button>
            </form>
        </div>

        <button type="button" id="customerLogout"
                class="btn-proceed"
                style="background:#dc2626;margin-top:20px;">
            <i class="fas fa-sign-out-alt"></i> Logout
        </button>
    `;

    $('accountWelcome').textContent =
        `Welcome, ${currentCustomer.name || 'Customer'}!`;

    $('accountEmail').textContent = currentCustomer.email || '';

    $('profileName').value = currentCustomer.name || '';
    $('profileEmail').value = currentCustomer.email || '';
    $('profilePhone').value = currentCustomer.phone || '';

    $('accountOrdersTab').onclick = () => {
        $('accountOrdersSection').style.display = 'block';
        $('accountProfileSection').style.display = 'none';
    };

    $('accountProfileTab').onclick = () => {
        $('accountOrdersSection').style.display = 'none';
        $('accountProfileSection').style.display = 'block';
    };

    $('customerProfileForm').addEventListener('submit', updateCustomerProfile);
    $('customerLogout').onclick = customerLogout;

    renderAccountOrders();
}

async function updateCustomerProfile(e) {
    e.preventDefault();

    const button = $('customerProfileForm').querySelector('[type="submit"]');
    button.disabled = true;

    try {
        const result = await api('/customer/me', {
            method: 'PUT',
            body: JSON.stringify({
                name: $('profileName').value.trim(),
                email: $('profileEmail').value.trim(),
                phone: $('profilePhone').value.trim()
            })
        });

        currentCustomer = getCustomer(result);

        updateNavigation();
        $('accountWelcome').textContent =
            `Welcome, ${currentCustomer.name || 'Customer'}!`;
        $('accountEmail').textContent = currentCustomer.email || '';

        prefillCheckout();

        showToast('Your profile has been updated.');
    } catch (error) {
        showToast(error.message);
    } finally {
        button.disabled = false;
    }
}

async function customerLogout() {
    try {
        await api('/customer/logout', {
            method: 'POST',
            body: JSON.stringify({})
        });

        currentCustomer = null;
        orderHistory = [];

        updateNavigation();
        showAccountLogin();

        showToast('You have been logged out.');
    } catch (error) {
        showToast(error.message);
    }
}

async function openAccount() {
    $('loginModalOverlay').style.display = 'flex';

    if (currentCustomer) {
        showCustomerDashboard();
        await loadOrders();
        return;
    }

    try {
        const result = await api('/customer/me');
        currentCustomer = getCustomer(result);

        updateNavigation();
        showCustomerDashboard();
        await loadOrders();
    } catch {
        currentCustomer = null;
        updateNavigation();
        showAccountLogin();
    }
}

/* =========================
   CHECKOUT AND ORDERS
========================= */

async function loadPaymentConfig() {
    try {
        razorpayConfig = await api('/payments/config');
    } catch {
        razorpayConfig = { razorpayEnabled: false, keyId: null };
    }
    const razorpayOpt = $('chkPayment')?.querySelector('option[value="Online Payment (Razorpay)"]');
    if (razorpayOpt) {
        razorpayOpt.textContent = razorpayConfig.razorpayEnabled
            ? 'Online Payment (UPI / Card / Net Banking - Razorpay)'
            : 'Online Payment (Currently Unavailable - Use COD)';
    }
}

async function showOrderConfirmation(order, payload, toastMessage) {
    $('recOrderId').textContent = order.orderNumber;

    $('recDate').textContent =
        new Date(order.createdAt).toLocaleDateString('en-IN', {
            day: 'numeric',
            month: 'short',
            year: 'numeric'
        });

    $('recCustomer').textContent =
        `${payload.customerName} (${payload.phone})`;

    $('recPayment').textContent = order.paymentStatus
        ? `${order.paymentMethod || payload.paymentMethod} · ${order.paymentStatus}`
        : payload.paymentMethod;
    $('recAddress').textContent = payload.address;
    $('recTotalAmount').textContent = money(order.total);

    $('recItemsBody').innerHTML = '';

    order.items.forEach(item => {
        const tr = document.createElement('tr');

        [item.name, item.quantity, money(item.lineTotal)].forEach((v, i) => {
            const td = document.createElement('td');
            td.textContent = v;

            if (i === 2) td.style.textAlign = 'right';

            tr.appendChild(td);
        });

        $('recItemsBody').appendChild(tr);
    });

    cart = [];
    discountMultiplier = 0;
    checkoutIdempotencyKey = null;

    updateCartUI();
    closePages();

    $('checkoutForm').reset();
    $('receiptModalOverlay').style.display = 'flex';

    await loadProducts();

    if (currentCustomer) {
        await loadOrders();
    }

    showToast(toastMessage || 'Order placed successfully. Stock has been updated.');

    if (currentCustomer) {
        prefillCheckout();
    }
}

async function processCheckout() {
    const submit = $('checkoutForm').querySelector('[type="submit"]');
    submit.disabled = true;

    try {
        if (!checkoutIdempotencyKey) {
            checkoutIdempotencyKey = generateIdempotencyKey();
        }

        const payload = {
            customerName: $('chkName').value.trim(),
            email: $('chkEmail').value.trim(),
            phone: $('chkPhone').value.trim(),
            address: $('chkAddress').value.trim(),
            paymentMethod: $('chkPayment').value,
            couponCode: discountMultiplier ? 'NEXTGEN20' : '',
            idempotencyKey: checkoutIdempotencyKey,
            items: cart.map(x => ({
                productId: x.productId,
                quantity: x.qty
            }))
        };

        if (payload.paymentMethod === 'Cash on Delivery') {
            const result = await api('/orders', {
                method: 'POST',
                body: JSON.stringify(payload)
            });

            await showOrderConfirmation(
                result.order,
                payload,
                'Order placed successfully (Cash on Delivery). Stock has been updated.'
            );
            return;
        }

        if (!razorpayConfig.razorpayEnabled) {
            showToast('Online payments are currently unavailable. Please select Cash on Delivery.');
            submit.disabled = false;
            return;
        }

        if (typeof window.Razorpay !== 'function') {
            showToast('Payment gateway script could not load. Please check your connection or use Cash on Delivery.');
            submit.disabled = false;
            return;
        }

        const created = await api('/payments/razorpay/create-order', {
            method: 'POST',
            body: JSON.stringify(payload)
        });

        if (created.alreadyPaid) {
            await showOrderConfirmation(
                created.order,
                payload,
                'Payment already verified. Order confirmed!'
            );
            return;
        }

        let paymentHandled = false;
        const rzp = new window.Razorpay({
            key: created.keyId,
            amount: created.amount,
            currency: created.currency || 'INR',
            name: 'ShopMart',
            description: `Order ${created.order.orderNumber}`,
            order_id: created.razorpayOrderId,
            prefill: {
                name: payload.customerName,
                email: payload.email,
                contact: payload.phone
            },
            theme: {
                color: '#ff4b2b'
            },
            handler: async rpResponse => {
                paymentHandled = true;
                try {
                    const verified = await api('/payments/razorpay/verify', {
                        method: 'POST',
                        body: JSON.stringify(rpResponse)
                    });
                    await showOrderConfirmation(
                        verified.order,
                        payload,
                        'Payment verified! Order confirmed and stock updated.'
                    );
                } catch (err) {
                    showToast(err.message || 'Could not verify payment.');
                } finally {
                    submit.disabled = false;
                }
            },
            modal: {
                ondismiss: async () => {
                    if (paymentHandled) return;
                    try {
                        await api('/payments/razorpay/cancel', {
                            method: 'POST',
                            body: JSON.stringify({
                                razorpayOrderId: created.razorpayOrderId,
                                orderNumber: created.order.orderNumber
                            })
                        });
                        checkoutIdempotencyKey = null;
                        await loadProducts();
                        showToast('Payment cancelled. Reserved stock has been released.');
                    } catch (err) {
                        if (err.data?.alreadyPaid && err.data?.order) {
                            await showOrderConfirmation(
                                err.data.order,
                                payload,
                                'Payment already captured! Order confirmed.'
                            );
                            return;
                        }
                        showToast(err.message || 'Payment window closed.');
                    } finally {
                        submit.disabled = false;
                    }
                }
            }
        });

        rzp.on('payment.failed', response => {
            showToast(response?.error?.description || 'Payment failed. Please try again or use Cash on Delivery.');
        });

        rzp.open();
    } catch (error) {
        showToast(error.message);
        submit.disabled = false;
    } finally {
        if ($('chkPayment').value === 'Cash on Delivery') {
            submit.disabled = false;
        }
    }
}

function closeReceiptModal() {
    $('receiptModalOverlay').style.display = 'none';
}

function fireConfetti() {
    // Kept lightweight.
}

/* =========================
   EVENT BINDING
========================= */

function bindEvents() {
    document.querySelectorAll('.category-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            document.querySelectorAll('.category-chip').forEach(x =>
                x.classList.remove('active')
            );

            chip.classList.add('active');
            activeCategory = chip.dataset.category;
            $('searchCategorySelect').value = activeCategory;

            renderProducts();
        });
    });

    $('searchInput').addEventListener('input', renderProducts);

    $('searchCategorySelect').addEventListener('change', e => {
        activeCategory = e.target.value;

        document.querySelectorAll('.category-chip').forEach(x =>
            x.classList.toggle('active', x.dataset.category === activeCategory)
        );

        renderProducts();
    });

    $('searchBtn').onclick = renderProducts;
    $('sortSelect').addEventListener('change', renderProducts);

    $('cartBtn').onclick = e => {
        e.preventDefault();
        openCart();
    };

    $('loginBtn').onclick = e => {
        e.preventDefault();
        openAccount();
    };

    $('modalAddToCart').onclick = () => {
        if (currentProduct) {
            addToCart(currentProduct, modalQuantity);
            $('productModalOverlay').style.display = 'none';
        }
    };

    $('checkoutForm').addEventListener('submit', e => {
        e.preventDefault();
        processCheckout();
    });

    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            document.querySelectorAll('.modal-overlay').forEach(m => {
                m.style.display = 'none';
            });
        }
    });
}

/* =========================
   GLOBAL FUNCTIONS
========================= */

window.changeModalQty = changeModalQty;
window.closePages = closePages;
window.openCart = openCart;
window.openCheckout = openCheckout;
window.clearCart = clearCart;
window.applyCoupon = applyCoupon;
window.closeReceiptModal = closeReceiptModal;

/* =========================
   START SHOPMART
========================= */

document.addEventListener('DOMContentLoaded', async () => {
    buildAccountInterface();
    bindEvents();
    updateCartUI();

    try {
        await Promise.all([loadProducts(), loadPaymentConfig()]);
        await checkCustomerSession();
    } catch (error) {
        showToast('Could not load products. Make sure the server and MySQL are running.');
        console.error(error);
    }
});
