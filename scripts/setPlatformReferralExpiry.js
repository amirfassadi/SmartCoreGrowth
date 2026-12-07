import pg from "pg";

const databaseUrl = process.env.GROWTH_TEST_ADMIN_URL;
const invitationId = process.env.REFERRAL_INVITATION_ID;
const offsetSeconds = Number(process.env.REFERRAL_EXPIRY_OFFSET_SECONDS);

if (!databaseUrl || !/^growth-[0-9a-f-]{36}$/i.test(invitationId ?? "")
  || !Number.isInteger(offsetSeconds) || offsetSeconds < -300 || offsetSeconds > 300) {
  throw new Error("A dedicated Growth test database, invitation ID and bounded expiry offset are required.");
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
try {
  const database = await pool.query("SELECT current_database() AS name");
  if (database.rows[0]?.name !== "smartcore_growth_test") {
    throw new Error("Referral expiry fixtures are restricted to smartcore_growth_test.");
  }
  const updated = await pool.query(
    `UPDATE growth.referral_invitations invitation
     SET expires_at = clock_timestamp() + $2 * interval '1 second'
     FROM growth.platform_referral_capabilities capability
     WHERE invitation.source_system = 'GROWTH_REFERRAL'
       AND invitation.source_invitation_id = $1
       AND invitation.context_type = 'PLATFORM_PERSON_ACQUISITION'
       AND invitation.target_business_id IS NULL
       AND capability.invitation_id = invitation.id
       AND capability.accepted_at IS NULL
       AND capability.revoked_at IS NULL
     RETURNING invitation.expires_at`,
    [invitationId, offsetSeconds],
  );
  if (updated.rowCount !== 1) throw new Error("The isolated platform referral fixture was not eligible.");
  process.stdout.write(JSON.stringify({ expiresAt: updated.rows[0].expires_at.toISOString() }) + "\n");
} finally {
  await pool.end();
}
