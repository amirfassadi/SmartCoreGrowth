import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const connectionString = process.env.GROWTH_MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error("GROWTH_MIGRATION_DATABASE_URL is required");

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../database");
const migrations = (await readdir(directory))
  .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
  .sort();
if (!migrations.length) throw new Error("No versioned Growth migrations were found");

const pool = new pg.Pool({ connectionString, max: 1 });
try {
  const client = await pool.connect();
  try {
    const result = await client.query(`
      SELECT current_user AS role, r.rolsuper, r.rolbypassrls, r.rolcreatedb,
             r.rolcreaterole, r.rolreplication, r.rolcanlogin
      FROM pg_roles r WHERE r.rolname = current_user
    `);
    const migrator = result.rows[0];
    if (!migrator || migrator.role !== "smartcore_growth_migrator"
      || migrator.rolsuper || migrator.rolbypassrls || migrator.rolcreatedb
      || migrator.rolcreaterole || migrator.rolreplication || !migrator.rolcanlogin) {
      throw new Error("Migrations require the restricted smartcore_growth_migrator role");
    }

    const roles = await client.query(`
      SELECT runtime.rolsuper, runtime.rolbypassrls, runtime.rolcanlogin,
             login.rolsuper AS login_super, login.rolbypassrls AS login_bypass,
             login.rolcreatedb AS login_createdb, login.rolcreaterole AS login_createrole,
             login.rolreplication AS login_replication, login.rolcanlogin AS login_enabled,
             login.rolinherit AS login_inherit,
             pg_has_role(login.oid, runtime.oid, 'member') AS is_member
      FROM pg_roles runtime
      JOIN pg_roles login ON login.rolname = 'smartcore_growth_runtime_login'
      WHERE runtime.rolname = 'smartcore_growth_runtime'
    `);
    const runtime = roles.rows[0];
    if (!runtime || runtime.rolsuper || runtime.rolbypassrls || runtime.rolcanlogin
      || runtime.login_super || runtime.login_bypass || runtime.login_createdb
      || runtime.login_createrole || runtime.login_replication || !runtime.login_enabled
      || !runtime.login_inherit
      || !runtime.is_member) {
      throw new Error("Restricted Growth runtime roles are not provisioned correctly");
    }

    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_advisory_xact_lock(740901)");
      await client.query("CREATE SCHEMA IF NOT EXISTS growth");
      await client.query(`
        CREATE TABLE IF NOT EXISTS growth.schema_versions (
          version integer PRIMARY KEY,
          filename text NOT NULL,
          checksum text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
        )
      `);
      for (const filename of migrations) {
        const version = Number(filename.slice(0, 3));
        const sql = await readFile(path.join(directory, filename), "utf8");
        const checksum = createHash("sha256").update(sql).digest("hex");
        const prior = await client.query(
          "SELECT filename, checksum FROM growth.schema_versions WHERE version = $1",
          [version],
        );
        if (prior.rowCount === 1) {
          if (prior.rows[0].filename !== filename || prior.rows[0].checksum !== checksum) {
            throw new Error(`Applied migration ${version} has changed; add a forward migration`);
          }
          console.log(`Already applied ${filename}`);
          continue;
        }
        await client.query(sql);
        await client.query(
          "INSERT INTO growth.schema_versions (version, filename, checksum) VALUES ($1,$2,$3)",
          [version, filename, checksum],
        );
        console.log(`Applied ${filename}`);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
} catch (error) {
  console.error(`Growth migration failed (${error.code ?? error.name}).`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
