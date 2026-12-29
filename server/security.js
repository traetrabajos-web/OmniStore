// ==============================================================================
// OmniStore - Seguridad del servidor
// Contraseñas, sesiones, límites de intentos y autorización de cada ruta.
// Regla de oro: lo que no está permitido explícitamente aquí, se rechaza.
// ==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import '../scripts/load-env.mjs';
import {
  STAFF_ROLES,
  resolvePermissions,
  userCan,
} from '../src-modern/scripts/utils/role-permissions.js';

const scrypt = promisify(crypto.scrypt);

export { STAFF_ROLES, resolvePermissions, userCan };

export class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

// ------------------------------------------------------------------ Contraseñas

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export const isHashed = (stored) => /^scrypt\$\d+\$/.test(stored || '');

const safeEqual = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
export { safeEqual };

const DUMMY_HASH = await hashPassword(crypto.randomBytes(16).toString('hex'));

/** Compara en tiempo constante. Sin usuario hace el mismo trabajo, para no revelar si existe. */
export async function verifyPassword(password, stored) {
  if (stored && !isHashed(stored)) {
    await scrypt(password, 'relleno', 32, SCRYPT);
    return safeEqual(password, stored);
  }
  const [, n, salt, key] = (stored || DUMMY_HASH).split('$');
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, {
    ...SCRYPT,
    N: Number(n),
  });
  return crypto.timingSafeEqual(actual, expected) && Boolean(stored);
}

/** Contraseñas de demostración que estuvieron publicadas en GitHub: ya no valen. */
export const isPublicPassword = (p) => /^(admin|vendor|cliente|omni|valeria)\*2026$/i.test(p || '');

export function assertStrongPassword(password, { staff = false, email = '' } = {}) {
  const min = staff ? 12 : 8;
  if (typeof password !== 'string' || password.length < min || password.length > 128) {
    throw new HttpError(400, `La contraseña debe tener entre ${min} y 128 caracteres.`);
  }
  const lower = password.toLowerCase();
  if (
    isPublicPassword(password) ||
    /^(.)\1+$/.test(password) ||
    /^(12345678|password|contrase|qwerty)/.test(lower) ||
    (email && lower === email.toLowerCase())
  ) {
    throw new HttpError(400, 'Esa contraseña es demasiado fácil de adivinar. Usa otra.');
  }
}

export const randomPassword = () => crypto.randomBytes(12).toString('base64url');

// -------------------------------------------------------------- Cuentas locales
// Creadas con `npm run security:setup`. Permiten entrar si la base de datos está
// en pausa. El archivo no se sube a Git y Vite se niega a servirlo (.env.*).

const LOCAL_USERS_FILE = new URL('../.env.users.local', import.meta.url);

