// Carga la conexión a PostgreSQL desde el archivo .env de la raíz del proyecto.
// La contraseña nunca debe escribirse en el código: .env está excluido de Git.
import fs from 'node:fs';

const envFile = new URL('../.env', import.meta.url);

if (!process.env.DATABASE_URL && fs.existsSync(envFile)) {
  const match = fs.readFileSync(envFile, 'utf8').match(/^\s*DATABASE_URL\s*=\s*(.*?)\s*$/m);
  if (match) process.env.DATABASE_URL = match[1].replace(/^(['"])(.*)\1$/, '$2');
}

export const connectionString = process.env.DATABASE_URL || '';

// Para scripts de consola: detiene la ejecución si falta la conexión.
export function requireConnectionString() {
  if (!connectionString) {
    console.error('❌ Falta DATABASE_URL. Agrégala en el archivo .env (ver .env.example).');
    process.exit(1);
  }
  return connectionString;
}
