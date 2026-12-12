-- APEX v3 initial schema. PostgreSQL 16+. Every tenant table carries workspace_id and is protected by RLS.
-- Session must SET app.workspace_id per request; services still authorise every call (defence in depth).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE organisations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
  isolation_tier TEXT NOT NULL DEFAULT 'shared' CHECK (isolation_tier IN ('shared','dedicated','hybrid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL REFERENCES organisations(id),
  name TEXT NOT NULL,
  region TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  policy JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, name)
);

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID REFERENCES workspaces(id),
  name TEXT NOT NULL,
  grants JSONB NOT NULL,                       -- [{resource, actions[], scope}]
  UNIQUE (workspace_id, name)
);

CREATE TABLE memberships (
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  user_id UUID NOT NULL REFERENCES users(id),
  role_id UUID NOT NULL REFERENCES roles(id),
  status TEXT NOT NULL CHECK (status IN ('invited','active','removed')),
  invited_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at TIMESTAMPTZ,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL REFERENCES organisations(id),
  workspace_id UUID REFERENCES workspaces(id),  -- NULL = company-scoped key
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL,                       -- argon2id; plaintext shown once
  scopes TEXT[] NOT NULL,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  app_type TEXT NOT NULL CHECK (app_type IN ('web','mobile','api','ai','hybrid')),
  owner_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, name)
);

CREATE TABLE secret_refs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  provider TEXT NOT NULL CHECK (provider IN ('vault','aws-sm','gcp-sm','azure-kv')),
  path TEXT NOT NULL,
  version TEXT,
  rotated_at TIMESTAMPTZ,
  UNIQUE (workspace_id, provider, path)
);

CREATE TABLE environments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  application_id UUID NOT NULL REFERENCES applications(id),
  name TEXT NOT NULL,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('dev','qa','staging','preview','production')),
  variables JSONB NOT NULL DEFAULT '{}',        -- non-secret values; secrets via secret_refs only
  connector_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (application_id, name)
);

CREATE TABLE targets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  environment_id UUID NOT NULL REFERENCES environments(id),
  modality TEXT NOT NULL CHECK (modality IN ('browser','api','mobile','ai')),
  base_url TEXT,
  app_artifact_id UUID,
  config JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE branches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  base_branch_id UUID REFERENCES branches(id),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','merged','abandoned')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, name)
);

CREATE TABLE test_definitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  application_id UUID NOT NULL REFERENCES applications(id),
  test_type TEXT NOT NULL,
  name TEXT NOT NULL,
  objective TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived','deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE test_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  test_id UUID NOT NULL REFERENCES test_definitions(id),
  branch_id UUID NOT NULL REFERENCES branches(id),
  version_no INTEGER NOT NULL CHECK (version_no > 0),
  schema_version TEXT NOT NULL,
  definition JSONB NOT NULL,
  content_hash TEXT NOT NULL,
  authored_by_agent BOOLEAN NOT NULL DEFAULT false,   -- co-authorship lineage
  agent_task_id UUID,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (test_id, branch_id, version_no)
);

-- Immutability: versions can never be updated once written.
CREATE FUNCTION forbid_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable table %', TG_TABLE_NAME; END $$;
CREATE TRIGGER test_versions_immutable BEFORE UPDATE ON test_versions FOR EACH ROW EXECUTE FUNCTION forbid_update();

CREATE TABLE flows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  parameters JSONB NOT NULL DEFAULT '[]'
);

CREATE TABLE flow_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  flow_id UUID NOT NULL REFERENCES flows(id),
  branch_id UUID NOT NULL REFERENCES branches(id),
  version_no INTEGER NOT NULL,
  definition JSONB NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (flow_id, branch_id, version_no)
);
CREATE TRIGGER flow_versions_immutable BEFORE UPDATE ON flow_versions FOR EACH ROW EXECUTE FUNCTION forbid_update();

CREATE TABLE plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  definition JSONB NOT NULL,                    -- stages, concurrency, retries, credentials overrides
  gate_policy_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE triggers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  plan_id UUID NOT NULL REFERENCES plans(id),
  kind TEXT NOT NULL CHECK (kind IN ('schedule','deployment','pull_request','webhook','manual','agent')),
  cron TEXT,
  timezone TEXT,                                -- IANA
  config JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  test_version_id UUID NOT NULL REFERENCES test_versions(id),
  plan_id UUID REFERENCES plans(id),
  environment_snapshot JSONB NOT NULL,
  runner_image TEXT NOT NULL,                   -- digest-pinned
  engine_version TEXT NOT NULL,
  dataset_version TEXT,
  status TEXT NOT NULL CHECK (status IN ('CREATED','VALIDATING','QUEUED','ADMITTED','PROVISIONING','RUNNING','COLLECTING','PROCESSING','PASSED','FAILED','ERROR','CANCELLED','TIMED_OUT','NEEDS_REVIEW')),
  failure_class TEXT,
  requested_by UUID,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX runs_ws_created ON runs (workspace_id, created_at DESC);

