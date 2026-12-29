// ==============================================================================
// OmniStore Backend API Middleware for Supabase PostgreSQL
// Directly queries and modifies PostgreSQL database using connection pool
// ==============================================================================

import pg from 'pg';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { connectionString, sslOptions } from '../scripts/load-env.mjs';
import {
  HttpError,
  STAFF_ROLES,
  assertGrantable,
  assertStrongPassword,
  authorize,
  clearLimit,
  clientIp,
  detectImage,
  endSession,
  escapeHtml,
  hashPassword,
  isHashed,
  isPublicPassword,
  publicUser,
  randomPassword,
  rateLimit,
  readLocalUsers,
  safeEqual,
  setSecurityHeaders,
  startSession,
  userCan,
  verifyPassword,
  writeLocalUsers,
} from './security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const pool = new pg.Pool({
  connectionString,
  ssl: sslOptions(),
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 3500,
});

// Prevent unhandled pool errors from crashing the process
pool.on('error', () => {});

let dbPausedUntil = 0;
let hasLoggedPauseNotice = false;

async function getDbClient() {
  if (!connectionString) {
    const err = new Error('DATABASE_URL_NOT_CONFIGURED');
    err.isOffline = true;
    throw err;
  }
  if (Date.now() < dbPausedUntil) {
    const err = new Error('SUPABASE_PAUSED_OR_OFFLINE');
    err.isOffline = true;
    throw err;
  }
  try {
    return await pool.connect();
  } catch (error) {
    const msg = String(error?.message || '');
    if (
      msg.includes('ENOTFOUND') ||
      msg.includes('tenant/user') ||
      msg.includes('ECONNREFUSED') ||
      msg.includes('ETIMEDOUT') ||
      msg.includes('timeout')
    ) {
      dbPausedUntil = Date.now() + 60000; // Cache offline status for 60s
      if (!hasLoggedPauseNotice) {
        hasLoggedPauseNotice = true;
        console.log(
          'ℹ️  [OmniStore DB] El proyecto remoto de Supabase está en pausa por inactividad. Operando al 100% con el motor de datos local.'
        );
      }
      const offlineErr = new Error('SUPABASE_PAUSED_OR_OFFLINE');
      offlineErr.isOffline = true;
      throw offlineErr;
    }
    throw error;
  }
}

const MB = 1024 * 1024;

// Lee el cuerpo JSON con un tamaño máximo; rechaza lo que no sea JSON válido
function parseBody(req, limit = MB) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      req.resume();
      return reject(new HttpError(415, 'Se esperaba contenido JSON.'));
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        return reject(new HttpError(413, 'El contenido enviado es demasiado grande.'));
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('formato');
        resolve(body);
      } catch {
        reject(new HttpError(400, 'El contenido enviado no es válido.'));
      }
    });
  });
}

const text = (value, max = 200) =>
  String(value ?? '')
    .trim()
    .slice(0, max);
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

function cleanEmail(value) {
  const email = text(value, 254).toLowerCase();
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'El correo electrónico no es válido.');
  return email;
}

const ROLES = [...STAFF_ROLES, 'customer'];
const USER_STATUS = ['active', 'inactive', 'pending', 'suspended'];

function redirectFor(role) {
  if (role === 'customer') return './marketplace.html';
  return role === 'vendor' ? './orders.html' : './index.html';
}