export function readLocalUsers() {
  try {
    return JSON.parse(fs.readFileSync(LOCAL_USERS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

export function writeLocalUsers(users) {
  fs.writeFileSync(LOCAL_USERS_FILE, `${JSON.stringify(users, null, 2)}\n`, { mode: 0o600 });
}

// --------------------------------------------------------------------- Sesiones
// Cookie firmada y HttpOnly: el JavaScript de la página no puede leerla. El rol
// NO viaja en ella; se consulta de nuevo en cada petición, así que suspender a
// un usuario o cambiarle la contraseña cierra sus sesiones al instante.

const COOKIE = 'omni_session';
const HOUR = 3600;
let secret = process.env.SESSION_SECRET || '';
if (secret.length < 32) {
  secret = crypto.randomBytes(32).toString('hex');
  console.warn(
    '⚠️  [OmniStore] Falta SESSION_SECRET: las sesiones se cerrarán al reiniciar. Ejecuta: npm run security:setup'
  );
}

const sign = (data) => crypto.createHmac('sha256', secret).update(data).digest('base64url');
const fingerprint = (hash) => sign(`fp:${hash}`).slice(0, 16);

function isHttps(req) {
  return (
    Boolean(req.socket?.encrypted) ||
    (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-proto'] === 'https')
  );
}

export function startSession(req, res, user, passwordHash, source, remember) {
  const staff = STAFF_ROLES.includes(user.role);
  const ttl = staff || !remember ? 12 * HOUR : 30 * 24 * HOUR;
  const payload = Buffer.from(
    JSON.stringify({
      id: user.id,
      src: source,
      fp: fingerprint(passwordHash),
      exp: Math.floor(Date.now() / 1000) + ttl,
    })
  ).toString('base64url');
  const parts = [`${COOKIE}=${payload}.${sign(payload)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (remember) parts.push(`Max-Age=${ttl}`);
  if (isHttps(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function endSession(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
}

function readToken(req) {
  const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw) return null;
  const [payload, mac] = raw.slice(COOKIE.length + 1).split('.');
  if (!payload || !mac || !safeEqual(mac, sign(payload))) return null;
  try {
    const token = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return token.exp > Date.now() / 1000 ? token : null;
  } catch {
    return null;
  }
}

/** Usuario de la sesión, leído de nuevo de su origen. `null` si no hay sesión válida. */
export async function currentUser(req, getDbClient) {
  const token = readToken(req);
  if (!token) return null;

  let row;
  if (token.src === 'local') {
    row = readLocalUsers().find((u) => u.id === token.id);
  } else {
    const client = await getDbClient();
    try {
      const result = await client.query('SELECT * FROM public.users WHERE id = $1', [token.id]);
      row = result.rows[0];
    } finally {
      client.release();
    }
  }
  if (!row || (row.status || 'active') !== 'active') return null;
  if (!safeEqual(token.fp, fingerprint(row.password_hash))) return null;
  return { ...publicUser(row), source: token.src };
}

/** Datos del usuario que sí pueden salir del servidor. */
export function publicUser(row) {
  const fields = [
    'id',
    'name',
    'email',
    'role',
    'avatar',
    'phone',
    'address',
    'neighborhood',
    'city',
    'department',
    'country',
    'status',
  ];
  const user = Object.fromEntries(fields.map((f) => [f, row[f] ?? null]));
  user.id = Number(row.id);
  user.permissions = Array.isArray(row.permissions) ? row.permissions : [];
  return user;
}

// ----------------------------------------------------------- Límite de intentos

const buckets = new Map();

export function clientIp(req) {
  if (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']) {
    return String(req.headers['x-forwarded-for']).split(',').pop().trim();
  }
  return req.socket?.remoteAddress || 'desconocida';
}

/** Suma un intento y lanza 429 si se supera `max` dentro de `seconds`. */
export function rateLimit(key, max, seconds) {
  const now = Date.now();
  if (buckets.size > 5000) {
    for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k);
  }
  let bucket = buckets.get(key);
  if (!bucket || bucket.reset < now) {
    bucket = { count: 0, reset: now + seconds * 1000 };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > max) {
    const wait = Math.ceil((bucket.reset - now) / 1000);
    throw new HttpError(
      429,
      `Demasiados intentos. Espera ${Math.ceil(wait / 60)} minuto(s) y vuelve a probar.`,
      {
        'Retry-After': String(wait),
      }
    );
  }
}

export const clearLimit = (key) => buckets.delete(key);

// ----------------------------------------------------------------- Autorización
// 'public' = cualquiera · 'auth' = con sesión · otro valor = permiso necesario.

const RULES = [
  ['POST', /^\/api\/auth\/(login|register|logout)$/, 'public'],
  ['GET', /^\/api\/auth\/me$/, 'auth'],
  ['PUT', /^\/api\/auth\/profile$/, 'auth'],
  ['POST', /^\/api\/auth\/change-password$/, 'auth'],

  ['GET', /^\/api\/db-status$/, 'settings.view'],
  ['GET', /^\/api\/dashboard\/stats$/, 'dashboard.view'],

  ['GET', /^\/api\/(products|categories|coupons|reviews|shipping-zones)$/, 'public'],
  ['POST', /^\/api\/products$/, 'products.create'],
  ['PUT', /^\/api\/products\/\d+$/, 'products.edit'],
  ['DELETE', /^\/api\/products\/\d+$/, 'products.delete'],
  ['POST', /^\/api\/categories$/, 'products.create'],
  ['PUT', /^\/api\/categories\/\d+$/, 'products.edit'],
  ['DELETE', /^\/api\/categories\/\d+$/, 'products.delete'],

  // Con sesión: el personal ve todos los pedidos y el cliente solo los suyos.
  ['GET', /^\/api\/orders$/, 'auth'],
  ['POST', /^\/api\/orders$/, 'auth'],
  ['PUT', /^\/api\/orders\/\d+$/, 'orders.edit_status'],
  ['DELETE', /^\/api\/orders\/\d+$/, 'orders.delete'],

  ['GET', /^\/api\/users$/, 'users.view'],
  ['POST', /^\/api\/users$/, 'users.create'],
  ['GET', /^\/api\/users\/\d+\/permissions$/, 'users.manage_permissions'],
  ['PUT', /^\/api\/users\/\d+\/permissions$/, 'users.manage_permissions'],
  ['PUT', /^\/api\/users\/\d+$/, 'users.edit'],
  ['DELETE', /^\/api\/users\/\d+$/, 'users.delete'],

  ['POST', /^\/api\/coupons$/, 'settings.coupons'],
  ['PUT', /^\/api\/coupons\/\d+$/, 'settings.coupons'],
  ['DELETE', /^\/api\/coupons\/\d+$/, 'settings.coupons'],

  ['POST', /^\/api\/reviews$/, 'auth'],
  ['PUT', /^\/api\/reviews\/\d+$/, 'users.reviews'],
  ['DELETE', /^\/api\/reviews\/\d+$/, 'users.reviews'],

  ['POST', /^\/api\/upload$/, ['products.create', 'products.edit', 'files.upload']],

  ['GET', /^\/api\/invoices$/, 'reports.dian'],
  ['POST', /^\/api\/invoices\/generate-dian$/, ['reports.dian', 'pos.create_sale']],
  ['GET', /^\/api\/invoices\/\d+\/xml$/, 'reports.dian'],

  ['POST', /^\/api\/payments\/create-transaction$/, 'auth'],
  ['POST', /^\/api\/webhooks\/wompi$/, 'public'], // se valida con la firma de Wompi

  ['POST', /^\/api\/notifications\/(send-order-email|whatsapp-link)$/, 'orders.edit_status'],
];

/** Comprueba la petición completa. Devuelve el usuario (o null en rutas públicas). */
export async function authorize(req, pathname, getDbClient) {
  const rule = RULES.find(([method, regex]) => method === req.method && regex.test(pathname));
  if (!rule) throw new HttpError(404, 'Ruta API no encontrada.');
  const need = rule[2];
  const isWebhook = pathname.startsWith('/api/webhooks/');

  // Peticiones que modifican datos: solo desde la propia página (anti-CSRF).
  if (req.method !== 'GET' && !isWebhook) {
    const { origin, host } = req.headers;
    let sameOrigin = req.headers['sec-fetch-site'] !== 'cross-site';
    if (origin) {
      try {
        sameOrigin = sameOrigin && new URL(origin).host === host;
      } catch {
        sameOrigin = false;
      }
    }
    if (!sameOrigin) throw new HttpError(403, 'Origen no permitido.');
  }

  rateLimit(`api:${clientIp(req)}`, 600, 60);

  let user = null;
  try {
    user = await currentUser(req, getDbClient);
  } catch (error) {
    if (need !== 'public') throw error;
  }
  if (need === 'public') return user;
  if (!user) throw new HttpError(401, 'Debes iniciar sesión.');
  if (need === 'auth') return user;
  if (![].concat(need).some((permission) => userCan(user, permission))) {
    throw new HttpError(403, 'No tienes permiso para realizar esta acción.');
  }
  return user;
}

/** Permisos que `actor` puede conceder: solo existentes y que él mismo tenga. */
export function assertGrantable(actor, permissions) {
  if (!Array.isArray(permissions) || permissions.length > 100) {
    throw new HttpError(400, 'Lista de permisos no válida.');
  }
  for (const permission of permissions) {
    if (typeof permission !== 'string' || !/^[a-z]+\.[a-z_]+$/.test(permission)) {
      throw new HttpError(400, 'Permiso no válido.');
    }
    if (!userCan(actor, permission)) {
      throw new HttpError(403, `No puedes conceder un permiso que no tienes: ${permission}`);
    }
  }
}

// --------------------------------------------------------------------- Archivos

/** Tipo real de la imagen según su contenido (no según el nombre). */
export function detectImage(buffer) {
  const hex = buffer.subarray(0, 12).toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) return '.png';
  if (hex.startsWith('ffd8ff')) return '.jpg';
  if (hex.startsWith('474946383761') || hex.startsWith('474946383961')) return '.gif';
  if (hex.startsWith('52494646') && hex.slice(16) === '57454250') return '.webp';
  return null;
}

export const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

export function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), payment=()');
  res.setHeader(
    'Content-Security-Policy',
    "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"
  );
}
