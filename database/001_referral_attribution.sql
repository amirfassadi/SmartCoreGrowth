CREATE SCHEMA IF NOT EXISTS growth;

CREATE TABLE growth.referral_source_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_system text NOT NULL
        CHECK (source_system IN ('IDENTITY','BUSINESS','GROWTH_REFERRAL','GROWTH_STEWARD','LEGACY_IMPORTER')),
    source_event_id text NOT NULL CHECK (length(source_event_id) BETWEEN 1 AND 200),
    schema_version smallint NOT NULL CHECK (schema_version = 1),
    event_type text NOT NULL CHECK (event_type IN (
        'INVITATION_CREATED','INVITATION_ACCEPTED','INVITATION_REVOKED','INVITATION_EXPIRED',
        'PERSON_REGISTERED','BUSINESS_REGISTERED','BUSINESS_RELATIONSHIP_ESTABLISHED',
        'INTRODUCER_APPROVED','DIRECT_ACQUISITION_RECORDED','LEGACY_ATTRIBUTION_IMPORTED',
        'ATTRIBUTION_CORRECTED'
    )),
    context_type text NOT NULL CHECK (context_type IN (
        'PLATFORM_PERSON_ACQUISITION','BUSINESS_PERSON_INTRODUCTION','PLATFORM_BUSINESS_ACQUISITION'
    )),
    subject_type text NOT NULL CHECK (subject_type IN ('PERSON','BUSINESS')),
    subject_id uuid,
    target_platform_id uuid NOT NULL,
    target_business_id uuid,
    source_invitation_id text CHECK (source_invitation_id IS NULL OR length(source_invitation_id) BETWEEN 1 AND 200),
    source_invitation_system text CHECK (source_invitation_system IN ('IDENTITY','BUSINESS','GROWTH_REFERRAL')),
    invitation_expires_at timestamptz,
    referrer_type text CHECK (referrer_type IN ('PERSON','BUSINESS')),
    referrer_id uuid,
    sender_actor_id uuid,
    sponsor_business_id uuid,
    acquisition_mode text CHECK (acquisition_mode IN ('DIRECT','REFERRED','UNKNOWN_LEGACY')),
    relationship_status text CHECK (relationship_status IN ('PendingApproval','Active','Rejected','Suspended')),
    occurred_at timestamptz,
    evidence_source text NOT NULL CHECK (length(evidence_source) BETWEEN 1 AND 80),
    evidence_reference text NOT NULL CHECK (length(evidence_reference) BETWEEN 1 AND 200),
    correction_attribution_id uuid,
    correction_actor_id uuid,
    correction_reason text CHECK (correction_reason IS NULL OR length(correction_reason) BETWEEN 1 AND 500),
    payload_digest bytea NOT NULL CHECK (octet_length(payload_digest) = 32),
    received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (source_system, source_event_id),
    UNIQUE (id, source_system, source_event_id),
    CHECK ((referrer_type IS NULL) = (referrer_id IS NULL)),
    CHECK (
        (context_type = 'BUSINESS_PERSON_INTRODUCTION' AND subject_type = 'PERSON' AND target_business_id IS NOT NULL)
        OR (context_type = 'PLATFORM_PERSON_ACQUISITION' AND subject_type = 'PERSON' AND target_business_id IS NULL)
        OR (context_type = 'PLATFORM_BUSINESS_ACQUISITION' AND subject_type = 'BUSINESS' AND target_business_id IS NULL)
    ),
    CHECK (subject_id IS NOT NULL OR event_type IN (
        'INVITATION_CREATED','INVITATION_REVOKED','INVITATION_EXPIRED'
    )),
    CHECK (event_type <> 'INVITATION_ACCEPTED' OR subject_id IS NOT NULL),
    CHECK (event_type NOT IN ('INVITATION_ACCEPTED','INVITATION_REVOKED','INVITATION_EXPIRED')
        OR occurred_at IS NOT NULL),
    CHECK (event_type <> 'INVITATION_CREATED' OR invitation_expires_at IS NOT NULL),
    CHECK (event_type <> 'INVITATION_CREATED' OR occurred_at IS NULL
        OR invitation_expires_at > occurred_at),
    CHECK (
        (event_type IN ('INVITATION_CREATED','INVITATION_ACCEPTED','INVITATION_REVOKED','INVITATION_EXPIRED')
            AND source_invitation_id IS NOT NULL AND source_invitation_system IS NOT NULL)
        OR (event_type NOT IN ('INVITATION_CREATED','INVITATION_ACCEPTED','INVITATION_REVOKED','INVITATION_EXPIRED')
            AND (source_invitation_id IS NULL OR source_invitation_system IS NOT NULL))
    ),
    CHECK (event_type <> 'INVITATION_CREATED' OR source_invitation_system = source_system),
    CHECK (event_type <> 'INVITATION_CREATED' OR (referrer_type IS NOT NULL AND sender_actor_id IS NOT NULL)),
    CHECK (event_type <> 'DIRECT_ACQUISITION_RECORDED'
        OR (source_system = 'GROWTH_STEWARD' AND acquisition_mode = 'DIRECT' AND referrer_id IS NULL)),
    CHECK (event_type <> 'LEGACY_ATTRIBUTION_IMPORTED'
        OR (source_system = 'LEGACY_IMPORTER' AND acquisition_mode = 'UNKNOWN_LEGACY')),
    CHECK (event_type <> 'ATTRIBUTION_CORRECTED'
        OR (source_system = 'GROWTH_STEWARD' AND correction_attribution_id IS NOT NULL
            AND correction_actor_id IS NOT NULL AND correction_reason IS NOT NULL)),
    CHECK (event_type <> 'INTRODUCER_APPROVED'
        OR (source_system = 'BUSINESS' AND context_type = 'BUSINESS_PERSON_INTRODUCTION'))
);

