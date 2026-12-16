import pg from "pg";

const adminUrl = process.env.GROWTH_ADMIN_DATABASE_URL;
const migrationPassword = process.env.GROWTH_MIGRATION_PASSWORD;
const runtimePassword = process.env.GROWTH_RUNTIME_PASSWORD;
if (!adminUrl || !migrationPassword || !runtimePassword) {
  throw new Error("Local Growth PostgreSQL provisioning configuration is incomplete");
}

function literal(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

async function ensureRole(client, name, clauses) {
  const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [name]);
  if (existing.rowCount === 0) await client.query(`CREATE ROLE ${name} ${clauses}`);
  else await client.query(`ALTER ROLE ${name} ${clauses}`);
}

const pool = new pg.Pool({ connectionString: adminUrl, max: 1 });
try {
  const client = await pool.connect();
  try {
    const { rows } = await client.query(`
      SELECT current_user = 'p01_admin' AS is_admin, r.rolsuper
      FROM pg_roles r WHERE r.rolname = current_user
    `);
    if (!rows[0]?.is_admin || !rows[0].rolsuper) {
      throw new Error("Growth local provisioning requires the dedicated P01 administrator");
    }

    await ensureRole(client, "smartcore_growth_runtime",
      "NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS");
    await ensureRole(client, "smartcore_growth_migrator",
      `LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${literal(migrationPassword)}`);
    await ensureRole(client, "smartcore_growth_runtime_login",
      `LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${literal(runtimePassword)}`);
    await client.query("GRANT smartcore_growth_runtime TO smartcore_growth_runtime_login");

    for (const database of ["smartcore_growth_dev", "smartcore_growth_test"]) {
      const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
      if (exists.rowCount === 0) {
        await client.query(`CREATE DATABASE ${database} OWNER smartcore_growth_migrator`);
        console.log(`Created ${database}`);
      } else {
        await client.query(`ALTER DATABASE ${database} OWNER TO smartcore_growth_migrator`);
        console.log(`Preserved ${database}`);
      }
    }
    console.log("Provisioned restricted local Growth migration and runtime roles.");
  } finally {
    client.release();
  }
} catch (error) {
  console.error(`Growth local PostgreSQL provisioning failed (${error.code ?? error.name}).`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
