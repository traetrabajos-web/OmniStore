import pg from 'pg';
import { requireConnectionString } from './load-env.mjs';

const connectionString = requireConnectionString();

async function main() {
  const client = new pg.Client({
    connectionString,
    ssl: { rejectUnauthorized: false }
  });

  try {
    await client.connect();
    console.log('Connected to Supabase PostgreSQL!');

    // Ensure permissions column exists on users
    await client.query(`ALTER TABLE public.users ADD COLUMN IF NOT EXISTS permissions JSONB DEFAULT '[]'::jsonb;`);
    console.log('Verified column permissions on public.users');

    const tables = ['users', 'products', 'orders', 'categories', 'coupons', 'reviews', 'shipping_zones'];
    for (const t of tables) {
      const res = await client.query(`
        SELECT column_name, data_type, is_nullable
        FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = $1
        ORDER BY ordinal_position;
      `, [t]);
      console.log(`\n=== TABLE: ${t} ===`);
      res.rows.forEach(r => {
        console.log(`  - ${r.column_name} (${r.data_type})`);
      });
    }

  } catch (err) {
    console.error('Error:', err);
  } finally {
    await client.end();
  }
}

main();
