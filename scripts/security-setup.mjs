// npm run security:setup
// Prepara este computador: crea la clave que firma las sesiones y las cuentas
// locales de respaldo (sirven cuando la base de datos está en pausa).
// Para generar contraseñas nuevas: npm run security:setup -- --reset
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  hashPassword,
  randomPassword,
  readLocalUsers,
  writeLocalUsers,
} from '../server/security.js';

const envFile = new URL('../.env', import.meta.url);
const env = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';

if (/^\s*SESSION_SECRET\s*=\s*\S{32,}/m.test(env)) {
  console.log('✅ SESSION_SECRET ya existe en .env');
} else {
  const clean = env.replace(/^\s*SESSION_SECRET\s*=.*\r?\n?/m, '').trimEnd();
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(
    envFile,
    `${clean}${clean ? '\n\n' : ''}# Firma de las sesiones. No la compartas.\nSESSION_SECRET=${secret}\n`,
    { mode: 0o600 }
  );
  console.log('✅ SESSION_SECRET creado en .env');
}

if (readLocalUsers().length > 0 && !process.argv.includes('--reset')) {
  console.log('✅ Las cuentas locales ya existen. Para cambiar sus contraseñas:');
  console.log('   npm run security:setup -- --reset');
} else {
  const accounts = [
    { id: 900001, name: 'Administrador local', email: 'admin@omnistore.local', role: 'admin' },
    { id: 900002, name: 'Vendedor local', email: 'vendedor@omnistore.local', role: 'vendor' },
    { id: 900003, name: 'Cliente local', email: 'cliente@omnistore.local', role: 'customer' },
  ];
  const lines = [];
  const users = [];
  for (const account of accounts) {
    const password = randomPassword();
    users.push({
      ...account,
      status: 'active',
      permissions: [],
      password_hash: await hashPassword(password),
    });
    lines.push(`   ${account.email.padEnd(28)} ${password}`);
  }
  writeLocalUsers(users);
  console.log('\n🔑 Cuentas locales (guárdalas ahora: no se vuelven a mostrar):\n');
  console.log(lines.join('\n'));
}
console.log('\nReinicia el servidor (npm run dev) para aplicar los cambios.');
