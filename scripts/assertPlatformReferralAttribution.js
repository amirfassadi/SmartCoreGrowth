import assert from "node:assert/strict";
import pg from "pg";

const connectionString = process.env.GROWTH_TEST_ADMIN_URL;
const personId = process.env.EXPECTED_PERSON_ID;
const referrerId = process.env.EXPECTED_REFERRER_ID;
const competingReferrerId = process.env.EXPECTED_COMPETING_REFERRER_ID;
const platformId = process.env.EXPECTED_PLATFORM_ID;
const expectAbsent = process.env.EXPECT_NO_PLATFORM_ATTRIBUTION === "true";
if (!connectionString || !personId || !platformId || !expectAbsent && !referrerId) {
  throw new Error("Isolated Growth attribution assertion inputs are incomplete");
}

const client = new pg.Client({ connectionString });
try {
  await client.connect();
  if (expectAbsent) {
    const result = await client.query(
      `SELECT count(*)::int AS count
       FROM growth.referral_attributions
       WHERE context_type = 'PLATFORM_PERSON_ACQUISITION'
         AND subject_type = 'PERSON'
         AND subject_id = $1
         AND target_platform_id = $2`,
      [personId, platformId],
    );
    assert.equal(result.rows[0].count, 0);
    console.log("G10 PostgreSQL PASS: no platform attribution was created for the invalid referral.");
  } else {
    let row;
    for (let attempt = 0; attempt < 80; attempt++) {
      const result = await client.query(
        `SELECT revision.referrer_id, evidence.occurred_at AS accepted_at
       FROM growth.referral_attributions attribution
       JOIN growth.referral_attribution_revisions revision
         ON revision.attribution_id = attribution.id
        AND revision.revision = attribution.current_revision
       JOIN growth.referral_attribution_evidence evidence
         ON evidence.attribution_id = attribution.id
       WHERE attribution.context_type = 'PLATFORM_PERSON_ACQUISITION'
         AND attribution.subject_type = 'PERSON'
         AND attribution.subject_id = $1
         AND attribution.target_platform_id = $2
         AND evidence.fact_type = 'INVITATION_ACCEPTED'
       ORDER BY evidence.recorded_at DESC LIMIT 1`,
        [personId, platformId],
      );
      row = result.rows[0];
      if (row) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(row, "Identity's accepted referral did not reach Growth PostgreSQL");
    const count = await client.query(
      `SELECT count(*)::int AS count
       FROM growth.referral_attributions
       WHERE context_type = 'PLATFORM_PERSON_ACQUISITION'
         AND subject_type = 'PERSON' AND subject_id = $1 AND target_platform_id = $2`,
      [personId, platformId],
    );
    assert.equal(count.rows[0].count, 1);
    const current = await client.query(
      `SELECT revision.referrer_id
       FROM growth.referral_attributions attribution
       JOIN growth.referral_attribution_revisions revision
         ON revision.attribution_id = attribution.id
        AND revision.revision = attribution.current_revision
       WHERE attribution.context_type = 'PLATFORM_PERSON_ACQUISITION'
         AND attribution.subject_type = 'PERSON'
         AND attribution.subject_id = $1 AND attribution.target_platform_id = $2`,
      [personId, platformId],
    );
    assert.equal(current.rows[0]?.referrer_id, referrerId);
    assert.ok(row.accepted_at instanceof Date);
    if (competingReferrerId) {
      const evidence = await client.query(
        `SELECT invitation.referrer_id AS invitation_referrer_id,
                invitation_event.resolution AS invitation_resolution,
                attribution_evidence.resolution AS evidence_resolution,
                revision.referrer_id AS current_referrer_id
         FROM growth.referral_invitation_events invitation_event
         JOIN growth.referral_attribution_evidence attribution_evidence
           ON attribution_evidence.source_system = invitation_event.source_system
          AND attribution_evidence.source_event_id = invitation_event.source_event_id
         JOIN growth.referral_attributions attribution
           ON attribution.id = attribution_evidence.attribution_id
         JOIN growth.referral_invitations invitation
           ON invitation.id = invitation_event.invitation_id
         JOIN growth.referral_attribution_revisions revision
           ON revision.attribution_id = attribution.id
          AND revision.revision = attribution.current_revision
         WHERE invitation_event.subject_id = $1
           AND invitation_event.event_type = 'INVITATION_ACCEPTED'
           AND invitation.referrer_id = ANY($3::uuid[])
           AND revision.referrer_id = $2`,
        [personId, referrerId, [referrerId, competingReferrerId]],
      );
      assert.equal(evidence.rows.length, 2, "Both primary and competing invitation events must be retained");
      const byReferrer = new Map(evidence.rows.map((item) => [item.invitation_referrer_id, item]));
      assert.deepEqual([...byReferrer.keys()].sort(), [referrerId, competingReferrerId].sort());
      assert.deepEqual(byReferrer.get(referrerId), {
        invitation_referrer_id: referrerId,
        invitation_resolution: "PRIMARY",
        evidence_resolution: "PRIMARY",
        current_referrer_id: referrerId,
      });
      assert.deepEqual(byReferrer.get(competingReferrerId), {
        invitation_referrer_id: competingReferrerId,
        invitation_resolution: "CONFLICT",
        evidence_resolution: "COMPETING",
        current_referrer_id: referrerId,
      });
      assert.notEqual(referrerId, competingReferrerId);
    }
    console.log("G10 PostgreSQL PASS: platform attribution is stable and accepted referral evidence is retained.");
  }
} finally {
  await client.end();
}
