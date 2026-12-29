// Carga las variables privadas desde el archivo .env de la raíz del proyecto.
// Las contraseñas nunca deben escribirse en el código: .env está excluido de Git.
import fs from 'node:fs';

const envFile = new URL('../.env', import.meta.url);

if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  }
}

const url = process.env.DATABASE_URL || '';

// El valor de ejemplo de .env.example no es una conexión real.
export const connectionString = /TU_CONTRASE|tu-proyecto/.test(url) ? '' : url;

/**
 * TLS de la conexión. Con DATABASE_CA_FILE (certificado que se descarga en
 * Supabase > Database > SSL) se verifica la identidad del servidor.
 */
export function sslOptions() {
  if (/@(localhost|127\.0\.0\.1)[:/]/.test(connectionString)) return false;
  const ca = process.env.DATABASE_CA_FILE;
  if (ca) return { ca: fs.readFileSync(ca, 'utf8'), rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

// Para scripts de consola: detiene la ejecución si falta la conexión.
export function requireConnectionString() {
  if (!connectionString) {
    console.error('❌ Falta DATABASE_URL. Agrégala en el archivo .env (ver .env.example).');
    process.exit(1);
  }
  return connectionString;
}
