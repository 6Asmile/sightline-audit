import pg from 'pg';

const { Client } = pg;
const [command, socket, adminUser] = process.argv.slice(2);
const { PGUSER: appUser, PGDATABASE: database, PGPASSWORD: password } = process.env;

async function withClient(config, action) {
  const client = new Client({ connectionTimeoutMillis: 5000, ...config });
  await client.connect();
  try {
    return await action(client);
  } finally {
    await client.end();
  }
}

if (command === 'bootstrap') {
  await withClient({ host: socket, user: adminUser, database: 'postgres' }, async (client) => {
    await client.query('SELECT pg_advisory_lock(530205432)');
    const role = await client.query(
      `SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS ddl
       WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)`,
      [appUser, password],
    );
    if (role.rowCount) await client.query(role.rows[0].ddl);

    const db = await client.query(
      `SELECT format('CREATE DATABASE %I OWNER %I', $1::text, $2::text) AS ddl
       WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)`,
      [database, appUser],
    );
    if (db.rowCount) await client.query(db.rows[0].ddl);
  });
} else if (command === 'check') {
  await withClient({}, async (client) => {
    const { rows } = await client.query(`
      SELECT current_database() AS database, current_user AS role,
             current_setting('server_version') AS version, rolsuper AS superuser
      FROM pg_roles WHERE rolname = current_user
    `);
    console.log(JSON.stringify(rows[0]));
  });
} else {
  throw new Error('Unknown PostgreSQL client command');
}