CREATE TABLE growth.referral_invitations (
    id uuid PRIMARY KEY,
    source_system text NOT NULL,
    source_invitation_id text NOT NULL CHECK (length(source_invitation_id) BETWEEN 1 AND 200),
    context_type text NOT NULL,
    subject_type text NOT NULL,
    subject_id uuid,
    target_platform_id uuid NOT NULL,
    target_business_id uuid,
    referrer_type text NOT NULL CHECK (referrer_type IN ('PERSON','BUSINESS')),
    referrer_id uuid NOT NULL,
    sender_actor_id uuid NOT NULL,
    sponsor_business_id uuid,
    expires_at timestamptz NOT NULL,
    created_source_system text NOT NULL,
    created_source_event_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (source_system, source_invitation_id),
    UNIQUE (id, context_type, subject_type, target_platform_id, target_business_id),
    FOREIGN KEY (created_source_system, created_source_event_id)
        REFERENCES growth.referral_source_events(source_system, source_event_id),
    CHECK (
        (context_type = 'BUSINESS_PERSON_INTRODUCTION' AND subject_type = 'PERSON' AND target_business_id IS NOT NULL)
        OR (context_type = 'PLATFORM_PERSON_ACQUISITION' AND subject_type = 'PERSON' AND target_business_id IS NULL)
        OR (context_type = 'PLATFORM_BUSINESS_ACQUISITION' AND subject_type = 'BUSINESS' AND target_business_id IS NULL)
    )
);

