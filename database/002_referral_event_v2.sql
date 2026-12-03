ALTER TABLE growth.referral_source_events
    DROP CONSTRAINT referral_source_events_schema_version_check;
ALTER TABLE growth.referral_source_events
    ADD CONSTRAINT referral_source_events_schema_version_check CHECK (schema_version IN (1, 2)),
    ADD COLUMN invitation_purpose text
        CHECK (invitation_purpose IS NULL OR invitation_purpose IN ('CUSTOMER', 'STAFF'));

ALTER TABLE growth.referral_invitations
    ADD COLUMN invitation_purpose text
        CHECK (invitation_purpose IS NULL OR invitation_purpose IN ('CUSTOMER', 'STAFF'));

ALTER TABLE growth.referral_source_events
    ADD CONSTRAINT referral_source_events_v2_invitation_purpose CHECK (
        schema_version <> 2
        OR event_type NOT IN ('INVITATION_CREATED', 'INVITATION_ACCEPTED', 'INVITATION_REVOKED', 'INVITATION_EXPIRED')
        OR (context_type = 'BUSINESS_PERSON_INTRODUCTION' AND invitation_purpose IS NOT NULL)
        OR (context_type <> 'BUSINESS_PERSON_INTRODUCTION' AND invitation_purpose IS NULL)
    );