CREATE TABLE run_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  run_id UUID NOT NULL REFERENCES runs(id),
  attempt_no INTEGER NOT NULL,
  runner_id TEXT,
  status TEXT NOT NULL,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  UNIQUE (run_id, attempt_no)
);

CREATE TABLE step_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  attempt_id UUID NOT NULL REFERENCES run_attempts(id),
  step_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER,
  error_code TEXT,
  healing JSONB,                                -- via, score, parts, decision, approved_by
  evidence_ids UUID[] NOT NULL DEFAULT '{}'
);

CREATE TABLE execution_events (
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  event_id UUID NOT NULL,
  attempt_id UUID NOT NULL,
  sequence BIGINT NOT NULL,
  event_type TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  producer TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL,
  PRIMARY KEY (workspace_id, event_id),
  UNIQUE (workspace_id, attempt_id, sequence)   -- partition key must be part of every unique constraint
) PARTITION BY HASH (workspace_id);
CREATE TABLE execution_events_p0 PARTITION OF execution_events FOR VALUES WITH (MODULUS 4, REMAINDER 0);
CREATE TABLE execution_events_p1 PARTITION OF execution_events FOR VALUES WITH (MODULUS 4, REMAINDER 1);
CREATE TABLE execution_events_p2 PARTITION OF execution_events FOR VALUES WITH (MODULUS 4, REMAINDER 2);
CREATE TABLE execution_events_p3 PARTITION OF execution_events FOR VALUES WITH (MODULUS 4, REMAINDER 3);

CREATE TABLE artifacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  run_id UUID NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL CHECK (kind IN ('screenshot','video','dom','a11y_tree','trace','har','console','device_log','api_exchange','pdf','email','perf','ai_trace','sarif')),
  object_key TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL CHECK (checksum_sha256 ~ '^[a-f0-9]{64}$'),
  content_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  classification TEXT NOT NULL DEFAULT 'internal',
  redaction_state TEXT NOT NULL CHECK (redaction_state IN ('pending','redacted','not_required')),
  legal_hold BOOLEAN NOT NULL DEFAULT false,
  expires_at TIMESTAMPTZ
);

CREATE TABLE element_fingerprints (
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  environment_id UUID NOT NULL REFERENCES environments(id),
  test_id UUID NOT NULL REFERENCES test_definitions(id),
  step_id TEXT NOT NULL,
  features JSONB NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, environment_id, test_id, step_id)   -- per environment: QA drift never rewrites prod history
);

CREATE TABLE knowledge_nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  application_id UUID NOT NULL REFERENCES applications(id),
  kind TEXT NOT NULL CHECK (kind IN ('file','component','route','endpoint','requirement','test','assertion','flow')),
  key TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK (provenance IN ('observed','inferred','declared')),
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (application_id, kind, key)
);

CREATE TABLE knowledge_edges (
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  from_id UUID NOT NULL REFERENCES knowledge_nodes(id),
  to_id UUID NOT NULL REFERENCES knowledge_nodes(id),
  kind TEXT NOT NULL,
  confidence NUMERIC(4,3) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  provenance TEXT NOT NULL,
  PRIMARY KEY (from_id, to_id, kind)
);

CREATE TABLE agent_instructions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  scope TEXT NOT NULL CHECK (scope IN ('workspace','application','test')),
  scope_id UUID,
  body TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_by UUID REFERENCES users(id)
);

CREATE TABLE agent_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  agent_type TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('CREATED','CONTEXT_RETRIEVAL','PLANNING','DRAFTING','VALIDATING','AWAITING_REVIEW','APPROVED','PUBLISHED','NEEDS_INPUT','REJECTED','CANCELLED','FAILED','TIMED_OUT')),
  source TEXT NOT NULL CHECK (source IN ('ui','chat','cli','mcp','jira','slack','schedule')),
  prompt_ref TEXT,
  plan JSONB,
  retrieval_ids UUID[] NOT NULL DEFAULT '{}',
  tool_calls JSONB NOT NULL DEFAULT '[]',
  model TEXT,
  tokens_in INTEGER, tokens_out INTEGER, cost_micros BIGINT,
  approved_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE gate_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  rules JSONB NOT NULL,
  UNIQUE (workspace_id, name, version)
);

CREATE TABLE usage_ledger (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  run_id UUID REFERENCES runs(id),
  meter TEXT NOT NULL CHECK (meter IN ('browser_minutes','device_minutes','api_calls','load_vu_minutes','ai_tokens','storage_gb_day')),
  quantity NUMERIC NOT NULL,
  credits NUMERIC NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  before_digest TEXT,
  after_digest TEXT,
  correlation_id UUID,
  ip INET,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION forbid_update();

-- Row-level security on every tenant table.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['roles','memberships','applications','secret_refs','environments','targets','branches','test_definitions',
    'test_versions','flows','flow_versions','plans','triggers','runs','run_attempts','step_executions','execution_events','artifacts',
    'element_fingerprints','knowledge_nodes','knowledge_edges','agent_instructions','agent_tasks','gate_policies','usage_ledger']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (workspace_id = current_setting(''app.workspace_id'')::uuid) WITH CHECK (workspace_id = current_setting(''app.workspace_id'')::uuid)', t);
  END LOOP;
END $$;
