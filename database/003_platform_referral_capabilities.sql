BEGIN;

CREATE TABLE growth.platform_referral_capabilities (
    invitation_id uuid PRIMARY KEY REFERENCES growth.referral_invitations(id),
    target_platform_id uuid NOT NULL,
    token_digest bytea NOT NULL UNIQUE CHECK (octet_length(token_digest) = 32),
    revoked_at timestamptz,
    accepted_person_id uuid,
    accepted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((accepted_person_id IS NULL) = (accepted_at IS NULL))
);

CREATE INDEX platform_referral_capabilities_platform
    ON growth.platform_referral_capabilities (target_platform_id, created_at);

ALTER TABLE growth.platform_referral_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE growth.platform_referral_capabilities FORCE ROW LEVEL SECURITY;

CREATE POLICY platform_referral_capabilities_scope
    ON growth.platform_referral_capabilities
    USING (
        target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), '')
        AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
        AND NULLIF(current_setting('growth.source_system', true), '') IN ('GROWTH_REFERRAL', 'IDENTITY')
    )
    WITH CHECK (
        target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), '')
        AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
        AND NULLIF(current_setting('growth.source_system', true), '') IN ('GROWTH_REFERRAL', 'IDENTITY')
    );

GRANT SELECT, INSERT ON growth.platform_referral_capabilities TO smartcore_growth_runtime;
GRANT UPDATE (revoked_at, accepted_person_id, accepted_at)
    ON growth.platform_referral_capabilities TO smartcore_growth_runtime;
REVOKE DELETE, TRUNCATE ON growth.platform_referral_capabilities FROM smartcore_growth_runtime;

COMMIT;
