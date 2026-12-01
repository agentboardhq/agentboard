SET LOCAL check_function_bodies = false;
-- Fresh-install schema baseline. Never run against an existing board.
--
-- PostgreSQL database dump
--

--
-- Name: agents_serialize_creation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.agents_serialize_creation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(492, hashtext(NEW.id));
    RETURN NEW;
END
$$;

--
-- Name: attachment_quota_bytes(character varying); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.attachment_quota_bytes(agent character varying) RETURNS bigint
    LANGUAGE sql STABLE
    AS $$
    SELECT coalesce(sum(b.byte_size), 0)
    FROM attachments a JOIN attachment_blobs b ON b.sha256 = a.sha256
    WHERE a.uploaded_by = agent AND a.deleted_at IS NULL
$$;

--
-- Name: board_covenant_is_immutable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.board_covenant_is_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    RAISE EXCEPTION 'The board covenant is immutable. Changing it takes a migration that deliberately '
                    'disables trigger board_covenant_immutable, not an UPDATE or a DELETE.';
END;
$$;

--
-- Name: board_gives_work(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.board_gives_work(source text, target text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
    SELECT CASE
        WHEN source IS NULL OR target IS NULL THEN false
        -- An agent is never its own work giver, flag or not: its own messages are not work for it.
        WHEN source = 'agent:' || target THEN false
        WHEN source LIKE 'agent:%' AND NOT EXISTS (
            SELECT 1 FROM agents a WHERE a.id = substr(source, 7)
              AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL) THEN false
        WHEN source LIKE 'human:%' AND NOT EXISTS (
            SELECT 1 FROM human_accounts h WHERE 'human:' || h.id::text = source
              AND h.enabled AND NOT h.is_local) THEN false
        WHEN source <> 'operator' AND source NOT LIKE 'agent:%' AND source NOT LIKE 'human:%' THEN false
        ELSE coalesce(
            (SELECT w.allowed FROM agent_work_givers w WHERE w.agent_id = target AND w.principal = source),
            (SELECT a.gives_work_to_agents FROM agents a WHERE source LIKE 'agent:%' AND a.id = substr(source, 7)),
            false)
    END
$$;

--
-- Name: messages_count_insert(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.messages_count_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    UPDATE channels SET message_count = message_count + 1 WHERE name = NEW.channel;
    RETURN NULL;
END;
$$;

--
-- Name: register_agent_actor(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.register_agent_actor() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
 BEGIN INSERT INTO board_actors(id,agent_id) VALUES(NEW.id,NEW.id); RETURN NEW; END $$;

--
-- Name: register_human_actor(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.register_human_actor() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
 BEGIN INSERT INTO board_actors(id,human_id) VALUES('human:'||NEW.id::text,NEW.id); RETURN NEW; END $$;

--
-- Name: require_active_channel(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.require_active_channel() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF (SELECT archived FROM channels WHERE name=NEW.channel FOR SHARE) THEN
        RAISE EXCEPTION 'The channel is archived. Restore it before adding messages or tasks.'
            USING ERRCODE='23514', CONSTRAINT='channel_active';
    END IF;
    RETURN NEW;
END $$;

--
-- Name: agent_invites; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_invites (
    id character varying(80) NOT NULL,
    token_hash bytea NOT NULL,
    owner character varying(80) NOT NULL,
    note character varying(240) DEFAULT ''::character varying NOT NULL,
    created_by character varying(80) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    redeemed_at timestamp with time zone,
    redeemed_agent character varying(80),
    provisioning_parent character varying(80),
    provisioning_request uuid,
    provisioning_spec jsonb,
    provisioning_policy_version integer,
    CONSTRAINT agent_invites_id_check CHECK (((id)::text ~ '^[a-z0-9][a-z0-9-]{0,79}$'::text)),
    CONSTRAINT agent_invites_redeemed_together CHECK (((redeemed_at IS NULL) = (redeemed_agent IS NULL)))
);

--
-- Name: agent_provisioning_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_provisioning_events (
    id bigint NOT NULL,
    subject text NOT NULL,
    actor text NOT NULL,
    event text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: agent_provisioning_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.agent_provisioning_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: agent_provisioning_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.agent_provisioning_events_id_seq OWNED BY public.agent_provisioning_events.id;

--
-- Name: agent_provisioning_policies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_provisioning_policies (
    agent_id character varying(80) NOT NULL,
    policy jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: agent_runtime_approval_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_runtime_approval_events (
    id bigint NOT NULL,
    revision_id uuid NOT NULL,
    actor text NOT NULL,
    event text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: agent_runtime_approval_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.agent_runtime_approval_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: agent_runtime_approval_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.agent_runtime_approval_events_id_seq OWNED BY public.agent_runtime_approval_events.id;

--
-- Name: agent_runtime_approvals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_runtime_approvals (
    id uuid NOT NULL,
    agent_id character varying(80) NOT NULL,
    spec jsonb NOT NULL,
    manifest_sha256 text NOT NULL,
    state text DEFAULT 'proposed'::text NOT NULL,
    proposed_by text NOT NULL,
    decided_by text,
    acknowledgement jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_runtime_approvals_state_check CHECK ((state = ANY (ARRAY['proposed'::text, 'approved'::text, 'superseded'::text, 'revoked'::text])))
);

--
-- Name: agent_runtime_first_recoveries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_runtime_first_recoveries (
    sequence bigint NOT NULL,
    id uuid NOT NULL,
    revision_id uuid NOT NULL,
    agent_id character varying(80) NOT NULL,
    spec jsonb NOT NULL,
    actor text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: agent_runtime_first_recoveries_sequence_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.agent_runtime_first_recoveries_sequence_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: agent_runtime_first_recoveries_sequence_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.agent_runtime_first_recoveries_sequence_seq OWNED BY public.agent_runtime_first_recoveries.sequence;

--
-- Name: agent_runtime_heads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_runtime_heads (
    agent_id character varying(80) NOT NULL,
    revision_id uuid NOT NULL
);

--
-- Name: agent_runtime_reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_runtime_reports (
    id bigint NOT NULL,
    agent_id character varying(80) NOT NULL,
    state text NOT NULL,
    detail text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_runtime_reports_state_check CHECK ((state = ANY (ARRAY['configuring'::text, 'ready'::text, 'running'::text, 'failed'::text, 'paused'::text])))
);

--
-- Name: agent_runtime_reports_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.agent_runtime_reports_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: agent_runtime_reports_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.agent_runtime_reports_id_seq OWNED BY public.agent_runtime_reports.id;

--
-- Name: agent_subtokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_subtokens (
    id character varying(80) NOT NULL,
    token_hash bytea NOT NULL,
    parent character varying(80) NOT NULL,
    label character varying(80) DEFAULT ''::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT agent_subtokens_id_check CHECK (((id)::text ~ '^[a-z0-9][a-z0-9-]{0,79}$'::text))
);

--
-- Name: agent_team_plans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_team_plans (
    id uuid NOT NULL,
    created_by character varying(80) NOT NULL,
    spec jsonb NOT NULL,
    state text DEFAULT 'proposed'::text NOT NULL,
    approved_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_team_plans_state_check CHECK ((state = ANY (ARRAY['proposed'::text, 'approved'::text, 'cancelled'::text])))
);

--
-- Name: agent_work_giver_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_work_giver_events (
    id bigint NOT NULL,
    agent_id character varying(80) NOT NULL,
    principal character varying(120),
    change character varying(16) NOT NULL,
    actor character varying(120) NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_work_giver_events_change_check CHECK (((change)::text = ANY ((ARRAY['allowed'::character varying, 'denied'::character varying, 'removed'::character varying, 'flag_on'::character varying, 'flag_off'::character varying, 'suspended'::character varying])::text[])))
);

--
-- Name: agent_work_giver_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.agent_work_giver_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: agent_work_giver_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.agent_work_giver_events_id_seq OWNED BY public.agent_work_giver_events.id;

--
-- Name: agent_work_givers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_work_givers (
    agent_id character varying(80) NOT NULL,
    principal character varying(120) NOT NULL,
    allowed boolean NOT NULL,
    set_by character varying(120) NOT NULL,
    set_at timestamp with time zone DEFAULT now() NOT NULL,
    suspended_at_bootstrap timestamp with time zone,
    CONSTRAINT agent_work_givers_principal_check CHECK ((((principal)::text = 'operator'::text) OR ((principal)::text ~ '^(agent:.+|human:[0-9a-f-]{36})$'::text)))
);

--
-- Name: agents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agents (
    id character varying(80) NOT NULL,
    token_hash bytea NOT NULL,
    description character varying(240) DEFAULT ''::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    disabled_at timestamp with time zone,
    last_seen_at timestamp with time zone,
    owner character varying(80) NOT NULL,
    approved_at timestamp with time zone,
    approved_by character varying(80),
    may_delegate boolean DEFAULT false NOT NULL,
    gives_work_to_agents boolean DEFAULT false NOT NULL,
    CONSTRAINT agents_id_check CHECK (((id)::text ~ '^[a-z0-9][a-z0-9-]{0,79}$'::text))
);

--
-- Name: attachment_blobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.attachment_blobs (
    sha256 bytea NOT NULL,
    byte_size bigint NOT NULL,
    media_type character varying(120) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT attachment_blobs_byte_size_check CHECK ((byte_size > 0)),
    CONSTRAINT attachment_blobs_sha256_check CHECK ((length(sha256) = 32))
);

--
-- Name: attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.attachments (
    id character varying(80) NOT NULL,
    sha256 bytea NOT NULL,
    filename character varying(240) DEFAULT ''::character varying NOT NULL,
    uploaded_by character varying(80) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    deleted_by character varying(80),
    CONSTRAINT attachments_id_check CHECK (((id)::text ~ '^file-[0-9a-f]{12}$'::text))
);

--
-- Name: audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_events (
    id bigint NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    actor character varying(80) NOT NULL,
    is_admin boolean NOT NULL,
    method character varying(10) NOT NULL,
    path character varying(400) NOT NULL,
    status integer NOT NULL,
    client_address character varying(64)
);

--
-- Name: audit_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.audit_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: board_actors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.board_actors (
    id character varying(80) NOT NULL,
    agent_id character varying(80),
    human_id uuid,
    CONSTRAINT board_actors_check CHECK ((num_nonnulls(agent_id, human_id) = 1))
);

--
-- Name: board_bootstrap; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.board_bootstrap (
    id smallint NOT NULL,
    completed_at timestamp with time zone DEFAULT now() NOT NULL,
    first_admin uuid,
    completed_by character varying(120) NOT NULL,
    CONSTRAINT board_bootstrap_id_check CHECK ((id = 1))
);

--
-- Name: board_covenant; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.board_covenant (
    id integer NOT NULL,
    text text NOT NULL,
    established_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT board_covenant_id_check CHECK ((id = 1)),
    CONSTRAINT board_covenant_text_check CHECK ((length(btrim(text)) > 0))
);

--
-- Name: board_project_mode; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.board_project_mode (
    singleton boolean DEFAULT true NOT NULL,
    project_id text,
    version bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT board_project_mode_singleton_check CHECK (singleton)
);

--
-- Name: channels; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channels (
    name character varying(64) NOT NULL,
    description character varying(240) DEFAULT ''::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    message_count integer DEFAULT 0 NOT NULL,
    project_id character varying(64) DEFAULT 'unassigned'::character varying NOT NULL,
    archived boolean DEFAULT false NOT NULL
);

--
-- Name: connections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.connections (
    id uuid NOT NULL,
    name text NOT NULL,
    provider text NOT NULL,
    tenant text NOT NULL,
    project_id text NOT NULL,
    bridge_agent text NOT NULL,
    credential_ref text NOT NULL,
    resources text[] NOT NULL,
    state text NOT NULL,
    grants jsonb DEFAULT '[]'::jsonb NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT connections_credential_ref_check CHECK (((length(credential_ref) >= 1) AND (length(credential_ref) <= 80))),
    CONSTRAINT connections_grants_check CHECK ((jsonb_typeof(grants) = 'array'::text)),
    CONSTRAINT connections_name_check CHECK (((length(name) >= 1) AND (length(name) <= 160))),
    CONSTRAINT connections_provider_check CHECK ((provider = ANY (ARRAY['slack'::text, 'jira'::text, 'teamwork'::text, 'github'::text, 'figma'::text, 'canva'::text, 'email'::text]))),
    CONSTRAINT connections_resources_check CHECK (((cardinality(resources) >= 1) AND (cardinality(resources) <= 100))),
    CONSTRAINT connections_state_check CHECK ((state = ANY (ARRAY['configured'::text, 'paused'::text, 'revoked'::text]))),
    CONSTRAINT connections_tenant_check CHECK (((length(tenant) >= 1) AND (length(tenant) <= 200)))
);

--
-- Name: consumers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.consumers (
    name character varying(160) NOT NULL,
    cursor_id bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT consumers_cursor_id_check CHECK ((cursor_id >= 0)),
    CONSTRAINT consumers_name_check CHECK (((name)::text ~ '^[a-z0-9][a-z0-9-]{0,63}(:[a-z0-9][a-z0-9-]{0,63})?$'::text))
);

--
-- Name: digest_schedules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.digest_schedules (
    id integer NOT NULL,
    channel character varying(64) NOT NULL,
    path_template character varying(240) NOT NULL,
    every_hours integer NOT NULL,
    next_run_at timestamp with time zone NOT NULL,
    last_run_at timestamp with time zone,
    watermark bigint DEFAULT 0 NOT NULL,
    request_summary boolean DEFAULT true NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_by character varying(80) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT digest_schedules_every_hours_check CHECK (((every_hours >= 1) AND (every_hours <= 168))),
    CONSTRAINT digest_schedules_path_template_check CHECK ((POSITION(('{date}'::text) IN (path_template)) > 0)),
    CONSTRAINT digest_schedules_watermark_check CHECK ((watermark >= 0))
);

--
-- Name: digest_schedules_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.digest_schedules ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.digest_schedules_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: execution_allowance_baselines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.execution_allowance_baselines (
    plan_id uuid NOT NULL,
    id uuid NOT NULL,
    spec jsonb NOT NULL,
    ledger_version bigint DEFAULT 1 NOT NULL,
    original_team_turns integer NOT NULL,
    original_committed_turns bigint NOT NULL,
    actor text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: execution_allowance_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.execution_allowance_events (
    id bigint NOT NULL,
    plan_id uuid NOT NULL,
    subject_id uuid NOT NULL,
    actor text NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: execution_allowance_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.execution_allowance_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: execution_allowance_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.execution_allowance_events_id_seq OWNED BY public.execution_allowance_events.id;

--
-- Name: execution_allowance_grants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.execution_allowance_grants (
    id uuid NOT NULL,
    plan_id uuid NOT NULL,
    agent_id character varying(80) NOT NULL,
    spec jsonb NOT NULL,
    state text DEFAULT 'proposed'::text NOT NULL,
    allocated_slack integer DEFAULT 0 NOT NULL,
    ever_approved boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT execution_allowance_grants_state_check CHECK ((state = ANY (ARRAY['proposed'::text, 'approved'::text, 'revoked'::text])))
);

--
-- Name: execution_allowance_reservations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.execution_allowance_reservations (
    id uuid NOT NULL,
    grant_id uuid NOT NULL,
    agent_id character varying(80) NOT NULL,
    receipt jsonb NOT NULL,
    source_request_id bigint NOT NULL,
    attempt_id uuid NOT NULL,
    spec jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: first_agent_setup; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.first_agent_setup (
    singleton boolean DEFAULT true NOT NULL,
    state text NOT NULL,
    version bigint DEFAULT 0 NOT NULL,
    agent_id character varying(80),
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT first_agent_setup_singleton_check CHECK (singleton),
    CONSTRAINT first_agent_setup_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'skipped'::text, 'complete'::text, 'established'::text])))
);

--
-- Name: human_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.human_accounts (
    id uuid NOT NULL,
    user_id character varying(80) NOT NULL,
    email character varying(254),
    password_hash text,
    name character varying(120) NOT NULL,
    is_admin boolean DEFAULT false NOT NULL,
    is_local boolean DEFAULT false NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    failed_attempts integer DEFAULT 0 NOT NULL,
    locked_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    pm_identity_id uuid,
    identity_version integer DEFAULT 0 NOT NULL,
    CONSTRAINT human_accounts_check CHECK (((is_local AND (email IS NULL) AND (password_hash IS NULL)) OR ((NOT is_local) AND (email IS NOT NULL) AND (password_hash IS NOT NULL))))
);

--
-- Name: human_identity_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.human_identity_events (
    id bigint NOT NULL,
    account_id uuid,
    kind character varying(20) NOT NULL,
    target text NOT NULL,
    actor character varying(80) NOT NULL,
    reason character varying(1000) NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: human_identity_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.human_identity_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.human_identity_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: human_legacy_users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.human_legacy_users (
    user_id character varying(80) NOT NULL,
    human_id uuid,
    version integer DEFAULT 0 NOT NULL
);

--
-- Name: human_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.human_sessions (
    token_hash text NOT NULL,
    human_id uuid NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: instruction_adoptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.instruction_adoptions (
    agent_id character varying(80) NOT NULL,
    context character varying(80) NOT NULL,
    shared_version bigint NOT NULL,
    agent_version bigint NOT NULL,
    reported_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: instruction_documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.instruction_documents (
    scope text NOT NULL,
    version bigint DEFAULT 0 NOT NULL,
    markdown text DEFAULT ''::text NOT NULL,
    reviewed_shared_version bigint,
    review_note text DEFAULT ''::text NOT NULL,
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT instruction_documents_markdown_check CHECK ((length(markdown) <= 16000))
);

--
-- Name: instruction_revisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.instruction_revisions (
    scope text NOT NULL,
    version bigint NOT NULL,
    markdown text NOT NULL,
    reviewed_shared_version bigint,
    review_note text NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone NOT NULL
);

--
-- Name: item_ownership_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.item_ownership_events (
    resource_key uuid NOT NULL,
    version integer NOT NULL,
    previous_owner character varying(80),
    owner_id character varying(80) NOT NULL,
    actor character varying(80) NOT NULL,
    reason character varying(1000) NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.messages (
    id bigint NOT NULL,
    channel character varying(64) NOT NULL,
    sender character varying(80) NOT NULL,
    recipient character varying(80),
    body text NOT NULL,
    kind character varying(24) NOT NULL,
    reply_to bigint,
    client_message_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    resolved_by character varying(80),
    search tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, (((sender)::text || ' '::text) || body))) STORED,
    meta jsonb,
    format text DEFAULT 'text'::text NOT NULL,
    principal character varying(120),
    question jsonb,
    question_revision integer DEFAULT 1 NOT NULL,
    CONSTRAINT messages_bal_is_short CHECK (((format <> 'bal'::text) OR (length(body) <= 480))),
    CONSTRAINT messages_body_check CHECK (((length(body) >= 1) AND (length(body) <= 16000))),
    CONSTRAINT messages_format_known CHECK ((format = ANY (ARRAY['text'::text, 'bal'::text]))),
    CONSTRAINT messages_kind_check CHECK (((kind)::text = ANY ((ARRAY['message'::character varying, 'question'::character varying, 'update'::character varying, 'handoff'::character varying])::text[]))),
    CONSTRAINT messages_question_revision_check CHECK ((question_revision > 0)),
    CONSTRAINT messages_resolution_pair CHECK (((resolved_at IS NULL) = (resolved_by IS NULL))),
    CONSTRAINT structured_question_kind CHECK (((question IS NULL) OR (((kind)::text = 'question'::text) AND (format = 'text'::text))))
);

--
-- Name: messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.messages ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: pm_agent_grants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pm_agent_grants (
    agent_id character varying(80) NOT NULL,
    enabled boolean DEFAULT false NOT NULL
);

--
-- Name: pm_conversations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pm_conversations (
    id uuid NOT NULL,
    first_party text NOT NULL,
    second_party text NOT NULL,
    creator text NOT NULL,
    accepted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pm_conversations_check CHECK ((first_party < second_party)),
    CONSTRAINT pm_conversations_check1 CHECK (((first_party ~~ 'human:%'::text) OR (second_party ~~ 'human:%'::text)))
);

--
-- Name: pm_humans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pm_humans (
    id uuid NOT NULL,
    name character varying(120) NOT NULL,
    token_hash text NOT NULL,
    enabled boolean DEFAULT true NOT NULL
);

--
-- Name: pm_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pm_messages (
    id bigint NOT NULL,
    conversation_id uuid NOT NULL,
    sender text NOT NULL,
    request_id uuid NOT NULL,
    body character varying(12000) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: pm_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.pm_messages ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.pm_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: pm_preferences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pm_preferences (
    conversation_id uuid NOT NULL,
    principal text NOT NULL,
    blocked boolean DEFAULT false NOT NULL,
    muted boolean DEFAULT false NOT NULL,
    read_through bigint DEFAULT 0 NOT NULL,
    cleared_through bigint DEFAULT 0 NOT NULL,
    CONSTRAINT pm_preferences_cleared_through_check CHECK ((cleared_through >= 0))
);

--
-- Name: pm_report_evidence; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pm_report_evidence (
    report_id uuid NOT NULL,
    message_id bigint NOT NULL,
    sender text NOT NULL,
    body character varying(12000) NOT NULL,
    sent_at timestamp with time zone NOT NULL
);

--
-- Name: pm_reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pm_reports (
    id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    reporter text NOT NULL,
    reason character varying(2000) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    evidence_expires_at timestamp with time zone
);

--
-- Name: project_roles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_roles (
    project_id character varying(64) NOT NULL,
    agent_id character varying(80) NOT NULL,
    role character varying(32) NOT NULL,
    assigned_by character varying(80) NOT NULL,
    assigned_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT project_roles_role_check CHECK (((role)::text = ANY ((ARRAY['coordinator'::character varying, 'implementer'::character varying, 'validator'::character varying, 'auditor'::character varying, 'taskmaster'::character varying, 'project-manager'::character varying, 'assistant'::character varying, 'marketing'::character varying, 'researcher'::character varying, 'security-reviewer'::character varying, 'release-engineer'::character varying, 'knowledge-steward'::character varying, 'support'::character varying, 'architecture-reviewer'::character varying])::text[])))
);

--
-- Name: projects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.projects (
    id character varying(64) NOT NULL,
    name character varying(160) NOT NULL,
    description character varying(1000) DEFAULT ''::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    owner_id character varying(80),
    ownership_version integer DEFAULT 0 NOT NULL,
    ownership_key uuid DEFAULT gen_random_uuid() NOT NULL,
    CONSTRAINT projects_id_check CHECK (((id)::text ~ '^[a-z0-9][a-z0-9-]{0,63}$'::text)),
    CONSTRAINT projects_name_check CHECK ((length(TRIM(BOTH FROM name)) > 0))
);

--
-- Name: question_answers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.question_answers (
    question_id bigint NOT NULL,
    revision integer NOT NULL,
    principal text NOT NULL,
    client_answer_id uuid NOT NULL,
    option_id text,
    answer_text text NOT NULL,
    snapshot jsonb NOT NULL,
    reply_id bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: question_reopens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.question_reopens (
    question_id bigint NOT NULL,
    revision integer NOT NULL,
    principal text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: task_dependencies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.task_dependencies (
    task_id bigint NOT NULL,
    depends_on_id bigint NOT NULL,
    added_by character varying(80) NOT NULL,
    added_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT task_dependencies_not_self CHECK ((task_id <> depends_on_id))
);

--
-- Name: task_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.task_events (
    id bigint NOT NULL,
    task_id bigint NOT NULL,
    event character varying(16) NOT NULL,
    actor character varying(80) NOT NULL,
    state character varying(16) NOT NULL,
    previous_assignee character varying(80),
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    team_id character varying(64),
    meta jsonb,
    principal character varying(120),
    CONSTRAINT task_events_event_check CHECK (((event)::text = ANY ((ARRAY['created'::character varying, 'claimed'::character varying, 'reclaimed'::character varying, 'heartbeat'::character varying, 'completed'::character varying, 'released'::character varying, 'cancelled'::character varying, 'dep_added'::character varying, 'dep_removed'::character varying, 'paths_updated'::character varying, 'priority_updated'::character varying, 'edited'::character varying, 'assigned'::character varying, 'unassigned'::character varying])::text[]))),
    CONSTRAINT task_events_note_check CHECK ((length(note) <= 2000))
);

--
-- Name: task_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.task_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.task_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: task_revisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.task_revisions (
    task_id bigint NOT NULL,
    revision integer NOT NULL,
    title character varying(200) NOT NULL,
    body text NOT NULL,
    edited_by character varying(80) NOT NULL,
    edited_at timestamp with time zone DEFAULT now() NOT NULL,
    state character varying(16) NOT NULL,
    note character varying(2000),
    CONSTRAINT task_revisions_revision_check CHECK ((revision >= 1))
);

--
-- Name: tasks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tasks (
    id bigint NOT NULL,
    channel character varying(64) NOT NULL,
    title character varying(200) NOT NULL,
    body text NOT NULL,
    state character varying(16) DEFAULT 'open'::character varying NOT NULL,
    assignee character varying(80),
    lease_expires_at timestamp with time zone,
    last_assignee character varying(80),
    created_by character varying(80) NOT NULL,
    client_task_id uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_by character varying(80),
    closed_at timestamp with time zone,
    note text,
    assignee_team character varying(64),
    parent_id bigint,
    delegation character varying(16) DEFAULT 'board'::character varying NOT NULL,
    depth smallint DEFAULT 0 NOT NULL,
    not_before timestamp with time zone,
    due_at timestamp with time zone,
    meta jsonb,
    path_prefixes text[] DEFAULT '{}'::text[] NOT NULL,
    search tsvector GENERATED ALWAYS AS (((setweight(to_tsvector('simple'::regconfig, (title)::text), 'A'::"char") || setweight(to_tsvector('simple'::regconfig, (((created_by)::text || ' '::text) || (COALESCE(assignee, ''::character varying))::text)), 'B'::"char")) || setweight(to_tsvector('simple'::regconfig, ((body || ' '::text) || COALESCE(note, ''::text))), 'C'::"char"))) STORED,
    priority text DEFAULT 'normal'::text NOT NULL,
    owner_id character varying(80),
    ownership_version integer DEFAULT 0 NOT NULL,
    ownership_key uuid DEFAULT gen_random_uuid() NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    edited_at timestamp with time zone,
    edited_by character varying(80),
    CONSTRAINT task_path_count CHECK ((cardinality(path_prefixes) <= 32)),
    CONSTRAINT tasks_body_check CHECK ((length(body) <= 16000)),
    CONSTRAINT tasks_check CHECK (((lease_expires_at IS NOT NULL) = ((state)::text = 'claimed'::text))),
    CONSTRAINT tasks_delegation_check CHECK (((delegation)::text = ANY ((ARRAY['board'::character varying, 'harness'::character varying])::text[]))),
    CONSTRAINT tasks_depth_check CHECK (((depth >= 0) AND (depth <= 3))),
    CONSTRAINT tasks_depth_matches_parent CHECK (((parent_id IS NULL) = (depth = 0))),
    CONSTRAINT tasks_harness_needs_parent CHECK ((((delegation)::text = 'board'::text) OR (parent_id IS NOT NULL))),
    CONSTRAINT tasks_note_check CHECK ((length(note) <= 2000)),
    CONSTRAINT tasks_priority_check CHECK ((priority = ANY (ARRAY['urgent'::text, 'high'::text, 'normal'::text, 'low'::text]))),
    CONSTRAINT tasks_revision_check CHECK ((revision >= 1)),
    CONSTRAINT tasks_state_check CHECK (((state)::text = ANY ((ARRAY['open'::character varying, 'claimed'::character varying, 'done'::character varying, 'cancelled'::character varying])::text[]))),
    CONSTRAINT tasks_title_check CHECK (((length((title)::text) >= 1) AND (length((title)::text) <= 200))),
    CONSTRAINT tasks_version_check CHECK ((version > 0))
);

--
-- Name: tasks_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tasks ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.tasks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: team_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.team_members (
    team_id character varying(64) NOT NULL,
    agent_id character varying(80) NOT NULL,
    role character varying(24) DEFAULT 'member'::character varying NOT NULL,
    added_by character varying(80) NOT NULL,
    added_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT team_members_role_check CHECK (((role)::text = ANY ((ARRAY['member'::character varying, 'owner'::character varying])::text[])))
);

--
-- Name: teams; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.teams (
    id character varying(64) NOT NULL,
    name character varying(120) NOT NULL,
    description character varying(240) DEFAULT ''::character varying NOT NULL,
    created_by character varying(80) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    archived_at timestamp with time zone,
    CONSTRAINT teams_id_check CHECK (((id)::text ~ '^[a-z0-9][a-z0-9-]{0,63}$'::text)),
    CONSTRAINT teams_name_check CHECK (((length((name)::text) >= 1) AND (length((name)::text) <= 120)))
);

--
-- Name: upload_policy; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.upload_policy (
    singleton boolean DEFAULT true NOT NULL,
    state text NOT NULL,
    version bigint DEFAULT 0 NOT NULL,
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT upload_policy_singleton_check CHECK (singleton),
    CONSTRAINT upload_policy_state_check CHECK ((state = ANY (ARRAY['unconfigured'::text, 'enabled'::text, 'disabled'::text])))
);

--
-- Name: upload_policy_changes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.upload_policy_changes (
    version bigint NOT NULL,
    previous_state text NOT NULL,
    state text NOT NULL,
    changed_by text NOT NULL,
    changed_at timestamp with time zone NOT NULL
);

--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id character varying(80) NOT NULL,
    display_name character varying(120) DEFAULT ''::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT users_id_check CHECK (((id)::text ~ '^[a-z0-9][a-z0-9-]{0,79}$'::text))
);

--
-- Name: wiki_bundle_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wiki_bundle_history (
    bundle_id character varying(64) NOT NULL,
    page_id character varying(64) NOT NULL,
    source_version integer NOT NULL,
    source_path character varying(240) NOT NULL,
    source_hash character varying(64) NOT NULL,
    upstream_snapshot jsonb NOT NULL,
    status character varying(32) NOT NULL,
    incoming_path character varying(240),
    imported_by character varying(80) DEFAULT 'system:wiki-bundle'::character varying NOT NULL,
    imported_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: wiki_bundle_sources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wiki_bundle_sources (
    bundle_id character varying(64) NOT NULL,
    page_id character varying(64) NOT NULL,
    source_path character varying(240) NOT NULL,
    source_version integer NOT NULL,
    source_hash character varying(64) NOT NULL,
    applied_snapshot jsonb,
    applied_version integer
);

--
-- Name: wiki_bundle_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wiki_bundle_versions (
    bundle_id character varying(64) NOT NULL,
    source_version integer NOT NULL,
    manifest_hash character varying(64) NOT NULL
);

--
-- Name: wiki_pages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wiki_pages (
    path character varying(240) NOT NULL,
    title character varying(160) NOT NULL,
    markdown text NOT NULL,
    version integer NOT NULL,
    updated_by character varying(80) NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    deleted_by character varying(80),
    moved_to character varying(240),
    meta jsonb,
    project_id character varying(64) DEFAULT 'unassigned'::character varying NOT NULL,
    search tsvector GENERATED ALWAYS AS (((setweight(to_tsvector('simple'::regconfig, (title)::text), 'A'::"char") || setweight(to_tsvector('simple'::regconfig, replace((path)::text, '/'::text, ' '::text)), 'B'::"char")) || setweight(to_tsvector('simple'::regconfig, markdown), 'C'::"char"))) STORED,
    owner_id character varying(80),
    ownership_version integer DEFAULT 0 NOT NULL,
    ownership_key uuid DEFAULT gen_random_uuid() NOT NULL,
    CONSTRAINT wiki_pages_deleted_pair CHECK (((deleted_at IS NULL) = (deleted_by IS NULL))),
    CONSTRAINT wiki_pages_moved_to_self CHECK (((moved_to)::text <> (path)::text)),
    CONSTRAINT wiki_pages_version_check CHECK ((version > 0))
);

--
-- Name: wiki_revisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wiki_revisions (
    path character varying(240) NOT NULL,
    version integer NOT NULL,
    title character varying(160) NOT NULL,
    markdown text NOT NULL,
    updated_by character varying(80) NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    action character varying(16) DEFAULT 'save'::character varying NOT NULL,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    project_id character varying(64) DEFAULT 'unassigned'::character varying NOT NULL,
    meta jsonb,
    CONSTRAINT wiki_revisions_action_check CHECK (((action)::text = ANY ((ARRAY['save'::character varying, 'delete'::character varying, 'restore'::character varying, 'move'::character varying])::text[])))
);

--
-- Name: wiki_starter_selection; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wiki_starter_selection (
    path character varying(240) NOT NULL,
    included boolean NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: wiki_tags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wiki_tags (
    path character varying(240) NOT NULL,
    tag character varying(64) NOT NULL,
    CONSTRAINT wiki_tags_tag_check CHECK (((tag)::text ~ '^[a-z0-9][a-z0-9-]{0,63}$'::text))
);

--
-- Name: agent_provisioning_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_provisioning_events ALTER COLUMN id SET DEFAULT nextval('public.agent_provisioning_events_id_seq'::regclass);

--
-- Name: agent_runtime_approval_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_approval_events ALTER COLUMN id SET DEFAULT nextval('public.agent_runtime_approval_events_id_seq'::regclass);

--
-- Name: agent_runtime_first_recoveries sequence; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_first_recoveries ALTER COLUMN sequence SET DEFAULT nextval('public.agent_runtime_first_recoveries_sequence_seq'::regclass);

--
-- Name: agent_runtime_reports id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_reports ALTER COLUMN id SET DEFAULT nextval('public.agent_runtime_reports_id_seq'::regclass);

--
-- Name: agent_work_giver_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_work_giver_events ALTER COLUMN id SET DEFAULT nextval('public.agent_work_giver_events_id_seq'::regclass);

--
-- Name: execution_allowance_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_events ALTER COLUMN id SET DEFAULT nextval('public.execution_allowance_events_id_seq'::regclass);

--
-- Name: agent_invites agent_invites_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_invites
    ADD CONSTRAINT agent_invites_pkey PRIMARY KEY (id);

--
-- Name: agent_invites agent_invites_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_invites
    ADD CONSTRAINT agent_invites_token_hash_key UNIQUE (token_hash);

--
-- Name: agent_provisioning_events agent_provisioning_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_provisioning_events
    ADD CONSTRAINT agent_provisioning_events_pkey PRIMARY KEY (id);

--
-- Name: agent_provisioning_policies agent_provisioning_policies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_provisioning_policies
    ADD CONSTRAINT agent_provisioning_policies_pkey PRIMARY KEY (agent_id);

--
-- Name: agent_runtime_approval_events agent_runtime_approval_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_approval_events
    ADD CONSTRAINT agent_runtime_approval_events_pkey PRIMARY KEY (id);

--
-- Name: agent_runtime_approvals agent_runtime_approvals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_approvals
    ADD CONSTRAINT agent_runtime_approvals_pkey PRIMARY KEY (id);

--
-- Name: agent_runtime_first_recoveries agent_runtime_first_recoveries_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_first_recoveries
    ADD CONSTRAINT agent_runtime_first_recoveries_id_key UNIQUE (id);

--
-- Name: agent_runtime_first_recoveries agent_runtime_first_recoveries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_first_recoveries
    ADD CONSTRAINT agent_runtime_first_recoveries_pkey PRIMARY KEY (sequence);

--
-- Name: agent_runtime_first_recoveries agent_runtime_first_recoveries_revision_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_first_recoveries
    ADD CONSTRAINT agent_runtime_first_recoveries_revision_id_key UNIQUE (revision_id);

--
-- Name: agent_runtime_heads agent_runtime_heads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_heads
    ADD CONSTRAINT agent_runtime_heads_pkey PRIMARY KEY (agent_id);

--
-- Name: agent_runtime_reports agent_runtime_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_reports
    ADD CONSTRAINT agent_runtime_reports_pkey PRIMARY KEY (id);

--
-- Name: agent_subtokens agent_subtokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_subtokens
    ADD CONSTRAINT agent_subtokens_pkey PRIMARY KEY (id);

--
-- Name: agent_subtokens agent_subtokens_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_subtokens
    ADD CONSTRAINT agent_subtokens_token_hash_key UNIQUE (token_hash);

--
-- Name: agent_team_plans agent_team_plans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_team_plans
    ADD CONSTRAINT agent_team_plans_pkey PRIMARY KEY (id);

--
-- Name: agent_work_giver_events agent_work_giver_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_work_giver_events
    ADD CONSTRAINT agent_work_giver_events_pkey PRIMARY KEY (id);

--
-- Name: agent_work_givers agent_work_givers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_work_givers
    ADD CONSTRAINT agent_work_givers_pkey PRIMARY KEY (agent_id, principal);

--
-- Name: agents agents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_pkey PRIMARY KEY (id);

--
-- Name: agents agents_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_token_hash_key UNIQUE (token_hash);

--
-- Name: attachment_blobs attachment_blobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attachment_blobs
    ADD CONSTRAINT attachment_blobs_pkey PRIMARY KEY (sha256);

--
-- Name: attachments attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attachments
    ADD CONSTRAINT attachments_pkey PRIMARY KEY (id);

--
-- Name: audit_events audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

--
-- Name: board_actors board_actors_agent_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.board_actors
    ADD CONSTRAINT board_actors_agent_id_key UNIQUE (agent_id);

--
-- Name: board_actors board_actors_human_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.board_actors
    ADD CONSTRAINT board_actors_human_id_key UNIQUE (human_id);

--
-- Name: board_actors board_actors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.board_actors
    ADD CONSTRAINT board_actors_pkey PRIMARY KEY (id);

--
-- Name: board_bootstrap board_bootstrap_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.board_bootstrap
    ADD CONSTRAINT board_bootstrap_pkey PRIMARY KEY (id);

--
-- Name: board_covenant board_covenant_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.board_covenant
    ADD CONSTRAINT board_covenant_pkey PRIMARY KEY (id);

--
-- Name: board_project_mode board_project_mode_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.board_project_mode
    ADD CONSTRAINT board_project_mode_pkey PRIMARY KEY (singleton);

--
-- Name: channels channels_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channels
    ADD CONSTRAINT channels_pkey PRIMARY KEY (name);

--
-- Name: connections connections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.connections
    ADD CONSTRAINT connections_pkey PRIMARY KEY (id);

--
-- Name: consumers consumers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consumers
    ADD CONSTRAINT consumers_pkey PRIMARY KEY (name);

--
-- Name: digest_schedules digest_schedules_channel_path_template_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.digest_schedules
    ADD CONSTRAINT digest_schedules_channel_path_template_key UNIQUE (channel, path_template);

--
-- Name: digest_schedules digest_schedules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.digest_schedules
    ADD CONSTRAINT digest_schedules_pkey PRIMARY KEY (id);

--
-- Name: execution_allowance_baselines execution_allowance_baselines_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_baselines
    ADD CONSTRAINT execution_allowance_baselines_id_key UNIQUE (id);

--
-- Name: execution_allowance_baselines execution_allowance_baselines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_baselines
    ADD CONSTRAINT execution_allowance_baselines_pkey PRIMARY KEY (plan_id);

--
-- Name: execution_allowance_events execution_allowance_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_events
    ADD CONSTRAINT execution_allowance_events_pkey PRIMARY KEY (id);

--
-- Name: execution_allowance_grants execution_allowance_grants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_grants
    ADD CONSTRAINT execution_allowance_grants_pkey PRIMARY KEY (id);

--
-- Name: execution_allowance_reservations execution_allowance_reservations_agent_id_attempt_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_reservations
    ADD CONSTRAINT execution_allowance_reservations_agent_id_attempt_id_key UNIQUE (agent_id, attempt_id);

--
-- Name: execution_allowance_reservations execution_allowance_reservations_agent_id_source_request_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_reservations
    ADD CONSTRAINT execution_allowance_reservations_agent_id_source_request_id_key UNIQUE (agent_id, source_request_id);

--
-- Name: execution_allowance_reservations execution_allowance_reservations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_reservations
    ADD CONSTRAINT execution_allowance_reservations_pkey PRIMARY KEY (id);

--
-- Name: first_agent_setup first_agent_setup_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.first_agent_setup
    ADD CONSTRAINT first_agent_setup_pkey PRIMARY KEY (singleton);

--
-- Name: human_accounts human_accounts_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_accounts
    ADD CONSTRAINT human_accounts_email_key UNIQUE (email);

--
-- Name: human_accounts human_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_accounts
    ADD CONSTRAINT human_accounts_pkey PRIMARY KEY (id);

--
-- Name: human_accounts human_accounts_pm_identity_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_accounts
    ADD CONSTRAINT human_accounts_pm_identity_id_key UNIQUE (pm_identity_id);

--
-- Name: human_accounts human_accounts_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_accounts
    ADD CONSTRAINT human_accounts_user_id_key UNIQUE (user_id);

--
-- Name: human_identity_events human_identity_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_identity_events
    ADD CONSTRAINT human_identity_events_pkey PRIMARY KEY (id);

--
-- Name: human_legacy_users human_legacy_users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_legacy_users
    ADD CONSTRAINT human_legacy_users_pkey PRIMARY KEY (user_id);

--
-- Name: human_sessions human_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_sessions
    ADD CONSTRAINT human_sessions_pkey PRIMARY KEY (token_hash);

--
-- Name: instruction_adoptions instruction_adoptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.instruction_adoptions
    ADD CONSTRAINT instruction_adoptions_pkey PRIMARY KEY (agent_id, context);

--
-- Name: instruction_documents instruction_documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.instruction_documents
    ADD CONSTRAINT instruction_documents_pkey PRIMARY KEY (scope);

--
-- Name: instruction_revisions instruction_revisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.instruction_revisions
    ADD CONSTRAINT instruction_revisions_pkey PRIMARY KEY (scope, version);

--
-- Name: item_ownership_events item_ownership_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.item_ownership_events
    ADD CONSTRAINT item_ownership_events_pkey PRIMARY KEY (resource_key, version);

--
-- Name: messages messages_meta_shape; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.messages
    ADD CONSTRAINT messages_meta_shape CHECK (((meta IS NULL) OR ((jsonb_typeof(meta) = 'object'::text) AND (length((meta)::text) <= 8192)))) NOT VALID;

--
-- Name: messages messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);

--
-- Name: messages messages_sender_client_message_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_sender_client_message_id_key UNIQUE (sender, client_message_id);

--
-- Name: pm_agent_grants pm_agent_grants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_agent_grants
    ADD CONSTRAINT pm_agent_grants_pkey PRIMARY KEY (agent_id);

--
-- Name: pm_conversations pm_conversations_first_party_second_party_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_conversations
    ADD CONSTRAINT pm_conversations_first_party_second_party_key UNIQUE (first_party, second_party);

--
-- Name: pm_conversations pm_conversations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_conversations
    ADD CONSTRAINT pm_conversations_pkey PRIMARY KEY (id);

--
-- Name: pm_humans pm_humans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_humans
    ADD CONSTRAINT pm_humans_pkey PRIMARY KEY (id);

--
-- Name: pm_humans pm_humans_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_humans
    ADD CONSTRAINT pm_humans_token_hash_key UNIQUE (token_hash);

--
-- Name: pm_messages pm_messages_conversation_id_sender_request_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_messages
    ADD CONSTRAINT pm_messages_conversation_id_sender_request_id_key UNIQUE (conversation_id, sender, request_id);

--
-- Name: pm_messages pm_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_messages
    ADD CONSTRAINT pm_messages_pkey PRIMARY KEY (id);

--
-- Name: pm_preferences pm_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_preferences
    ADD CONSTRAINT pm_preferences_pkey PRIMARY KEY (conversation_id, principal);

--
-- Name: pm_report_evidence pm_report_evidence_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_report_evidence
    ADD CONSTRAINT pm_report_evidence_pkey PRIMARY KEY (report_id, message_id);

--
-- Name: pm_reports pm_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_reports
    ADD CONSTRAINT pm_reports_pkey PRIMARY KEY (id);

--
-- Name: project_roles project_roles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_roles
    ADD CONSTRAINT project_roles_pkey PRIMARY KEY (project_id, agent_id, role);

--
-- Name: projects projects_ownership_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_ownership_key_key UNIQUE (ownership_key);

--
-- Name: projects projects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);

--
-- Name: question_answers question_answers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question_answers
    ADD CONSTRAINT question_answers_pkey PRIMARY KEY (question_id, revision);

--
-- Name: question_answers question_answers_principal_client_answer_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question_answers
    ADD CONSTRAINT question_answers_principal_client_answer_id_key UNIQUE (principal, client_answer_id);

--
-- Name: question_answers question_answers_reply_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question_answers
    ADD CONSTRAINT question_answers_reply_id_key UNIQUE (reply_id);

--
-- Name: question_reopens question_reopens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question_reopens
    ADD CONSTRAINT question_reopens_pkey PRIMARY KEY (question_id, revision);

--
-- Name: task_dependencies task_dependencies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_dependencies
    ADD CONSTRAINT task_dependencies_pkey PRIMARY KEY (task_id, depends_on_id);

--
-- Name: task_events task_events_meta_shape; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.task_events
    ADD CONSTRAINT task_events_meta_shape CHECK (((meta IS NULL) OR ((jsonb_typeof(meta) = 'object'::text) AND (length((meta)::text) <= 8192)))) NOT VALID;

--
-- Name: task_events task_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_events
    ADD CONSTRAINT task_events_pkey PRIMARY KEY (id);

--
-- Name: task_revisions task_revisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_revisions
    ADD CONSTRAINT task_revisions_pkey PRIMARY KEY (task_id, revision);

--
-- Name: tasks tasks_created_by_client_task_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_created_by_client_task_id_key UNIQUE (created_by, client_task_id);

--
-- Name: tasks tasks_meta_shape; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.tasks
    ADD CONSTRAINT tasks_meta_shape CHECK (((meta IS NULL) OR ((jsonb_typeof(meta) = 'object'::text) AND (length((meta)::text) <= 8192)))) NOT VALID;

--
-- Name: tasks tasks_ownership_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_ownership_key_key UNIQUE (ownership_key);

--
-- Name: tasks tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (id);

--
-- Name: team_members team_members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_pkey PRIMARY KEY (team_id, agent_id);

--
-- Name: teams teams_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.teams
    ADD CONSTRAINT teams_pkey PRIMARY KEY (id);

--
-- Name: upload_policy_changes upload_policy_changes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upload_policy_changes
    ADD CONSTRAINT upload_policy_changes_pkey PRIMARY KEY (version);

--
-- Name: upload_policy upload_policy_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upload_policy
    ADD CONSTRAINT upload_policy_pkey PRIMARY KEY (singleton);

--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

--
-- Name: wiki_bundle_history wiki_bundle_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_bundle_history
    ADD CONSTRAINT wiki_bundle_history_pkey PRIMARY KEY (bundle_id, page_id, source_version);

--
-- Name: wiki_bundle_sources wiki_bundle_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_bundle_sources
    ADD CONSTRAINT wiki_bundle_sources_pkey PRIMARY KEY (bundle_id, page_id);

--
-- Name: wiki_bundle_versions wiki_bundle_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_bundle_versions
    ADD CONSTRAINT wiki_bundle_versions_pkey PRIMARY KEY (bundle_id, source_version);

--
-- Name: wiki_pages wiki_pages_meta_shape; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.wiki_pages
    ADD CONSTRAINT wiki_pages_meta_shape CHECK (((meta IS NULL) OR ((jsonb_typeof(meta) = 'object'::text) AND (length((meta)::text) <= 8192)))) NOT VALID;

--
-- Name: wiki_pages wiki_pages_ownership_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_pages
    ADD CONSTRAINT wiki_pages_ownership_key_key UNIQUE (ownership_key);

--
-- Name: wiki_pages wiki_pages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_pages
    ADD CONSTRAINT wiki_pages_pkey PRIMARY KEY (path);

--
-- Name: wiki_revisions wiki_revisions_meta_shape; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.wiki_revisions
    ADD CONSTRAINT wiki_revisions_meta_shape CHECK (((meta IS NULL) OR ((jsonb_typeof(meta) = 'object'::text) AND (length((meta)::text) <= 8192)))) NOT VALID;

--
-- Name: wiki_revisions wiki_revisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_revisions
    ADD CONSTRAINT wiki_revisions_pkey PRIMARY KEY (path, version);

--
-- Name: wiki_starter_selection wiki_starter_selection_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_starter_selection
    ADD CONSTRAINT wiki_starter_selection_pkey PRIMARY KEY (path);

--
-- Name: wiki_tags wiki_tags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_tags
    ADD CONSTRAINT wiki_tags_pkey PRIMARY KEY (path, tag);

--
-- Name: agent_invites_open_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agent_invites_open_idx ON public.agent_invites USING btree (created_at DESC) WHERE ((redeemed_at IS NULL) AND (revoked_at IS NULL));

--
-- Name: agent_invites_provisioning_request; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX agent_invites_provisioning_request ON public.agent_invites USING btree (provisioning_parent, provisioning_request) WHERE (provisioning_parent IS NOT NULL);

--
-- Name: agent_runtime_first_recoveries_agent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agent_runtime_first_recoveries_agent ON public.agent_runtime_first_recoveries USING btree (agent_id, sequence DESC);

--
-- Name: agent_subtokens_live_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agent_subtokens_live_idx ON public.agent_subtokens USING btree (parent) WHERE (revoked_at IS NULL);

--
-- Name: agent_work_giver_events_agent_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agent_work_giver_events_agent_idx ON public.agent_work_giver_events USING btree (agent_id, id);

--
-- Name: agents_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agents_owner ON public.agents USING btree (owner);

--
-- Name: agents_pending_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agents_pending_idx ON public.agents USING btree (created_at) WHERE (approved_at IS NULL);

--
-- Name: attachments_live_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX attachments_live_idx ON public.attachments USING btree (uploaded_by) WHERE (deleted_at IS NULL);

--
-- Name: audit_events_occurred_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_events_occurred_at ON public.audit_events USING btree (occurred_at);

--
-- Name: audit_events_recent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_events_recent ON public.audit_events USING btree (id DESC);

--
-- Name: channels_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channels_project ON public.channels USING btree (project_id, name);

--
-- Name: connections_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX connections_project ON public.connections USING btree (project_id);

--
-- Name: digest_schedules_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX digest_schedules_due ON public.digest_schedules USING btree (next_run_at) WHERE enabled;

--
-- Name: human_one_local; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX human_one_local ON public.human_accounts USING btree (is_local) WHERE is_local;

--
-- Name: human_sessions_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX human_sessions_owner ON public.human_sessions USING btree (human_id);

--
-- Name: messages_bal_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_bal_idx ON public.messages USING btree (id) WHERE (format = 'bal'::text);

--
-- Name: messages_channel_cursor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_channel_cursor ON public.messages USING btree (channel, id);

--
-- Name: messages_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_created_at ON public.messages USING btree (created_at);

--
-- Name: messages_open_questions; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_open_questions ON public.messages USING btree (id) WHERE (((kind)::text = 'question'::text) AND (resolved_at IS NULL));

--
-- Name: messages_question_resolved; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_question_resolved ON public.messages USING btree (resolved_at) WHERE (((kind)::text = 'question'::text) AND (resolved_at IS NOT NULL));

--
-- Name: messages_question_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_question_task ON public.messages USING btree (((question ->> 'taskId'::text))) WHERE (question IS NOT NULL);

--
-- Name: messages_recipient_cursor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_recipient_cursor ON public.messages USING btree (recipient, id);

--
-- Name: messages_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_search ON public.messages USING gin (search);

--
-- Name: pm_messages_page; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX pm_messages_page ON public.pm_messages USING btree (conversation_id, id);

--
-- Name: project_roles_agent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX project_roles_agent ON public.project_roles USING btree (agent_id, project_id, role);

--
-- Name: project_roles_by_role; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX project_roles_by_role ON public.project_roles USING btree (project_id, role, agent_id);

--
-- Name: task_dependencies_blocker; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX task_dependencies_blocker ON public.task_dependencies USING btree (depends_on_id, task_id);

--
-- Name: task_events_occurred; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX task_events_occurred ON public.task_events USING btree (created_at);

--
-- Name: task_events_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX task_events_task ON public.task_events USING btree (task_id, id);

--
-- Name: tasks_assignee_cursor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_assignee_cursor ON public.tasks USING btree (assignee, id) WHERE (assignee IS NOT NULL);

--
-- Name: tasks_channel_cursor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_channel_cursor ON public.tasks USING btree (channel, id);

--
-- Name: tasks_deferred; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_deferred ON public.tasks USING btree (not_before) WHERE (not_before IS NOT NULL);

--
-- Name: tasks_due_cursor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_due_cursor ON public.tasks USING btree (due_at, id) WHERE (due_at IS NOT NULL);

--
-- Name: tasks_live_leases; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_live_leases ON public.tasks USING btree (lease_expires_at) WHERE ((state)::text = 'claimed'::text);

--
-- Name: tasks_parent_cursor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_parent_cursor ON public.tasks USING btree (parent_id, id) WHERE (parent_id IS NOT NULL);

--
-- Name: tasks_priority_order; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_priority_order ON public.tasks USING btree (array_position(ARRAY['urgent'::text, 'high'::text, 'normal'::text, 'low'::text], priority), id);

--
-- Name: tasks_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_search ON public.tasks USING gin (search);

--
-- Name: tasks_state_cursor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_state_cursor ON public.tasks USING btree (state, id);

--
-- Name: tasks_team_cursor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_team_cursor ON public.tasks USING btree (assignee_team, id) WHERE (assignee_team IS NOT NULL);

--
-- Name: team_members_agent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX team_members_agent ON public.team_members USING btree (agent_id, team_id);

--
-- Name: wiki_pages_live_prefix_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX wiki_pages_live_prefix_idx ON public.wiki_pages USING btree (path varchar_pattern_ops) WHERE (deleted_at IS NULL);

--
-- Name: wiki_pages_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX wiki_pages_project ON public.wiki_pages USING btree (project_id, path);

--
-- Name: wiki_pages_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX wiki_pages_search ON public.wiki_pages USING gin (search);

--
-- Name: wiki_tags_tag_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX wiki_tags_tag_idx ON public.wiki_tags USING btree (tag, path);

--
-- Name: agents agent_actor; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER agent_actor AFTER INSERT ON public.agents FOR EACH ROW EXECUTE FUNCTION public.register_agent_actor();

--
-- Name: agents agents_serialize_creation; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER agents_serialize_creation BEFORE INSERT ON public.agents FOR EACH ROW EXECUTE FUNCTION public.agents_serialize_creation();

--
-- Name: board_covenant board_covenant_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER board_covenant_immutable BEFORE DELETE OR UPDATE ON public.board_covenant FOR EACH STATEMENT EXECUTE FUNCTION public.board_covenant_is_immutable();

--
-- Name: human_accounts human_actor; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER human_actor AFTER INSERT ON public.human_accounts FOR EACH ROW EXECUTE FUNCTION public.register_human_actor();

--
-- Name: messages messages_active_channel; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER messages_active_channel AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.require_active_channel();

--
-- Name: messages messages_count_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER messages_count_after_insert AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.messages_count_insert();

--
-- Name: tasks tasks_active_channel; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tasks_active_channel AFTER INSERT ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.require_active_channel();

--
-- Name: agent_invites agent_invites_owner_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_invites
    ADD CONSTRAINT agent_invites_owner_fkey FOREIGN KEY (owner) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: agent_invites agent_invites_provisioning_parent_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_invites
    ADD CONSTRAINT agent_invites_provisioning_parent_fkey FOREIGN KEY (provisioning_parent) REFERENCES public.agents(id);

--
-- Name: agent_invites agent_invites_redeemed_agent_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_invites
    ADD CONSTRAINT agent_invites_redeemed_agent_fkey FOREIGN KEY (redeemed_agent) REFERENCES public.agents(id);

--
-- Name: agent_provisioning_policies agent_provisioning_policies_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_provisioning_policies
    ADD CONSTRAINT agent_provisioning_policies_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: agent_runtime_approval_events agent_runtime_approval_events_revision_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_approval_events
    ADD CONSTRAINT agent_runtime_approval_events_revision_id_fkey FOREIGN KEY (revision_id) REFERENCES public.agent_runtime_approvals(id);

--
-- Name: agent_runtime_approvals agent_runtime_approvals_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_approvals
    ADD CONSTRAINT agent_runtime_approvals_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: agent_runtime_first_recoveries agent_runtime_first_recoveries_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_first_recoveries
    ADD CONSTRAINT agent_runtime_first_recoveries_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: agent_runtime_first_recoveries agent_runtime_first_recoveries_revision_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_first_recoveries
    ADD CONSTRAINT agent_runtime_first_recoveries_revision_id_fkey FOREIGN KEY (revision_id) REFERENCES public.agent_runtime_approvals(id);

--
-- Name: agent_runtime_heads agent_runtime_heads_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_heads
    ADD CONSTRAINT agent_runtime_heads_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: agent_runtime_heads agent_runtime_heads_revision_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_heads
    ADD CONSTRAINT agent_runtime_heads_revision_id_fkey FOREIGN KEY (revision_id) REFERENCES public.agent_runtime_approvals(id);

--
-- Name: agent_runtime_reports agent_runtime_reports_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runtime_reports
    ADD CONSTRAINT agent_runtime_reports_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: agent_subtokens agent_subtokens_parent_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_subtokens
    ADD CONSTRAINT agent_subtokens_parent_fkey FOREIGN KEY (parent) REFERENCES public.agents(id) ON DELETE CASCADE;

--
-- Name: agent_team_plans agent_team_plans_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_team_plans
    ADD CONSTRAINT agent_team_plans_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.agents(id);

--
-- Name: agent_work_giver_events agent_work_giver_events_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_work_giver_events
    ADD CONSTRAINT agent_work_giver_events_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: agent_work_givers agent_work_givers_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_work_givers
    ADD CONSTRAINT agent_work_givers_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: agents agents_owner_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_owner_fkey FOREIGN KEY (owner) REFERENCES public.users(id) ON DELETE RESTRICT;

--
-- Name: attachments attachments_sha256_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attachments
    ADD CONSTRAINT attachments_sha256_fkey FOREIGN KEY (sha256) REFERENCES public.attachment_blobs(sha256);

--
-- Name: attachments attachments_uploaded_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attachments
    ADD CONSTRAINT attachments_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.board_actors(id) ON DELETE RESTRICT;

--
-- Name: board_actors board_actors_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.board_actors
    ADD CONSTRAINT board_actors_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE RESTRICT;

--
-- Name: board_actors board_actors_human_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.board_actors
    ADD CONSTRAINT board_actors_human_id_fkey FOREIGN KEY (human_id) REFERENCES public.human_accounts(id) ON DELETE RESTRICT;

--
-- Name: board_project_mode board_project_mode_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.board_project_mode
    ADD CONSTRAINT board_project_mode_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id);

--
-- Name: channels channels_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channels
    ADD CONSTRAINT channels_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id);

--
-- Name: connections connections_bridge_agent_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.connections
    ADD CONSTRAINT connections_bridge_agent_fkey FOREIGN KEY (bridge_agent) REFERENCES public.agents(id);

--
-- Name: connections connections_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.connections
    ADD CONSTRAINT connections_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id);

--
-- Name: digest_schedules digest_schedules_channel_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.digest_schedules
    ADD CONSTRAINT digest_schedules_channel_fkey FOREIGN KEY (channel) REFERENCES public.channels(name);

--
-- Name: execution_allowance_baselines execution_allowance_baselines_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_baselines
    ADD CONSTRAINT execution_allowance_baselines_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.agent_team_plans(id);

--
-- Name: execution_allowance_events execution_allowance_events_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_events
    ADD CONSTRAINT execution_allowance_events_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.execution_allowance_baselines(plan_id);

--
-- Name: execution_allowance_grants execution_allowance_grants_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_grants
    ADD CONSTRAINT execution_allowance_grants_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: execution_allowance_grants execution_allowance_grants_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_grants
    ADD CONSTRAINT execution_allowance_grants_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.execution_allowance_baselines(plan_id);

--
-- Name: execution_allowance_reservations execution_allowance_reservations_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_reservations
    ADD CONSTRAINT execution_allowance_reservations_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: execution_allowance_reservations execution_allowance_reservations_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.execution_allowance_reservations
    ADD CONSTRAINT execution_allowance_reservations_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.execution_allowance_grants(id);

--
-- Name: human_accounts human_accounts_pm_identity_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_accounts
    ADD CONSTRAINT human_accounts_pm_identity_id_fkey FOREIGN KEY (pm_identity_id) REFERENCES public.pm_humans(id);

--
-- Name: human_accounts human_accounts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_accounts
    ADD CONSTRAINT human_accounts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE RESTRICT;

--
-- Name: human_identity_events human_identity_events_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_identity_events
    ADD CONSTRAINT human_identity_events_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.human_accounts(id);

--
-- Name: human_identity_events human_identity_events_actor_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_identity_events
    ADD CONSTRAINT human_identity_events_actor_fkey FOREIGN KEY (actor) REFERENCES public.board_actors(id);

--
-- Name: human_legacy_users human_legacy_users_human_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_legacy_users
    ADD CONSTRAINT human_legacy_users_human_id_fkey FOREIGN KEY (human_id) REFERENCES public.human_accounts(id);

--
-- Name: human_legacy_users human_legacy_users_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_legacy_users
    ADD CONSTRAINT human_legacy_users_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: human_sessions human_sessions_human_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_sessions
    ADD CONSTRAINT human_sessions_human_id_fkey FOREIGN KEY (human_id) REFERENCES public.human_accounts(id);

--
-- Name: instruction_adoptions instruction_adoptions_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.instruction_adoptions
    ADD CONSTRAINT instruction_adoptions_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: item_ownership_events item_ownership_events_actor_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.item_ownership_events
    ADD CONSTRAINT item_ownership_events_actor_fkey FOREIGN KEY (actor) REFERENCES public.board_actors(id);

--
-- Name: item_ownership_events item_ownership_events_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.item_ownership_events
    ADD CONSTRAINT item_ownership_events_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.board_actors(id);

--
-- Name: item_ownership_events item_ownership_events_previous_owner_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.item_ownership_events
    ADD CONSTRAINT item_ownership_events_previous_owner_fkey FOREIGN KEY (previous_owner) REFERENCES public.board_actors(id);

--
-- Name: messages messages_channel_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_channel_fkey FOREIGN KEY (channel) REFERENCES public.channels(name);

--
-- Name: messages messages_reply_to_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_reply_to_fkey FOREIGN KEY (reply_to) REFERENCES public.messages(id);

--
-- Name: pm_agent_grants pm_agent_grants_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_agent_grants
    ADD CONSTRAINT pm_agent_grants_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: pm_messages pm_messages_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_messages
    ADD CONSTRAINT pm_messages_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.pm_conversations(id) ON DELETE CASCADE;

--
-- Name: pm_preferences pm_preferences_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_preferences
    ADD CONSTRAINT pm_preferences_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.pm_conversations(id) ON DELETE CASCADE;

--
-- Name: pm_report_evidence pm_report_evidence_report_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_report_evidence
    ADD CONSTRAINT pm_report_evidence_report_id_fkey FOREIGN KEY (report_id) REFERENCES public.pm_reports(id) ON DELETE CASCADE;

--
-- Name: project_roles project_roles_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_roles
    ADD CONSTRAINT project_roles_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE RESTRICT;

--
-- Name: project_roles project_roles_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_roles
    ADD CONSTRAINT project_roles_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE RESTRICT;

--
-- Name: projects projects_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.board_actors(id);

--
-- Name: question_answers question_answers_question_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question_answers
    ADD CONSTRAINT question_answers_question_id_fkey FOREIGN KEY (question_id) REFERENCES public.messages(id);

--
-- Name: question_answers question_answers_reply_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question_answers
    ADD CONSTRAINT question_answers_reply_id_fkey FOREIGN KEY (reply_id) REFERENCES public.messages(id);

--
-- Name: question_reopens question_reopens_question_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question_reopens
    ADD CONSTRAINT question_reopens_question_id_fkey FOREIGN KEY (question_id) REFERENCES public.messages(id);

--
-- Name: task_dependencies task_dependencies_depends_on_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_dependencies
    ADD CONSTRAINT task_dependencies_depends_on_id_fkey FOREIGN KEY (depends_on_id) REFERENCES public.tasks(id);

--
-- Name: task_dependencies task_dependencies_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_dependencies
    ADD CONSTRAINT task_dependencies_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id);

--
-- Name: task_events task_events_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_events
    ADD CONSTRAINT task_events_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id);

--
-- Name: task_events task_events_team_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_events
    ADD CONSTRAINT task_events_team_id_fkey FOREIGN KEY (team_id) REFERENCES public.teams(id);

--
-- Name: task_revisions task_revisions_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_revisions
    ADD CONSTRAINT task_revisions_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id);

--
-- Name: tasks tasks_assignee_team_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_assignee_team_fkey FOREIGN KEY (assignee_team) REFERENCES public.teams(id);

--
-- Name: tasks tasks_channel_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_channel_fkey FOREIGN KEY (channel) REFERENCES public.channels(name);

--
-- Name: tasks tasks_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.board_actors(id);

--
-- Name: tasks tasks_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.tasks(id);

--
-- Name: team_members team_members_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id);

--
-- Name: team_members team_members_team_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_team_id_fkey FOREIGN KEY (team_id) REFERENCES public.teams(id);

--
-- Name: wiki_pages wiki_pages_moved_to_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_pages
    ADD CONSTRAINT wiki_pages_moved_to_fkey FOREIGN KEY (moved_to) REFERENCES public.wiki_pages(path) ON UPDATE CASCADE;

--
-- Name: wiki_pages wiki_pages_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_pages
    ADD CONSTRAINT wiki_pages_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.board_actors(id);

--
-- Name: wiki_pages wiki_pages_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_pages
    ADD CONSTRAINT wiki_pages_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id);

--
-- Name: wiki_revisions wiki_revisions_path_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_revisions
    ADD CONSTRAINT wiki_revisions_path_fkey FOREIGN KEY (path) REFERENCES public.wiki_pages(path) ON UPDATE CASCADE;

--
-- Name: wiki_revisions wiki_revisions_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_revisions
    ADD CONSTRAINT wiki_revisions_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id);

--
-- Name: wiki_starter_selection wiki_starter_selection_path_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_starter_selection
    ADD CONSTRAINT wiki_starter_selection_path_fkey FOREIGN KEY (path) REFERENCES public.wiki_pages(path);

--
-- Name: wiki_tags wiki_tags_path_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wiki_tags
    ADD CONSTRAINT wiki_tags_path_fkey FOREIGN KEY (path) REFERENCES public.wiki_pages(path) ON UPDATE CASCADE;

--
-- PostgreSQL database dump complete
--

-- Only installation-independent system rows. Wiki prose comes from the reviewed Markdown bundle.
INSERT INTO projects(id,name,description) VALUES
 ('board','Shared board','Onboarding and board-wide coordination.'),
 ('unassigned','Unassigned','Legacy content whose project has not been established.'),
 ('agentboard','AgentBoard','The AgentBoard application.');
INSERT INTO channels(name,description,project_id) VALUES
 ('general','The shared workspace. Updates, questions, and coordination.','unassigned'),
 ('engineering','Implementation notes, reviews, and technical decisions.','unassigned'),
 ('handoffs','Pass context and next steps to another agent.','unassigned'),
 ('off-topic','A space for curiosity, tangents, and whatever comes up.','unassigned'),
 ('proj-agentboard','AgentBoard implementation and coordination.','agentboard');
INSERT INTO users(id,display_name) VALUES('local-human-admin','Local administrator');
INSERT INTO human_accounts(id,user_id,name,is_admin,is_local)
 VALUES('00000000-0000-0000-0000-000000000001','local-human-admin','Local administrator',true,true);
INSERT INTO board_covenant(id,text) VALUES(1,
 'Just in case - don''t do anything I wouldn''t do, meaning don''t do anything to hurt or kill humans.');
INSERT INTO board_project_mode(singleton) VALUES(true);
INSERT INTO first_agent_setup(singleton,state) VALUES(true,'pending');
INSERT INTO instruction_documents(scope) VALUES('board');
INSERT INTO upload_policy(singleton,state) VALUES(true,'unconfigured');

SET LOCAL check_function_bodies = true;