CREATE TABLE growth.referral_invitation_events (
    id uuid PRIMARY KEY,
    source_system text NOT NULL,
    source_event_id text NOT NULL,
    invitation_id uuid NOT NULL REFERENCES growth.referral_invitations(id),
    event_type text NOT NULL CHECK (event_type IN (
        'INVITATION_CREATED','INVITATION_ACCEPTED','INVITATION_REVOKED','INVITATION_EXPIRED'
    )),
    subject_id uuid,
    resolution text NOT NULL CHECK (resolution IN ('OBSERVED','PRIMARY','DUPLICATE','CONFLICT')),
    occurred_at timestamptz,
    evidence_source text NOT NULL,
    evidence_reference text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (source_system, source_event_id),
    CHECK ((event_type = 'INVITATION_ACCEPTED' AND resolution <> 'OBSERVED')
        OR (event_type <> 'INVITATION_ACCEPTED' AND resolution IN ('OBSERVED','CONFLICT'))),
    CHECK (event_type = 'INVITATION_CREATED' OR occurred_at IS NOT NULL),
    FOREIGN KEY (source_system, source_event_id)
        REFERENCES growth.referral_source_events(source_system, source_event_id)
);
CREATE UNIQUE INDEX referral_invitation_single_primary_acceptance
    ON growth.referral_invitation_events (invitation_id)
    WHERE event_type = 'INVITATION_ACCEPTED' AND resolution = 'PRIMARY';

