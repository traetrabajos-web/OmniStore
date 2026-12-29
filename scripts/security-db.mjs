// npm run security:db
// Protege la base de datos: cierra el acceso público, cifra las contraseñas que
// estén en texto plano y reemplaza las que se publicaron en GitHub.
// Todo ocurre en una transacción: si algo falla, no cambia nada.
import fs from 'node:fs';
import pg from 'pg';
import { requireConnectionString, sslOptions } from './load-env.mjs';
import { hashPassword, isHashed, isPublicPassword, randomPassword } from '../server/security.js';

const client = new pg.Client({
  connectionString: requireConnectionString(),
  ssl: sslOptions(),
  connectionTimeoutMillis: 15000,
});

try {
  await client.connect();
} catch (error) {
  console.error(`❌ No se pudo conectar: ${error.message}`);
  console.error('   Revisa DATABASE_URL en .env y que el proyecto de Supabase no esté en pausa.');
  process.exit(1);
}

try {
  await client.query('BEGIN');
  await client.query(
    fs.readFileSync(new URL('../supabase-seguridad.sql', import.meta.url), 'utf8')
  );

  const { rows } = await client.query(
    'SELECT id, email, role, password_hash FROM public.users ORDER BY id FOR UPDATE'
  );
  const replaced = [];
  let hashed = 0;
  for (const user of rows) {
    if (isHashed(user.password_hash) || user.password_hash === '!') continue;
    let password = user.password_hash;
    if (!password || isPublicPassword(password)) {
      password = randomPassword();
      replaced.push([user.email, user.role, password]);
    }
    await client.query('UPDATE public.users SET password_hash = $1 WHERE id = $2', [
      await hashPassword(password),
      user.id,
    ]);
    hashed += 1;
  }

  // Cuentas de ejemplo sin contraseña: solo se activa el administrador
  const admin = rows.find((u) => u.password_hash === '!' && u.role === 'admin');
  if (admin) {
    const password = randomPassword();
    await client.query('UPDATE public.users SET password_hash = $1 WHERE id = $2', [
      await hashPassword(password),
      admin.id,
    ]);
    replaced.push([admin.email, admin.role, password]);
  }

  await client.query('COMMIT');
  console.log('✅ Acceso público cerrado: solo se puede leer el catálogo publicado.');
  console.log(`✅ Contraseñas cifradas: ${hashed}`);
  if (replaced.length > 0) {
    console.log('\n🔑 Contraseñas nuevas (guárdalas ahora: no se vuelven a mostrar):\n');
    for (const [email, role, password] of replaced)
      console.log(`   ${email.padEnd(32)} ${role.padEnd(11)} ${password}`);
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(`❌ No se aplicó ningún cambio: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