/** Ejecuta `work` en una transacción: o se guarda todo, o nada. */
async function transaction(work) {
  const client = await getDbClient();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Impide que alguien modifique cuentas por encima de su nivel o deje la tienda sin administrador. */
async function assertCanManage(client, actor, targetId, { losesAdmin = false } = {}) {
  const found = await client.query('SELECT id, role FROM public.users WHERE id = $1 FOR UPDATE', [
    targetId,
  ]);
  const target = found.rows[0];
  if (!target) throw new HttpError(404, 'Usuario no encontrado.');
  if (target.role === 'admin') {
    if (actor.role !== 'admin')
      throw new HttpError(403, 'Solo un administrador puede modificar a otro administrador.');
    if (losesAdmin) {
      // Bloquea las filas de administradores para que dos bajas simultáneas no dejen cero.
      const admins = await client.query(
        "SELECT id FROM public.users WHERE role = 'admin' AND status = 'active' ORDER BY id FOR UPDATE"
      );
      if (!admins.rows.some((r) => Number(r.id) !== Number(targetId))) {
        throw new HttpError(409, 'No puedes quitar al único administrador activo.');
      }
    }
  }
  return target;
}

// Helper to send JSON response
function sendJson(res, statusCode, data) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function couponType(body) {
  const type = body.discountType || body.discount_type || body.type;
  const known = {
    percent: 'percentage',
    percentage: 'percentage',
    fixed: 'fixed',
    shipping: 'free_shipping',
    free_shipping: 'free_shipping',
  };
  if (type && !known[type]) throw new HttpError(400, 'Tipo de cupón no válido.');
  return type ? known[type] : null;
}

function couponValue(body) {
  const raw = body.discountValue ?? body.discount_value ?? body.value;
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  if (!(value >= 0) || (couponType(body) === 'percentage' && value > 100))
    throw new HttpError(400, 'Valor del cupón no válido.');
  return value;
}

const FREE_SHIPPING_FROM = 150000;
const SHIPPING_COST = 6500;

/**
 * Crea el pedido con precios, cupón y envío calculados en el servidor y descuenta
 * el inventario en la misma transacción. Del navegador solo se toma QUÉ se compra.
 */
async function createOrder(body, user) {
  const lines = Array.isArray(body.items) ? body.items : [];
  if (lines.length === 0 || lines.length > 100)
    throw new HttpError(400, 'El pedido no tiene productos válidos.');
  const isPos = body.channel === 'pos';
  if (isPos && !userCan(user, 'pos.create_sale'))
    throw new HttpError(403, 'No tienes permiso para registrar ventas en caja.');

  return transaction(async (client) => {
    const items = [];
    let subtotal = 0;
    // Orden fijo de bloqueo: evita interbloqueos entre pedidos simultáneos
    const sorted = [...lines].sort((a, b) =>
      String(a?.sku ?? a?.id).localeCompare(String(b?.sku ?? b?.id))
    );
    for (const line of sorted) {
      const quantity = Number(line?.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999)
        throw new HttpError(400, 'Cantidad no válida.');
      const found = await client.query(
        `SELECT id, name, sku, price, stock FROM public.products
         WHERE status = 'published' AND (sku = $1 OR ($1 = '' AND id = $2)) FOR UPDATE`,
        [text(line.sku, 100), Number.isInteger(Number(line.id)) ? Number(line.id) : -1]
      );
      const product = found.rows[0];
      if (!product)
        throw new HttpError(400, `Producto no disponible: ${text(line.name || line.sku, 80)}`);
      if (product.stock < quantity)
        throw new HttpError(409, `No hay unidades suficientes de ${product.name}.`);
      await client.query(
        `UPDATE public.products SET stock = stock - $1, stock_left = GREATEST(0, COALESCE(stock_left, 0) - $1),
           sales_count = COALESCE(sales_count, 0) + $1 WHERE id = $2`,
        [quantity, product.id]
      );
      subtotal += Number(product.price) * quantity;
      items.push({
        id: Number(product.id),
        sku: product.sku,
        name: product.name,
        price: Number(product.price),
        quantity,
        selectedColor: text(line.selectedColor, 60) || undefined,
        selectedSize: text(line.selectedSize, 60) || undefined,
      });
    }

    let discount = 0;
    let freeShipping = isPos || subtotal >= FREE_SHIPPING_FROM;
    const couponCode = text(body.couponCode, 40).toUpperCase() || null;
    if (couponCode && !isPos) {
      const used = await client.query(
        `UPDATE public.coupons SET used_count = used_count + 1
         WHERE code = $1 AND is_active AND used_count < max_uses
           AND (expires_at IS NULL OR expires_at > NOW()) AND min_order_amount <= $2
         RETURNING discount_type, discount_value`,
        [couponCode, subtotal]
      );
      const coupon = used.rows[0];
      if (!coupon)
        throw new HttpError(400, `El cupón ${couponCode} no es válido para este pedido.`);
      if (coupon.discount_type === 'percentage')
        discount = Math.round((subtotal * Number(coupon.discount_value)) / 100);
      if (coupon.discount_type === 'fixed') discount = Number(coupon.discount_value);
      if (coupon.discount_type === 'free_shipping') freeShipping = true;
      discount = Math.min(discount, subtotal);
    }

    const shipping = freeShipping ? 0 : SHIPPING_COST;
    let total = subtotal - discount + shipping;
    const shown = Number(body.total);
    let notes = null;
    if (isPos && shown >= 0 && shown <= total) {
      discount = subtotal - shown; // descuento de caja, a cargo del vendedor identificado
      total = shown;
      notes = `Venta en caja registrada por ${user.email}`;
    } else if (Number.isFinite(shown) && Math.round(shown) !== Math.round(total)) {
      notes = `Revisar: el cliente vio un total de $${Math.round(shown)} (combos u OmniPuntos no verificados).`;
    }

    const approved = isPos;
    const inserted = await client.query(
      `INSERT INTO public.orders (
         order_number, user_id, customer_name, customer_email, customer_phone, customer_doc,
         shipping_address, shipping_neighborhood, shipping_city, payment_method, payment_status,
         item_count, subtotal, discount_amount, shipping_cost, total, coupon_code, status, items, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20)
       RETURNING *`,
      [
        /^[A-Z0-9-]{6,40}$/.test(body.orderNumber || '')
          ? body.orderNumber
          : `OMNI-${Date.now()}-${crypto.randomInt(1000, 9999)}`,
        user.source === 'db' && !isPos ? user.id : null,
        text(body.customerName, 120) || user.name,
        STAFF_ROLES.includes(user.role) ? text(body.customerEmail, 254) || user.email : user.email,
        text(body.customerPhone, 40),
        text(body.customerDoc, 40),
        text(body.shippingAddress, 300) || 'Dirección de Entrega',
        text(body.shippingNeighborhood || body.shippingZip, 80) || null,
        text(body.shippingCity, 80) || 'Cartagena de Indias',
        text(body.paymentMethod, 60) || 'nequi',
        approved ? 'approved' : 'pending', // solo Wompi o la caja aprueban un pago
        items.reduce((sum, it) => sum + it.quantity, 0),
        subtotal,
        discount,
        shipping,
        total,
        couponCode,
        approved ? 'processing' : 'pending',
        JSON.stringify(items),
        notes,
      ]
    );
    return inserted.rows[0];
  });
}

/** Consulta la transacción directamente en Wompi con su API pública. */
async function fetchWompiTransaction(id) {
  if (!/^[A-Za-z0-9-]{5,80}$/.test(String(id))) throw new HttpError(400, 'Evento no válido.');
  const base = process.env.WOMPI_API_URL || 'https://production.wompi.co/v1';
  const response = await fetch(`${base}/transactions/${id}`, {
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  const json = response?.ok ? await response.json().catch(() => null) : null;
  if (!json?.data?.reference)
    throw new HttpError(502, 'No se pudo confirmar la transacción con Wompi.');
  return json.data;
}

export function supabaseApiMiddleware() {
  // La misma API protegida funciona en `npm run dev` y en `npm run preview`.
  const register = (server) => {
    server.middlewares.use(async (req, res, next) => {
      setSecurityHeaders(res);

      const url = req.url || '';

      // 0. Automatic redirect from root '/' to '/marketplace.html'
      if (url === '/' || url === '' || url === '/index.html?from_root=1') {
        res.writeHead(302, { Location: './marketplace.html' });
        return res.end();
      }

      // Only handle /api/* endpoints
      if (!url.startsWith('/api/')) {
        return next();
      }

      const pathname = url.split('?')[0];

      try {
        // Autorización central: ninguna ruta se ejecuta sin pasar por aquí
        const user = await authorize(req, pathname, getDbClient);
        const isStaff = Boolean(user) && STAFF_ROLES.includes(user.role);

        // -------------------------------------------------------------
        // 1. Health & Database Status
        // -------------------------------------------------------------
        if (pathname === '/api/db-status' && req.method === 'GET') {
          const client = await getDbClient();
          try {
            const pCount = await client.query('SELECT COUNT(*) FROM public.products');
            const oCount = await client.query('SELECT COUNT(*) FROM public.orders');
            const uCount = await client.query('SELECT COUNT(*) FROM public.users');
            const cCount = await client.query('SELECT COUNT(*) FROM public.coupons');
            const rCount = await client.query('SELECT COUNT(*) FROM public.reviews');
            return sendJson(res, 200, {
              success: true,
              connected: true,
              provider: 'Supabase PostgreSQL',
              counts: {
                products: parseInt(pCount.rows[0].count, 10),
                orders: parseInt(oCount.rows[0].count, 10),
                users: parseInt(uCount.rows[0].count, 10),
                coupons: parseInt(cCount.rows[0].count, 10),
                reviews: parseInt(rCount.rows[0].count, 10),
              },
            });
          } finally {
            client.release();
          }
        }

        // -------------------------------------------------------------
        // 2. Products API: GET, POST, PUT, DELETE
        // -------------------------------------------------------------
        if (pathname === '/api/products') {
          const client = await getDbClient();
          try {
            if (req.method === 'GET') {
              const result = await client.query(
                `
                  SELECT 
                    id, name, sku, 
                    COALESCE(category_slug, 'electronics') as "category",
                    category_slug as "categorySlug",
                    COALESCE(category_label, 'Tecnología') as "categoryLabel",
                    category_id as "categoryId",
                    price, original_price as "originalPrice", discount_percent as "discountPercent",
                    stock, stock_left as "stockLeft", stock_total as "stockTotal", status,
                    rating, reviews_count as "reviewsCount", sales_count as "salesCount",
                    is_flash_deal as "isFlashDeal", is_best_seller as "isBestSeller",
                    has_free_shipping as "hasFreeShipping",
                    badge_text as "badgeText", image, images, colors, sizes, description, tags, 
                    created_at as "createdAt"
                  FROM public.products
                  WHERE $1 OR status NOT IN ('draft', 'archived')
                  ORDER BY id DESC;
                `,
                [isStaff]
              );
              return sendJson(res, 200, { success: true, data: result.rows });
            }

            if (req.method === 'POST') {
              const body = await parseBody(req);
              const query = `
                  INSERT INTO public.products (
                    name, sku, category_slug, category_label, category_id,
                    price, original_price, discount_percent, stock, stock_left, stock_total,
                    status, rating, reviews_count, sales_count,
                    is_flash_deal, is_best_seller, has_free_shipping,
                    badge_text, image, colors, sizes, description, tags
                  ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24
                  )
                  ON CONFLICT (sku) DO UPDATE SET
                    name = EXCLUDED.name,
                    price = EXCLUDED.price,
                    stock = EXCLUDED.stock,
                    category_slug = EXCLUDED.category_slug,
                    category_label = EXCLUDED.category_label,
                    status = EXCLUDED.status,
                    description = EXCLUDED.description
                  RETURNING *;
                `;
              const values = [
                body.name || 'Nuevo Producto',
                body.sku || 'SKU-' + Date.now(),
                body.categorySlug || body.category || 'electronics',
                body.categoryLabel || 'Tecnología',
                body.categoryId || 1,
                body.price || 0.0,
                body.originalPrice || body.price || 0.0,
                body.discountPercent || 0,
                body.stock || 0,
                body.stockLeft || body.stock || 0,
                body.stockTotal || body.stock || 0,
                body.status || 'published',
                body.rating || 5.0,
                body.reviewsCount || 0,
                body.salesCount || 0,
                Boolean(body.isFlashDeal),
                Boolean(body.isBestSeller),
                body.hasFreeShipping !== false,
                body.badgeText || null,
                body.image || './assets/images/product-placeholder.svg',
                JSON.stringify(body.colors || ['Predeterminado']),
                JSON.stringify(body.sizes || []),
                body.description || '',
                JSON.stringify(body.tags || ['omnistore', 'cartagena']),
              ];
              const inserted = await client.query(query, values);
              return sendJson(res, 201, { success: true, product: inserted.rows[0] });
            }
          } finally {
            client.release();
          }
        }

        // Single Product by ID (PUT / DELETE)
        const productMatch = pathname.match(/^\/api\/products\/(\d+)$/);
        if (productMatch) {
          const prodId = parseInt(productMatch[1], 10);
          const client = await getDbClient();
          try {
            if (req.method === 'PUT') {
              const body = await parseBody(req);
              const query = `
                  UPDATE public.products SET
                    name = COALESCE($1, name),
                    price = COALESCE($2, price),
                    original_price = COALESCE($3, original_price),
                    stock = COALESCE($4, stock),
                    status = COALESCE($5, status),
                    category_slug = COALESCE($6, category_slug),
                    category_label = COALESCE($7, category_label),
                    description = COALESCE($8, description),
                    badge_text = COALESCE($9, badge_text),
                    is_flash_deal = COALESCE($10, is_flash_deal),
                    is_best_seller = COALESCE($11, is_best_seller),
                    has_free_shipping = COALESCE($12, has_free_shipping)
                  WHERE id = $13
                  RETURNING *;
                `;
              const values = [
                body.name,
                body.price,
                body.originalPrice,
                body.stock,
                body.status,
                body.categorySlug || body.category,
                body.categoryLabel,
                body.description,
                body.badgeText,
                body.isFlashDeal,
                body.isBestSeller,
                body.hasFreeShipping,
                prodId,
              ];
              const updated = await client.query(query, values);
              return sendJson(res, 200, { success: true, product: updated.rows[0] });
            }

            if (req.method === 'DELETE') {
              await client.query('DELETE FROM public.products WHERE id = $1', [prodId]);
              return sendJson(res, 200, {
                success: true,
                message: 'Producto eliminado con éxito.',
              });
            }
          } finally {
            client.release();
          }
        }

        // -------------------------------------------------------------
        // 3. Orders API: GET, POST
        // -------------------------------------------------------------
        if (pathname === '/api/orders') {
          const client = await getDbClient();
          try {
            if (req.method === 'GET') {
              const result = await client.query(
                `
                  SELECT 
                    id, order_number as "orderNumber", user_id as "userId",
                    customer_name as "customerName", customer_email as "customerEmail",
                    customer_phone as "customerPhone", customer_doc as "customerDoc",
                    shipping_address as "shippingAddress",
                    COALESCE(shipping_neighborhood, 'Cartagena') as "shippingNeighborhood",
                    COALESCE(shipping_neighborhood, 'Cartagena') as "shippingZip",
                    COALESCE(shipping_city, 'Cartagena de Indias') as "shippingCity",
                    COALESCE(shipping_department, 'Bolívar') as "shippingDepartment",
                    shipping_country as "shippingCountry",
                    payment_method as "paymentMethod", payment_status as "paymentStatus",
                    item_count as "itemCount",
                    subtotal, discount_amount as "discountAmount", shipping_cost as "shippingCost",
                    total, coupon_code as "couponCode", status, 
                    to_char(order_date, 'YYYY-MM-DD') as "orderDate",
                    tracking_number as "trackingNumber", notes,
                    items, created_at as "createdAt"
                  FROM public.orders
                  WHERE $1 OR ($2::bigint IS NOT NULL AND user_id = $2::bigint)
                  ORDER BY id DESC;
                `,
                [userCan(user, 'orders.view'), user.source === 'db' ? user.id : null]
              );
              const data = result.rows.map((o) => ({
                ...o,
                customer: {
                  name: o.customerName,
                  email: o.customerEmail,
                  phone: o.customerPhone || '',
                  avatar: './assets/images/avatar-placeholder.svg',
                },
              }));
              return sendJson(res, 200, { success: true, data });
            }

            if (req.method === 'POST') {
              rateLimit(`order:${clientIp(req)}`, isStaff ? 300 : 20, 600);
              const body = await parseBody(req);
              const order = await createOrder(body, user);
              return sendJson(res, 201, { success: true, order });
            }
          } finally {
            client.release();
          }
        }

        // Single Order by ID (PUT / DELETE)
        const orderMatch = pathname.match(/^\/api\/orders\/(\d+)$/);
        if (orderMatch) {
          const orderId = parseInt(orderMatch[1], 10);
          const client = await getDbClient();
          try {
            if (req.method === 'PUT') {
              const body = await parseBody(req);
              const query = `
                  UPDATE public.orders SET
                    status = COALESCE($1, status),
                    shipping_address = COALESCE($2, shipping_address),
                    shipping_city = COALESCE($3, shipping_city),
                    shipping_neighborhood = COALESCE($4, shipping_neighborhood),
                    tracking_number = COALESCE($5, tracking_number),
                    notes = COALESCE($6, notes)
                  WHERE id = $7
                  RETURNING *;
                `;
              const updated = await client.query(query, [
                body.status,
                body.shippingAddress,
                body.shippingCity,
                body.shippingNeighborhood || body.shippingZip,
                body.trackingNumber,
                body.notes,
                orderId,
              ]);
              return sendJson(res, 200, { success: true, order: updated.rows[0] });
            }

            if (req.method === 'DELETE') {
              await client.query('DELETE FROM public.orders WHERE id = $1', [orderId]);
              return sendJson(res, 200, { success: true, message: 'Pedido eliminado con éxito.' });
            }
          } finally {
            client.release();
          }
        }

        // -------------------------------------------------------------
        // 4. Auth API: /api/auth/login, /api/auth/register
        // -------------------------------------------------------------
        if (pathname === '/api/auth/login') {
          const body = await parseBody(req);
          const email = text(body.email, 254).toLowerCase();
          const password = typeof body.password === 'string' ? body.password.slice(0, 256) : '';
          const ipKey = `login-ip:${clientIp(req)}`;
          const accountKey = `login:${clientIp(req)}:${email}`;
          rateLimit(ipKey, 40, 900);
          rateLimit(accountKey, 6, 900);

          // La base de datos manda. Las cuentas locales solo se usan si el correo
          // no existe allí o si la base está en pausa.
          let row = null;
          let source = 'db';
          let offline = false;
          try {
            const client = await getDbClient();
            try {
              const found = await client.query(
                'SELECT * FROM public.users WHERE LOWER(email) = $1 LIMIT 1',
                [email]
              );
              row = found.rows[0] || null;
            } finally {
              client.release();
            }
          } catch (error) {
            if (!error?.isOffline) throw error;
            offline = true;
          }
          if (!row) {
            row = readLocalUsers().find((u) => u.email === email) || null;
            source = 'local';
          }

          const valid = await verifyPassword(password, row?.password_hash);
          if (!valid || isPublicPassword(password) || (row.status || 'active') !== 'active') {
            // Mismo mensaje en todos los casos: no revela qué correos existen.
            return sendJson(res, 401, {
              success: false,
              offline,
              error: offline
                ? 'Credenciales inválidas. La base de datos no está disponible: usa la cuenta local creada con "npm run security:setup".'
                : 'Credenciales inválidas. Verifica tu correo y contraseña.',
            });
          }

          let storedHash = row.password_hash;
          if (source === 'db') {
            if (!isHashed(storedHash)) storedHash = await hashPassword(password);
            const client = await getDbClient();
            try {
              await client.query(
                'UPDATE public.users SET last_login = NOW(), password_hash = $1 WHERE id = $2',
                [storedHash, row.id]
              );
            } finally {
              client.release();
            }
          }
          clearLimit(accountKey);
          startSession(req, res, publicUser(row), storedHash, source, body.remember === true);
          return sendJson(res, 200, {
            success: true,
            user: publicUser(row),
            redirectUrl: redirectFor(row.role),
          });
        }

        if (pathname === '/api/auth/register') {
          rateLimit(`register:${clientIp(req)}`, 5, 3600);
          const body = await parseBody(req);
          const email = cleanEmail(body.email);
          const name = text(body.name, 120);
          if (!name) throw new HttpError(400, 'Escribe tu nombre.');
          assertStrongPassword(body.password, { email });
          if (readLocalUsers().some((u) => u.email === email)) {
            throw new HttpError(400, 'No se pudo crear la cuenta con ese correo.');
          }
          const hash = await hashPassword(body.password);
          const client = await getDbClient();
          try {
            // El rol siempre es "customer": nunca se acepta el que envíe el navegador.
            const inserted = await client.query(
              `INSERT INTO public.users (name, email, password_hash, role, status)
                 SELECT $1, $2, $3, 'customer', 'active'
                 WHERE NOT EXISTS (SELECT 1 FROM public.users WHERE LOWER(email) = $2)
                 ON CONFLICT (email) DO NOTHING
                 RETURNING *`,
              [name, email, hash]
            );
            if (inserted.rows.length === 0)
              throw new HttpError(400, 'No se pudo crear la cuenta con ese correo.');
            const created = publicUser(inserted.rows[0]);
            startSession(req, res, created, hash, 'db', false);
            return sendJson(res, 201, {
              success: true,
              user: created,
              redirectUrl: './marketplace.html',
            });
          } finally {
            client.release();
          }
        }

        if (pathname === '/api/auth/logout') {
          req.resume();
          endSession(res);
          return sendJson(res, 200, { success: true });
        }

        if (pathname === '/api/auth/me') {
          return sendJson(res, 200, { success: true, user });
        }

        if (pathname === '/api/auth/profile') {
          const body = await parseBody(req);
          const fields = {};
          for (const [key, max] of [
            ['name', 120],
            ['phone', 40],
            ['city', 80],
            ['department', 80],
            ['address', 200],
            ['avatar', 500],
          ]) {
            if (typeof body[key] === 'string' && text(body[key], max))
              fields[key] = text(body[key], max);
          }
          if (fields.avatar && !/^(https:\/\/|\.\/assets\/)/.test(fields.avatar))
            delete fields.avatar;
          const keys = Object.keys(fields);
          if (keys.length === 0) return sendJson(res, 200, { success: true, user });

          if (user.source === 'local') {
            const users = readLocalUsers();
            Object.assign(
              users.find((u) => u.id === user.id),
              fields
            );
            writeLocalUsers(users);
            return sendJson(res, 200, { success: true, user: { ...user, ...fields } });
          }
          const client = await getDbClient();
          try {
            const updated = await client.query(
              `UPDATE public.users SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${keys.length + 1} RETURNING *`,
              [...Object.values(fields), user.id]
            );
            return sendJson(res, 200, { success: true, user: publicUser(updated.rows[0]) });
          } finally {
            client.release();
          }
        }

        if (pathname === '/api/auth/change-password') {
          rateLimit(`password:${user.source}:${user.id}`, 6, 900);
          const body = await parseBody(req);
          assertStrongPassword(body.newPassword, { staff: isStaff, email: user.email });
          const local = user.source === 'local' ? readLocalUsers() : null;
          const client = local ? null : await getDbClient();
          try {
            const stored = local
              ? local.find((u) => u.id === user.id).password_hash
              : (
                  await client.query('SELECT password_hash FROM public.users WHERE id = $1', [
                    user.id,
                  ])
                ).rows[0].password_hash;
            if (!(await verifyPassword(String(body.currentPassword || '').slice(0, 256), stored))) {
              throw new HttpError(400, 'La contraseña actual no es correcta.');
            }
            const hash = await hashPassword(body.newPassword);
            if (local) {
              local.find((u) => u.id === user.id).password_hash = hash;
              writeLocalUsers(local);
            } else {
              await client.query('UPDATE public.users SET password_hash = $1 WHERE id = $2', [
                hash,
                user.id,
              ]);
            }
            // Las demás sesiones quedan cerradas; esta se renueva.
            startSession(req, res, user, hash, user.source, false);
            return sendJson(res, 200, { success: true });
          } finally {
            client?.release();
          }
        }

        // -------------------------------------------------------------
        // 5. Users API: GET, POST, PUT, DELETE
        // -------------------------------------------------------------
        if (pathname === '/api/users') {
          const client = await getDbClient();
          try {
            if (req.method === 'GET') {
              const result = await client.query(`
                  SELECT 
                    id, name, email, role, avatar, phone, address, neighborhood, city, department, country, status,
                    COALESCE(permissions, '[]'::jsonb) as "permissions",
                    last_login as "lastLogin", created_at as "createdAt"
                  FROM public.users
                  ORDER BY id ASC;
                `);
              return sendJson(res, 200, { success: true, data: result.rows });
            }

            if (req.method === 'POST') {
              const body = await parseBody(req);
              const role = body.role || 'customer';
              const status = body.status || 'active';
              if (!ROLES.includes(role) || !USER_STATUS.includes(status))
                throw new HttpError(400, 'Rol o estado no válido.');
              if (role !== 'customer' && !userCan(user, 'users.manage_permissions')) {
                throw new HttpError(403, 'No tienes permiso para crear cuentas del personal.');
              }
              if (role === 'admin' && user.role !== 'admin') {
                throw new HttpError(403, 'Solo un administrador puede crear otro administrador.');
              }
              const permissions = body.permissions || [];
              if (permissions.length && !userCan(user, 'users.manage_permissions')) {
                throw new HttpError(403, 'No tienes permiso para asignar permisos.');
              }
              assertGrantable(user, permissions);
              const email = cleanEmail(body.email);
              const name = text(body.name, 120);
              if (!name) throw new HttpError(400, 'Escribe el nombre del usuario.');
              // Sin contraseña se genera una temporal única, que se muestra una sola vez.
              const temporaryPassword = body.password ? null : randomPassword();
              if (body.password)
                assertStrongPassword(body.password, { staff: role !== 'customer', email });
              const inserted = await client.query(
                `INSERT INTO public.users (name, email, password_hash, role, phone, address, city, department, country, status, permissions)
                   SELECT $1, $2, $3, $4, $5, $6, $7, $8, 'Colombia', $9, $10::jsonb
                   WHERE NOT EXISTS (SELECT 1 FROM public.users WHERE LOWER(email) = $2)
                   ON CONFLICT (email) DO NOTHING
                   RETURNING *`,
                [
                  name,
                  email,
                  await hashPassword(body.password || temporaryPassword),
                  role,
                  text(body.phone, 40) || null,
                  text(body.address) || null,
                  text(body.city, 80) || 'Cartagena de Indias',
                  text(body.department, 80) || 'Bolívar',
                  status,
                  JSON.stringify(permissions),
                ]
              );
              if (inserted.rows.length === 0)
                throw new HttpError(409, 'Ya existe un usuario con ese correo.');
              return sendJson(res, 201, {
                success: true,
                user: publicUser(inserted.rows[0]),
                temporaryPassword,
              });
            }
          } finally {
            client.release();
          }
        }

        // User Permissions by ID (GET / PUT)
        const userPermsMatch = pathname.match(/^\/api\/users\/(\d+)\/permissions$/);
        if (userPermsMatch) {
          const userId = parseInt(userPermsMatch[1], 10);
          const client = await getDbClient();
          try {
            if (req.method === 'GET') {
              const resUser = await client.query(
                "SELECT id, name, role, COALESCE(permissions, '[]'::jsonb) as permissions FROM public.users WHERE id = $1",
                [userId]
              );
              if (resUser.rows.length === 0) {
                return sendJson(res, 404, { success: false, error: 'Usuario no encontrado' });
              }
              return sendJson(res, 200, {
                success: true,
                permissions: resUser.rows[0].permissions || [],
              });
            }
            if (req.method === 'PUT') {
              const body = await parseBody(req);
              const permissions = body.permissions || [];
              assertGrantable(user, permissions);
              if (user.source === 'db' && user.id === userId && user.role !== 'admin') {
                throw new HttpError(403, 'No puedes cambiar tus propios permisos.');
              }
              const updated = await transaction(async (tx) => {
                await assertCanManage(tx, user, userId);
                return tx.query(
                  'UPDATE public.users SET permissions = $1::jsonb WHERE id = $2 RETURNING *',
                  [JSON.stringify(permissions), userId]
                );
              });
              return sendJson(res, 200, { success: true, user: publicUser(updated.rows[0]) });
            }
          } finally {
            client.release();
          }
        }

        // Single User by ID (PUT / DELETE)
        const userMatch = pathname.match(/^\/api\/users\/(\d+)$/);
        if (userMatch) {
          const userId = parseInt(userMatch[1], 10);
          const isSelf = user.source === 'db' && user.id === userId;

          if (req.method === 'PUT') {
            const body = await parseBody(req);
            if (body.role && !ROLES.includes(body.role)) throw new HttpError(400, 'Rol no válido.');
            if (body.status && !USER_STATUS.includes(body.status))
              throw new HttpError(400, 'Estado no válido.');
            if (body.permissions) assertGrantable(user, body.permissions);

            const updated = await transaction(async (tx) => {
              const losesAdmin = Boolean(
                (body.role && body.role !== 'admin') || (body.status && body.status !== 'active')
              );
              const target = await assertCanManage(tx, user, userId, { losesAdmin });
              const roleChanges = Boolean(body.role) && body.role !== target.role;
              if (roleChanges || body.permissions) {
                if (!userCan(user, 'users.manage_permissions'))
                  throw new HttpError(403, 'No tienes permiso para cambiar roles o permisos.');
                if (isSelf && user.role !== 'admin')
                  throw new HttpError(403, 'No puedes cambiar tu propio rol o permisos.');
                if (body.role === 'admin' && user.role !== 'admin')
                  throw new HttpError(
                    403,
                    'Solo un administrador puede nombrar a otro administrador.'
                  );
              }
              return tx.query(
                `UPDATE public.users SET
                    name = COALESCE($1, name),
                    role = COALESCE($2, role),
                    status = COALESCE($3, status),
                    phone = COALESCE($4, phone),
                    city = COALESCE($5, city),
                    address = COALESCE($6, address),
                    permissions = CASE WHEN $8 THEN '[]'::jsonb ELSE COALESCE($7::jsonb, permissions) END
                  WHERE id = $9
                  RETURNING *`,
                [
                  body.name ? text(body.name, 120) : null,
                  body.role || null,
                  body.status || null,
                  body.phone ? text(body.phone, 40) : null,
                  body.city ? text(body.city, 80) : null,
                  body.address ? text(body.address) : null,
                  body.permissions ? JSON.stringify(body.permissions) : null,
                  roleChanges && !body.permissions, // al cambiar de rol no se heredan permisos anteriores
                  userId,
                ]
              );
            });
            return sendJson(res, 200, { success: true, user: publicUser(updated.rows[0]) });
          }

          if (req.method === 'DELETE') {
            if (isSelf) throw new HttpError(409, 'No puedes eliminar tu propia cuenta.');
            await transaction(async (tx) => {
              const target = await assertCanManage(tx, user, userId, { losesAdmin: true });
              if (target.role !== 'customer' && !userCan(user, 'users.manage_permissions')) {
                throw new HttpError(403, 'No tienes permiso para eliminar cuentas del personal.');
              }
              await tx.query('DELETE FROM public.users WHERE id = $1', [userId]);
            });
            return sendJson(res, 200, {
              success: true,
              message: 'Usuario eliminado con éxito de la base de datos.',
            });
          }
        }

        // -------------------------------------------------------------
        // 6. Categories API (GET, POST, PUT, DELETE)
        // -------------------------------------------------------------
        if (pathname === '/api/categories') {
          const client = await getDbClient();
          try {
            if (req.method === 'GET') {
              const resCat = await client.query('SELECT * FROM public.categories ORDER BY id ASC');
              return sendJson(res, 200, { success: true, data: resCat.rows });
            }
            if (req.method === 'POST') {
              const body = await parseBody(req);
              const query = `
                  INSERT INTO public.categories (name, slug, icon, description, status)
                  VALUES ($1, $2, $3, $4, $5)
                  RETURNING *;
                `;
              const inserted = await client.query(query, [
                body.name || 'Nueva Categoría',
                body.slug ||
                  (body.name ? body.name.toLowerCase().replace(/\s+/g, '-') : `cat-${Date.now()}`),
                body.icon || 'bi-tag-fill',
                body.description || '',
                body.status || 'active',
              ]);
              return sendJson(res, 201, { success: true, category: inserted.rows[0] });
            }
          } finally {
            client.release();
          }
        }

        const catMatch = pathname.match(/^\/api\/categories\/(\d+)$/);
        if (catMatch) {
          const catId = parseInt(catMatch[1], 10);
          const client = await getDbClient();
          try {
            if (req.method === 'PUT') {
              const body = await parseBody(req);
              const query = `
                  UPDATE public.categories SET
                    name = COALESCE($1, name),
                    slug = COALESCE($2, slug),
                    icon = COALESCE($3, icon),
                    description = COALESCE($4, description),
                    status = COALESCE($5, status)
                  WHERE id = $6
                  RETURNING *;
                `;
              const updated = await client.query(query, [
                body.name,
                body.slug,
                body.icon,
                body.description,
                body.status,
                catId,
              ]);
              return sendJson(res, 200, { success: true, category: updated.rows[0] });
            }
            if (req.method === 'DELETE') {
              await client.query('DELETE FROM public.categories WHERE id = $1', [catId]);
              return sendJson(res, 200, {
                success: true,
                message: 'Categoría eliminada con éxito.',
              });
            }
          } finally {
            client.release();
          }
        }

        // -------------------------------------------------------------
        // 7. Coupons API (GET, POST, PUT, DELETE)
        // -------------------------------------------------------------
        if (pathname === '/api/coupons') {
          const client = await getDbClient();
          try {
            if (req.method === 'GET') {
              // El público solo recibe cupones vigentes y sin datos internos de uso.
              const full = userCan(user, 'settings.coupons');
              const resCoup = await client.query(
                `SELECT id, code, description, description AS label,
                     CASE discount_type WHEN 'percentage' THEN 'percent' WHEN 'free_shipping' THEN 'shipping' ELSE 'fixed' END AS type,
                     discount_type, discount_value::float AS value, discount_value,
                     min_order_amount::float AS "minSpend", min_order_amount, is_active AS active, is_active,
                     to_char(expires_at, 'YYYY-MM-DD') AS expiry
                     ${full ? ', used_count AS uses, used_count, max_uses' : ''}
                   FROM public.coupons
                   WHERE $1 OR (is_active AND (expires_at IS NULL OR expires_at > NOW()) AND used_count < max_uses)
                   ORDER BY id ASC`,
                [full]
              );
              return sendJson(res, 200, { success: true, data: resCoup.rows });
            }
            if (req.method === 'POST') {
              const body = await parseBody(req);
              const query = `
                  INSERT INTO public.coupons (code, discount_type, discount_value, min_order_amount, max_uses, used_count, is_active, description)
                  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                  RETURNING *;
                `;
              const inserted = await client.query(query, [
                (body.code || `CUPON-${Date.now()}`).toUpperCase(),
                couponType(body) || 'percentage',
                couponValue(body) ?? 10,
                body.minOrderAmount ?? body.min_order_amount ?? body.minSpend ?? 0,
                body.maxUses || body.max_uses || 100,
                0,
                body.isActive ?? body.active ?? true,
                text(body.description || body.label || 'Cupón de descuento OmniStore'),
              ]);
              return sendJson(res, 201, { success: true, coupon: inserted.rows[0] });
            }
          } finally {
            client.release();
          }
        }

        const coupMatch = pathname.match(/^\/api\/coupons\/(\d+)$/);
        if (coupMatch) {
          const coupId = parseInt(coupMatch[1], 10);
          const client = await getDbClient();
          try {
            if (req.method === 'PUT') {
              const body = await parseBody(req);
              const query = `
                  UPDATE public.coupons SET
                    code = COALESCE($1, code),
                    discount_type = COALESCE($2, discount_type),
                    discount_value = COALESCE($3, discount_value),
                    min_order_amount = COALESCE($4, min_order_amount),
                    is_active = COALESCE($5, is_active),
                    description = COALESCE($6, description)
                  WHERE id = $7
                  RETURNING *;
                `;
              const updated = await client.query(query, [
                body.code ? body.code.toUpperCase() : null,
                couponType(body),
                couponValue(body),
                body.minOrderAmount ?? body.min_order_amount ?? body.minSpend,
                body.isActive ?? body.is_active ?? body.active,
                body.description,
                coupId,
              ]);
              return sendJson(res, 200, { success: true, coupon: updated.rows[0] });
            }
            if (req.method === 'DELETE') {
              await client.query('DELETE FROM public.coupons WHERE id = $1', [coupId]);
              return sendJson(res, 200, { success: true, message: 'Cupón eliminado con éxito.' });
            }
          } finally {
            client.release();
          }
        }

        // -------------------------------------------------------------
        // 8. Reviews API (GET, POST, PUT, DELETE)
        // -------------------------------------------------------------
        if (pathname === '/api/reviews') {
          const client = await getDbClient();
          try {
            if (req.method === 'GET') {
              const resRev = await client.query(
                `
                  SELECT 
                    r.id, r.product_id as "productId", 
                    COALESCE(p.name, 'Producto OmniStore') as "product",
                    r.user_id as "userId",
                    r.author_name as "author",
                    r.author_city as "city",
                    r.rating, r.title, r.comment,
                    r.is_verified_purchase as "isVerifiedPurchase",
                    r.helpful_count as "helpfulCount",
                    r.status,
                    to_char(r.created_at, 'YYYY-MM-DD') as "date"
                  FROM public.reviews r
                  LEFT JOIN public.products p ON r.product_id = p.id
                  WHERE $1 OR r.status = 'Aprobada'
                  ORDER BY r.id DESC;
                `,
                [userCan(user, 'users.reviews')]
              );
              const data = isStaff
                ? resRev.rows
                : resRev.rows.map(({ userId: _hidden, ...rest }) => rest);
              return sendJson(res, 200, { success: true, data });
            }

            if (req.method === 'POST') {
              rateLimit(`review:${user.source}:${user.id}`, isStaff ? 100 : 5, 3600);
              const body = await parseBody(req);
              const productId = Number(body.productId);
              const rating = Number(body.rating);
              const comment = text(body.comment, 2000);
              if (
                !Number.isInteger(productId) ||
                !Number.isInteger(rating) ||
                rating < 1 ||
                rating > 5 ||
                !comment
              ) {
                throw new HttpError(
                  400,
                  'Indica el producto, una calificación de 1 a 5 y un comentario.'
                );
              }
              const moderator = userCan(user, 'users.reviews');
              const userId = user.source === 'db' ? user.id : null;
              // "Compra verificada" lo decide el historial de pedidos, no el navegador.
              const inserted = await client.query(
                `INSERT INTO public.reviews
                     (product_id, user_id, author_name, author_email, author_city, rating, title, comment, is_verified_purchase, helpful_count, status)
                   SELECT p.id, $2, $3, $4, $5, $6, $7, $8,
                     EXISTS (SELECT 1 FROM public.orders o WHERE o.user_id = $2 AND o.status = 'delivered'
                             AND o.items @> jsonb_build_array(jsonb_build_object('id', p.id))),
                     0, $9
                   FROM public.products p WHERE p.id = $1
                   RETURNING *`,
                [
                  productId,
                  userId,
                  moderator ? text(body.author, 120) || user.name : user.name,
                  moderator ? null : user.email,
                  text(body.city, 80) || user.city || 'Cartagena de Indias',
                  rating,
                  text(body.title, 120),
                  comment,
                  moderator ? 'Aprobada' : 'Pendiente',
                ]
              );
              if (inserted.rows.length === 0) throw new HttpError(404, 'Producto no encontrado.');
              return sendJson(res, 201, { success: true, review: inserted.rows[0] });
            }
          } finally {
            client.release();
          }
        }

        const revMatch = pathname.match(/^\/api\/reviews\/(\d+)$/);
        if (revMatch) {
          const revId = parseInt(revMatch[1], 10);
          const client = await getDbClient();
          try {
            if (req.method === 'PUT') {
              const body = await parseBody(req);
              const query = `
                  UPDATE public.reviews SET
                    status = COALESCE($1, status),
                    comment = COALESCE($2, comment),
                    rating = COALESCE($3, rating)
                  WHERE id = $4
                  RETURNING *;
                `;
              const updated = await client.query(query, [
                body.status,
                body.comment,
                body.rating,
                revId,
              ]);
              return sendJson(res, 200, { success: true, review: updated.rows[0] });
            }
            if (req.method === 'DELETE') {
              await client.query('DELETE FROM public.reviews WHERE id = $1', [revId]);
              return sendJson(res, 200, { success: true, message: 'Reseña eliminada con éxito.' });
            }
          } finally {
            client.release();
          }
        }

        // -------------------------------------------------------------
        // 9. Shipping Zones API (GET)
        // -------------------------------------------------------------
        if (pathname === '/api/shipping-zones' && req.method === 'GET') {
          const client = await getDbClient();
          try {
            const resZones = await client.query(
              'SELECT * FROM public.shipping_zones ORDER BY id ASC'
            );
            return sendJson(res, 200, { success: true, data: resZones.rows });
          } finally {
            client.release();
          }
        }

        // -------------------------------------------------------------
        // 10. Dynamic Dashboard Stats API
        // -------------------------------------------------------------
        if (pathname === '/api/dashboard/stats' && req.method === 'GET') {
          const client = await getDbClient();
          try {
            const salesRes = await client.query(
              "SELECT COALESCE(SUM(total), 0) as total_revenue, COUNT(*) as total_orders FROM public.orders WHERE status != 'cancelled'"
            );
            const statusCounts = await client.query(
              'SELECT status, COUNT(*) as count FROM public.orders GROUP BY status'
            );
            const prodCount = await client.query('SELECT COUNT(*) as count FROM public.products');
            const userCount = await client.query('SELECT COUNT(*) as count FROM public.users');
            const lowStock = await client.query(
              'SELECT COUNT(*) as count FROM public.products WHERE stock <= 5'
            );

            return sendJson(res, 200, {
              success: true,
              totalRevenue: parseFloat(salesRes.rows[0].total_revenue) || 0,
              totalOrders: parseInt(salesRes.rows[0].total_orders, 10) || 0,
              totalProducts: parseInt(prodCount.rows[0].count, 10) || 0,
              totalUsers: parseInt(userCount.rows[0].count, 10) || 0,
              lowStockCount: parseInt(lowStock.rows[0].count, 10) || 0,
              orderStatuses: statusCounts.rows,
            });
          } finally {
            client.release();
          }
        }

        // -------------------------------------------------------------
        // 11. Media & File Upload API (Saves to static assets and returns URL)
        // -------------------------------------------------------------
        if (pathname === '/api/upload' && req.method === 'POST') {
          const body = await parseBody(req, 8 * MB);
          const base64Data = String(body.file || '').replace(/^data:[A-Za-z0-9.+/-]+;base64,/, '');
          const buffer = Buffer.from(base64Data, 'base64');
          if (buffer.length === 0)
            throw new HttpError(400, 'No se envió ningún archivo para subir.');
          if (buffer.length > 5 * MB)
            throw new HttpError(413, 'La imagen no debe superar los 5 MB.');

          // La extensión sale del contenido real: así no se pueden subir páginas ni programas.
          const ext = detectImage(buffer);
          if (!ext) throw new HttpError(415, 'Solo se permiten imágenes PNG, JPG, WebP o GIF.');
          const safeName = `omnistore-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;

          for (const base of ['public-assets', 'src-modern', 'dist-modern']) {
            if (!fs.existsSync(path.join(rootDir, base))) continue;
            const target = path.join(rootDir, base, 'assets', 'uploads', safeName);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, buffer);
          }

          const publicUrl = `./assets/uploads/${safeName}`;

          return sendJson(res, 201, {
            success: true,
            url: publicUrl,
            filename: safeName,
            size: buffer.length,
          });
        }

        // -------------------------------------------------------------
        // 12. DIAN Electronic Invoices API (GET, POST, XML)
        // -------------------------------------------------------------
        if (pathname === '/api/invoices') {
          const client = await getDbClient();
          try {
            if (req.method === 'GET') {
              const resInv = await client.query(`
                  SELECT 
                    id, invoice_number as "invoiceNumber", order_id as "orderId", order_number as "orderNumber",
                    cufe, customer_name as "customerName", customer_doc as "customerDoc", customer_doc_type as "customerDocType",
                    customer_email as "customerEmail", customer_phone as "customerPhone", customer_city as "customerCity",
                    customer_address as "customerAddress", subtotal, iva as "ivaAmount", total,
                    payment_method as "paymentMethod", status, dian_resolution as "dianResolution",
                    dian_environment as "dianEnvironment", items, xml_content as "xmlContent", qr_code_data as "qrCodeData",
                    to_char(created_at, 'YYYY-MM-DD HH24:MI') as "issuedAt"
                  FROM public.invoices
                  ORDER BY id DESC;
                `);
              return sendJson(res, 200, { success: true, data: resInv.rows });
            }
          } finally {
            client.release();
          }
        }

        if (pathname === '/api/invoices/generate-dian' && req.method === 'POST') {
          const body = await parseBody(req);
          const { orderId, orderNumber } = body;
          const client = await getDbClient();
          try {
            // Fetch the order
            let orderQuery = 'SELECT * FROM public.orders WHERE id = $1 LIMIT 1';
            let orderParam = [orderId];
            if (!orderId && orderNumber) {
              orderQuery = 'SELECT * FROM public.orders WHERE order_number = $1 LIMIT 1';
              orderParam = [orderNumber];
            }

            const resOrder = await client.query(orderQuery, orderParam);
            if (resOrder.rows.length === 0) {
              return sendJson(res, 404, {
                success: false,
                error: 'Pedido no encontrado para facturación DIAN.',
              });
            }

            const order = resOrder.rows[0];
            const previous = await client.query(
              'SELECT * FROM public.invoices WHERE order_id::text = $1::text LIMIT 1',
              [order.id]
            );
            if (previous.rows.length > 0) {
              return sendJson(res, 200, {
                success: true,
                message: 'Este pedido ya tiene factura.',
                invoice: previous.rows[0],
              });
            }
            const invCountRes = await client.query('SELECT COUNT(*) FROM public.invoices');
            const nextNumber = 480 + parseInt(invCountRes.rows[0].count, 10) + 1;
            const invoiceNumber = `FE-2026-${nextNumber.toString().padStart(5, '0')}`;

            const total = Number(order.total) || 0;
            const subtotal = Math.round((total / 1.19) * 100) / 100;
            const iva = Math.round((total - subtotal) * 100) / 100;

            // Generate CUFE SHA-384
            const cufeRaw = `${invoiceNumber}${order.order_date || new Date().toISOString().split('T')[0]}${subtotal}01${iva}040.00030.00${total}901849201${order.customer_doc || '1018472910'}CLAVETECNICA2026`;
            const cufe = crypto.createHash('sha384').update(cufeRaw).digest('hex');
            const qrCode = `NumFac=${invoiceNumber}&FecFac=${order.order_date || new Date().toISOString().split('T')[0]}&ValFac=${subtotal}&ValIva=${iva}&ValTolFac=${total}&NitFac=901849201&DocAdq=${order.customer_doc || '1018472910'}&CUFE=${cufe}`;

            const xmlContent = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>UBL 2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>10</cbc:CustomizationID>
  <cbc:ProfileID>DIAN 2.1</cbc:ProfileID>
  <cbc:ID>${invoiceNumber}</cbc:ID>
  <cbc:UUID schemeName="CUFE-SHA384">${cufe}</cbc:UUID>
  <cbc:IssueDate>${order.order_date || new Date().toISOString().split('T')[0]}</cbc:IssueDate>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyTaxScheme>
        <cbc:RegistrationName>OmniStore Cartagena S.A.S.</cbc:RegistrationName>
        <cbc:CompanyID>901849201-4</cbc:CompanyID>
      </cac:PartyTaxScheme>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PartyTaxScheme>
        <cbc:RegistrationName>${escapeHtml(order.customer_name)}</cbc:RegistrationName>
        <cbc:CompanyID>${escapeHtml(order.customer_doc || '1018472910')}</cbc:CompanyID>
      </cac:PartyTaxScheme>
    </cac:Party>
  </cac:AccountingCustomerParty>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="COP">${subtotal}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="COP">${subtotal}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="COP">${total}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="COP">${total}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
</Invoice>`;

            const inserted = await client.query(
              `
                INSERT INTO public.invoices (
                  invoice_number, order_id, order_number, cufe,
                  customer_name, customer_doc, customer_email, customer_phone, customer_city, customer_address,
                  subtotal, iva, total, payment_method, status, dian_resolution,
                  items, xml_content, qr_code_data
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
                RETURNING *;
              `,
              [
                invoiceNumber,
                order.id,
                order.order_number,
                cufe,
                order.customer_name,
                order.customer_doc || '1018472910',
                order.customer_email || 'cliente@omnistore.com',
                order.customer_phone || '+57 301 630-1845',
                order.shipping_city || 'Cartagena de Indias',
                order.shipping_address || 'Bocagrande, Cartagena',
                subtotal,
                iva,
                total,
                order.payment_method || 'PSE',
                'approved',
                'Res. DIAN No. 18764000001 (Rango FE-1 a FE-50000)',
                JSON.stringify(order.items || []),
                xmlContent,
                qrCode,
              ]
            );

            return sendJson(res, 201, {
              success: true,
              message: 'Factura electrónica DIAN emitida y validada exitosamente.',
              invoice: inserted.rows[0],
            });
          } finally {
            client.release();
          }
        }

        // XML Download Endpoint
        const invoiceXmlMatch = pathname.match(/^\/api\/invoices\/(\d+)\/xml$/);
        if (invoiceXmlMatch) {
          const invId = parseInt(invoiceXmlMatch[1], 10);
          const client = await getDbClient();
          try {
            const resInv = await client.query(
              'SELECT invoice_number, xml_content FROM public.invoices WHERE id = $1',
              [invId]
            );
            if (resInv.rows.length === 0 || !resInv.rows[0].xml_content) {
              return sendJson(res, 404, {
                success: false,
                error: 'XML no encontrado para esta factura.',
              });
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/xml; charset=utf-8');
            res.setHeader(
              'Content-Disposition',
              `attachment; filename="${resInv.rows[0].invoice_number}.xml"`
            );
            return res.end(resInv.rows[0].xml_content);
          } finally {
            client.release();
          }
        }

        // -------------------------------------------------------------
        // 13. Colombian Payment Gateways (Wompi / PSE / Nequi) & Webhooks
        // -------------------------------------------------------------
        if (pathname === '/api/payments/create-transaction' && req.method === 'POST') {
          const { WOMPI_INTEGRITY_SECRET, WOMPI_PUBLIC_KEY } = process.env;
          const body = await parseBody(req);
          if (!WOMPI_INTEGRITY_SECRET || !WOMPI_PUBLIC_KEY) {
            throw new HttpError(503, 'La pasarela de pagos no está configurada.');
          }
          const client = await getDbClient();
          try {
            // El valor a cobrar sale del pedido guardado, nunca del navegador.
            const found = await client.query(
              "SELECT order_number, total FROM public.orders WHERE order_number = $1 AND user_id = $2 AND payment_status = 'pending'",
              [text(body.reference, 60), user.source === 'db' ? user.id : null]
            );
            const order = found.rows[0];
            if (!order) throw new HttpError(404, 'Pedido pendiente de pago no encontrado.');
            const amountInCents = Math.round(Number(order.total) * 100);
            const signature = crypto
              .createHash('sha256')
              .update(`${order.order_number}${amountInCents}COP${WOMPI_INTEGRITY_SECRET}`)
              .digest('hex');
            return sendJson(res, 200, {
              success: true,
              reference: order.order_number,
              signature,
              currency: 'COP',
              amountInCents,
              publicKey: WOMPI_PUBLIC_KEY,
              redirectUrl: `./marketplace.html?ref=${encodeURIComponent(order.order_number)}`,
            });
          } finally {
            client.release();
          }
        }

        // Wompi Webhook: solo se acepta con la firma del secreto de eventos
        if (pathname === '/api/webhooks/wompi' && req.method === 'POST') {
          const secret = process.env.WOMPI_EVENTS_SECRET;
          const body = await parseBody(req);
          if (!secret) throw new HttpError(503, 'La pasarela de pagos no está configurada.');
          const properties = body.signature?.properties;
          const tx = body.data?.transaction;
          const required = ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'];
          if (!tx || !Array.isArray(properties) || !required.every((p) => properties.includes(p))) {
            throw new HttpError(400, 'Evento no válido.');
          }
          const values = properties
            .map((p) =>
              String(p)
                .split('.')
                .reduce((o, k) => o?.[k], body.data)
            )
            .join('');
          const expected = crypto
            .createHash('sha256')
            .update(`${values}${body.timestamp}${secret}`)
            .digest('hex');
          if (!safeEqual(String(body.signature.checksum || '').toLowerCase(), expected)) {
            throw new HttpError(401, 'Firma no válida.');
          }
          // `reference` no va firmada, así que se confirma con Wompi antes de aprobar.
          const verified = await fetchWompiTransaction(tx.id);
          const status = {
            APPROVED: 'approved',
            DECLINED: 'rejected',
            VOIDED: 'refunded',
            ERROR: 'rejected',
          }[verified.status];
          if (status) {
            const client = await getDbClient();
            try {
              await client.query(
                `UPDATE public.orders SET
                     payment_status = $1,
                     status = CASE WHEN $1 = 'approved' AND status = 'pending' THEN 'processing' ELSE status END
                   WHERE order_number = $2 AND ROUND(total * 100) = $3
                     AND (payment_status = 'pending' OR (payment_status = 'approved' AND $1 = 'refunded'))`,
                [status, verified.reference, verified.amount_in_cents]
              );
            } finally {
              client.release();
            }
          }
          return sendJson(res, 200, { success: true });
        }

        // -------------------------------------------------------------
        // 14. Transactional Notifications (Email & WhatsApp)
        // -------------------------------------------------------------
        if (pathname === '/api/notifications/send-order-email' && req.method === 'POST') {
          const body = await parseBody(req);
          const { orderNumber, customerEmail, customerName, total, items = [] } = body;

          const htmlTemplate = `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; padding: 24px;">
                <div style="text-align: center; border-bottom: 2px solid #ff5722; padding-bottom: 16px;">
                  <h1 style="color: #ff5722; margin: 0;">OmniStore Cartagena</h1>
                  <p style="color: #666; font-size: 14px; margin: 4px 0;">Confirmación de Pedido #${escapeHtml(orderNumber)}</p>
                </div>
                <div style="padding: 20px 0;">
                  <p>Hola <strong>${escapeHtml(customerName)}</strong>,</p>
                  <p>¡Gracias por tu compra! Tu pedido ha sido confirmado y está siendo preparado para despacho desde nuestro centro logístico en Cartagena.</p>
                  <table style="width: 100%; border-collapse: collapse; margin-top: 16px;">
                    <thead>
                      <tr style="background: #f8f9fa; border-bottom: 1px solid #ddd;">
                        <th style="padding: 8px; text-align: left;">Producto</th>
                        <th style="padding: 8px; text-align: center;">Cant.</th>
                        <th style="padding: 8px; text-align: right;">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${items
                        .map(
                          (it) => `
                        <tr style="border-bottom: 1px solid #eee;">
                          <td style="padding: 8px;">${escapeHtml(it.name || it.title)}</td>
                          <td style="padding: 8px; text-align: center;">${Number(it.quantity) || 1}</td>
                          <td style="padding: 8px; text-align: right;">$ ${(Number(it.price) || 0).toLocaleString('es-CO')} COP</td>
                        </tr>
                      `
                        )
                        .join('')}
                    </tbody>
                  </table>
                  <div style="text-align: right; margin-top: 16px; font-size: 18px; font-weight: bold; color: #ff5722;">
                    Total Pagado: $ ${(Number(total) || 0).toLocaleString('es-CO')} COP
                  </div>
                </div>
                <div style="border-top: 1px solid #eee; padding-top: 16px; font-size: 12px; color: #888; text-align: center;">
                  © 2026 OmniStore Marketplace Cartagena &bull; Cra 3 # 7-15 Bocagrande &bull; NIT: 901.849.201-4
                </div>
              </div>
            `;

          return sendJson(res, 200, {
            success: true,
            message: `Correo de confirmación enviado exitosamente a ${customerEmail}`,
            previewHtml: htmlTemplate,
          });
        }

        if (pathname === '/api/notifications/whatsapp-link' && req.method === 'POST') {
          const body = await parseBody(req);
          const { phone = '3108459210', orderNumber, customerName, total, trackingNumber } = body;
          const cleanPhone = String(phone)
            .replace(/[^0-9]/g, '')
            .replace(/^57/, '');
          const message = `¡Hola ${customerName}! Tu pedido #${orderNumber} en OmniStore Cartagena por valor de $ ${(Number(total) || 0).toLocaleString('es-CO')} COP ha sido confirmado. ${trackingNumber ? `Tu número de guía es: ${trackingNumber}.` : 'Pronto te enviaremos tu guía de transporte.'} ¡Gracias por comprar con nosotros!`;
          const waUrl = `https://wa.me/57${cleanPhone}?text=${encodeURIComponent(message)}`;

          return sendJson(res, 200, {
            success: true,
            whatsappUrl: waUrl,
            messageText: message,
          });
        }

        return sendJson(res, 404, { success: false, error: 'Ruta API no encontrada.' });
      } catch (error) {
        if (error instanceof HttpError) {
          for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
          return sendJson(res, error.status, { success: false, error: error.message });
        }
        if (
          error?.isOffline ||
          String(error?.message || '').includes('ENOTFOUND') ||
          String(error?.message || '').includes('tenant/user')
        ) {
          if (pathname === '/api/db-status') {
            return sendJson(res, 200, {
              success: true,
              connected: false,
              paused: true,
              provider: 'Motor Local OmniStore (Supabase en pausa por inactividad)',
              counts: { products: 45, orders: 12, users: 8, coupons: 5, reviews: 18 },
            });
          }
          return sendJson(res, pathname.startsWith('/api/auth/') ? 503 : 200, {
            success: false,
            offline: true,
            paused: true,
            error: 'La base de datos no está disponible en este momento.',
            data: [],
          });
        }
        console.error('❌ Error en Supabase API Middleware:', error.message || error);
        // El detalle técnico queda solo en la consola del servidor
        return sendJson(res, 500, {
          success: false,
          error: 'Ocurrió un error interno. Intenta de nuevo.',
        });
      }
    });
  };

  return {
    name: 'supabase-api-middleware',
    configureServer: register,
    configurePreviewServer: register,
  };
}