CREATE TABLE growth.referral_attributions (
    id uuid PRIMARY KEY,
    context_type text NOT NULL CHECK (context_type IN (
        'PLATFORM_PERSON_ACQUISITION','BUSINESS_PERSON_INTRODUCTION','PLATFORM_BUSINESS_ACQUISITION'
    )),
    subject_type text NOT NULL CHECK (subject_type IN ('PERSON','BUSINESS')),
    subject_id uuid NOT NULL,
    target_platform_id uuid NOT NULL,
    target_business_id uuid,
    current_revision integer NOT NULL CHECK (current_revision > 0),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (
        (context_type = 'BUSINESS_PERSON_INTRODUCTION' AND subject_type = 'PERSON' AND target_business_id IS NOT NULL)
        OR (context_type = 'PLATFORM_PERSON_ACQUISITION' AND subject_type = 'PERSON' AND target_business_id IS NULL)
        OR (context_type = 'PLATFORM_BUSINESS_ACQUISITION' AND subject_type = 'BUSINESS' AND target_business_id IS NULL)
    )
);
CREATE UNIQUE INDEX referral_attributions_scope
    ON growth.referral_attributions
       (context_type, subject_type, subject_id, target_platform_id,
        COALESCE(target_business_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE growth.referral_attribution_revisions (
    attribution_id uuid NOT NULL REFERENCES growth.referral_attributions(id),
    revision integer NOT NULL CHECK (revision > 0),
    acquisition_mode text NOT NULL CHECK (acquisition_mode IN ('DIRECT','REFERRED','UNKNOWN_LEGACY')),
    relationship_status text CHECK (relationship_status IN ('PendingApproval','Active','Rejected','Suspended')),
    referrer_type text CHECK (referrer_type IN ('PERSON','BUSINESS')),
    referrer_id uuid,
    sender_actor_id uuid,
    sponsor_business_id uuid,
    invitation_id uuid REFERENCES growth.referral_invitations(id),
    evidence_source_system text NOT NULL,
    evidence_source_event_id text NOT NULL,
    recorded_by uuid,
    corrected_by uuid,
    correction_reason text,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (attribution_id, revision),
    FOREIGN KEY (evidence_source_system, evidence_source_event_id)
        REFERENCES growth.referral_source_events(source_system, source_event_id),
    CHECK ((referrer_type IS NULL) = (referrer_id IS NULL)),
    CHECK (
        (acquisition_mode = 'REFERRED' AND referrer_id IS NOT NULL AND invitation_id IS NOT NULL)
        OR (acquisition_mode = 'DIRECT' AND referrer_id IS NULL AND invitation_id IS NULL)
        OR (acquisition_mode = 'UNKNOWN_LEGACY' AND invitation_id IS NULL)
    ),
    CHECK ((corrected_by IS NULL) = (correction_reason IS NULL))
);
ALTER TABLE growth.referral_attributions
    ADD CONSTRAINT referral_attributions_current_revision_fk
    FOREIGN KEY (id, current_revision)
    REFERENCES growth.referral_attribution_revisions(attribution_id, revision)
    DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE growth.referral_attribution_evidence (
    id uuid PRIMARY KEY,
    attribution_id uuid NOT NULL REFERENCES growth.referral_attributions(id),
    source_system text NOT NULL,
    source_event_id text NOT NULL,
    fact_type text NOT NULL,
    resolution text NOT NULL CHECK (resolution IN ('PRIMARY','SUPPORTING','COMPETING','CORRECTION')),
    relationship_status text CHECK (relationship_status IN ('PendingApproval','Active','Rejected','Suspended')),
    occurred_at timestamptz,
    evidence_source text NOT NULL,
    evidence_reference text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (attribution_id, source_system, source_event_id),
    FOREIGN KEY (source_system, source_event_id)
        REFERENCES growth.referral_source_events(source_system, source_event_id)
);

CREATE INDEX referral_source_events_business_scope
    ON growth.referral_source_events (target_business_id, subject_id, received_at)
    WHERE target_business_id IS NOT NULL;
CREATE INDEX referral_source_events_platform_scope
    ON growth.referral_source_events (target_platform_id, subject_id, received_at);
CREATE INDEX referral_invitation_events_history
    ON growth.referral_invitation_events (invitation_id, occurred_at, recorded_at);
CREATE INDEX referral_attributions_business_subject
    ON growth.referral_attributions (target_business_id, subject_id)
    WHERE target_business_id IS NOT NULL;

CREATE FUNCTION growth.reject_evidence_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, growth AS $$
BEGIN
    RAISE EXCEPTION 'Growth referral evidence is immutable' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER referral_source_events_immutable
    BEFORE UPDATE OR DELETE ON growth.referral_source_events
    FOR EACH ROW EXECUTE FUNCTION growth.reject_evidence_mutation();
CREATE TRIGGER referral_invitation_events_immutable
    BEFORE UPDATE OR DELETE ON growth.referral_invitation_events
    FOR EACH ROW EXECUTE FUNCTION growth.reject_evidence_mutation();
CREATE TRIGGER referral_attribution_revisions_immutable
    BEFORE UPDATE OR DELETE ON growth.referral_attribution_revisions
    FOR EACH ROW EXECUTE FUNCTION growth.reject_evidence_mutation();
CREATE TRIGGER referral_attribution_evidence_immutable
    BEFORE UPDATE OR DELETE ON growth.referral_attribution_evidence
    FOR EACH ROW EXECUTE FUNCTION growth.reject_evidence_mutation();

ALTER TABLE growth.referral_source_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_source_events FORCE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_invitation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_invitation_events FORCE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_attributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_attributions FORCE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_attribution_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_attribution_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_attribution_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE growth.referral_attribution_evidence FORCE ROW LEVEL SECURITY;

CREATE POLICY referral_source_events_scope ON growth.referral_source_events
    USING (
        (target_business_id IS NOT NULL
            AND target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
            AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
        OR (target_business_id IS NULL
            AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
            AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
    )
    WITH CHECK (
        source_system = NULLIF(current_setting('growth.source_system', true), '')
        AND (
            (target_business_id IS NOT NULL
                AND target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
                AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
            OR (target_business_id IS NULL
                AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
                AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
        )
    );
CREATE POLICY referral_invitations_scope ON growth.referral_invitations
    USING (
        (target_business_id IS NOT NULL
            AND target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
            AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
        OR (target_business_id IS NULL
            AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
            AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
    )
    WITH CHECK (
        source_system = NULLIF(current_setting('growth.source_system', true), '')
        AND (
            (target_business_id IS NOT NULL
                AND target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
                AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
            OR (target_business_id IS NULL
                AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
                AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
        )
    );
CREATE POLICY referral_invitation_events_scope ON growth.referral_invitation_events
    USING (EXISTS (
        SELECT 1 FROM growth.referral_invitations i
        WHERE i.id = invitation_id
          AND ((i.target_business_id IS NOT NULL
                AND i.target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
                AND i.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
            OR (i.target_business_id IS NULL
                AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
                AND i.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), '')))
    ))
    WITH CHECK (
        source_system = NULLIF(current_setting('growth.source_system', true), '')
        AND EXISTS (
            SELECT 1 FROM growth.referral_invitations i
            WHERE i.id = invitation_id
              AND ((i.target_business_id IS NOT NULL
                    AND i.target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
                    AND i.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
                OR (i.target_business_id IS NULL
                    AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
                    AND i.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), '')))
        )
    );
CREATE POLICY referral_attributions_scope ON growth.referral_attributions
    USING (
        (target_business_id IS NOT NULL
            AND target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
            AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
        OR (target_business_id IS NULL
            AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
            AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
    )
    WITH CHECK (
        (target_business_id IS NOT NULL
            AND target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
            AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
        OR (target_business_id IS NULL
            AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
            AND target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
    );
CREATE POLICY referral_attribution_revisions_scope ON growth.referral_attribution_revisions
    USING (EXISTS (
        SELECT 1 FROM growth.referral_attributions a
        WHERE a.id = attribution_id
          AND ((a.target_business_id IS NOT NULL
                AND a.target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
                AND a.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
            OR (a.target_business_id IS NULL
                AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
                AND a.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), '')))
    ))
    WITH CHECK (EXISTS (
        SELECT 1 FROM growth.referral_attributions a
        WHERE a.id = attribution_id
          AND ((a.target_business_id IS NOT NULL
                AND a.target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
                AND a.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
            OR (a.target_business_id IS NULL
                AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
                AND a.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), '')))
    ));
CREATE POLICY referral_attribution_evidence_scope ON growth.referral_attribution_evidence
    USING (EXISTS (
        SELECT 1 FROM growth.referral_attributions a
        WHERE a.id = attribution_id
          AND ((a.target_business_id IS NOT NULL
                AND a.target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
                AND a.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
            OR (a.target_business_id IS NULL
                AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
                AND a.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), '')))
    ))
    WITH CHECK (EXISTS (
        SELECT 1 FROM growth.referral_attributions a
        WHERE a.id = attribution_id
          AND ((a.target_business_id IS NOT NULL
                AND a.target_business_id::text = NULLIF(current_setting('growth.business_id', true), '')
                AND a.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), ''))
            OR (a.target_business_id IS NULL
                AND NULLIF(current_setting('growth.business_id', true), '') IS NULL
                AND a.target_platform_id::text = NULLIF(current_setting('growth.platform_id', true), '')))
    ));

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'smartcore_growth_runtime') THEN
        RAISE EXCEPTION 'Provision restricted smartcore_growth_runtime role before migration';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname = 'smartcore_growth_runtime' AND (rolsuper OR rolbypassrls OR rolcanlogin)
    ) THEN
        RAISE EXCEPTION 'smartcore_growth_runtime must be a non-login, non-superuser, non-BYPASSRLS role';
    END IF;
END
$$;

REVOKE ALL ON SCHEMA growth FROM PUBLIC;
GRANT USAGE ON SCHEMA growth TO smartcore_growth_runtime;
GRANT SELECT, INSERT ON growth.referral_source_events,
    growth.referral_invitations, growth.referral_invitation_events,
    growth.referral_attributions, growth.referral_attribution_revisions,
    growth.referral_attribution_evidence TO smartcore_growth_runtime;
GRANT UPDATE (current_revision) ON growth.referral_attributions TO smartcore_growth_runtime;
REVOKE UPDATE, DELETE, TRUNCATE ON growth.referral_source_events,
    growth.referral_invitations, growth.referral_invitation_events,
    growth.referral_attribution_revisions, growth.referral_attribution_evidence
    FROM smartcore_growth_runtime;
REVOKE ALL ON FUNCTION growth.reject_evidence_mutation() FROM PUBLIC, smartcore_growth_runtime;

