// npm run test:security
// Con el servidor encendido, comprueba que un visitante sin sesión no pueda leer
// ni modificar nada privado. No cambia datos: todas las peticiones deben fallar.
// Otra dirección: npm run test:security -- http://localhost:4173
const base = process.argv[2] || 'http://localhost:3000';
const json = { 'Content-Type': 'application/json' };

const privateRoutes = [
  ['GET', '/api/users'],
  ['GET', '/api/orders'],
  ['GET', '/api/invoices'],
  ['GET', '/api/invoices/1/xml'],
  ['GET', '/api/dashboard/stats'],
  ['GET', '/api/db-status'],
  ['GET', '/api/auth/me'],
  ['POST', '/api/products'],
  ['PUT', '/api/products/0'],
  ['DELETE', '/api/products/0'],
  ['POST', '/api/categories'],
  ['DELETE', '/api/categories/0'],
  ['POST', '/api/orders'],
  ['PUT', '/api/orders/0'],
  ['DELETE', '/api/orders/0'],
  ['POST', '/api/users'],
  ['PUT', '/api/users/0'],
  ['PUT', '/api/users/0/permissions'],
  ['DELETE', '/api/users/0'],
  ['POST', '/api/coupons'],
  ['DELETE', '/api/coupons/0'],
  ['POST', '/api/reviews'],
  ['DELETE', '/api/reviews/0'],
  ['POST', '/api/upload'],
  ['POST', '/api/invoices/generate-dian'],
  ['POST', '/api/payments/create-transaction'],
  ['POST', '/api/notifications/send-order-email'],
];

let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? '✅' : '❌'} ${label}`);
  if (!ok) failures += 1;
};

try {
  for (const [method, path] of privateRoutes) {
    const res = await fetch(base + path, {
      method,
      headers: json,
      body: method === 'GET' ? undefined : '{}',
    });
    check(res.status === 401, `${method} ${path} → ${res.status}`);
  }
  const forged = await fetch(`${base}/api/users`, {
    headers: { Cookie: 'omni_session=e30.falsa' },
  });
  check(forged.status === 401, `Sesión falsificada → ${forged.status}`);
  const cross = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { ...json, Origin: 'https://sitio-malicioso.example' },
    body: '{}',
  });
  check(cross.status === 403, `Petición desde otro sitio web → ${cross.status}`);
  const page = await fetch(`${base}/marketplace.html`);
  check(page.headers.get('x-frame-options') === 'DENY', 'Cabeceras de seguridad presentes');
  check(!page.headers.get('access-control-allow-origin'), 'Sin acceso para otros sitios (CORS)');
} catch (error) {
  console.error(
    `❌ No se pudo conectar con ${base}. ¿Está encendido "npm run dev"? (${error.message})`
  );
  process.exit(1);
}

console.log(failures ? `\n❌ ${failures} comprobación(es) fallaron.` : '\n✅ Todo correcto.');
process.exit(failures ? 1 : 0);
