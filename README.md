# ShopMart — Full-stack version

This version keeps the original ShopMart customer-facing layout and its 36 sample products, and adds a Node.js + Express + MySQL backend and a separate admin dashboard.

## Requirements
- Node.js 18 or newer
- MySQL 8 (or a compatible MySQL server)

## 1. Create the database
Open MySQL Workbench or the MySQL command line and run:

```sql
CREATE DATABASE shopmart CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

The application creates its tables automatically on first start and imports the 36 sample products if the products table is empty.

## 2. Configure the app
Copy `.env.example` to `.env`, then set your MySQL password and a private session secret. Set a strong `ADMIN_PASSWORD` before the first run. The default demo email is `admin@shopmart.local`; change it in `.env` if desired.

## 3. Install and run
From this project folder, run:

```bash
npm install
npm start
```

Open **http://localhost:3000** for the shopping website and **http://localhost:3000/admin.html** for the admin dashboard. Do not open `index.html` directly from File Explorer; it must be served by Node.js.

## Admin features
- Sign in using the admin email and password configured in `.env`.
- Change stock directly in the inventory table.
- Add, edit or remove products. Removing a product hides it from the store without deleting its order history.
- View orders and update their status.

## Inventory and checkout behaviour
The browser cart is only a temporary shopping list. Product prices and stock are checked again on the server during checkout. The server uses a MySQL transaction and locks product rows while checking stock and placing an order, then deducts the ordered quantities. This prevents two simultaneous orders from selling the same final unit.

The checkout payment choices are demonstration options only. No real payment gateway, customer registration, email delivery, shipping integration or production-grade customer accounts are connected. The customer order history currently uses the email address entered at checkout; this is a college-project demonstration, not secure account authentication. For a public deployment, use HTTPS, a persistent session store, proper customer authentication, CSRF protection, rate limiting, input validation, and a real payment provider.

## Project structure
```text
shopmart_fullstack/
  data/products.json     # original product catalogue used for first-time seeding
  public/                # customer site and admin dashboard
  schema.sql             # MySQL table definitions
  server.js              # Express API and inventory/order logic
  package.json
  .env.example
```
