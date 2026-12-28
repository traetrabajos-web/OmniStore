import pg from 'pg';
import { requireConnectionString } from './load-env.mjs';

const connectionString = requireConnectionString();

async function checkSecrets() {
  const client = new pg.Client({
    connectionString,
    ssl: { rejectUnauthorized: false }
  });

  try {
    await client.connect();
    
    // Check vault
    try {
      const res = await client.query('SELECT * FROM vault.decrypted_secrets;');
      console.log('Vault secrets:', res.rows);
    } catch (e) {
      console.log('Vault check:', e.message);
    }

  } catch (e) {
    console.error(e);
  } finally {
    await client.end();
  }
}

checkSecrets();
