-- APEX v5: visual CI/CD workflows (versioned graphs, runs, node runs, approvals), requirements and traceability links,
-- agent guardrail policies and the agent action queue. Every table is tenant-scoped with forced row-level security.
BEGIN;

CREATE TABLE workflows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  slug TEXT NOT NULL CHECK (slug ~ '^[A-Za-z0-9._-]{1,80}$'),
  name TEXT NOT NULL,
  webhook_secret_ref UUID REFERENCES secret_refs(id),          -- the signing secret lives in the secret store, never here
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, slug)
);
CREATE TABLE workflow_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version INT NOT NULL CHECK (version >= 1),
  definition JSONB NOT NULL CHECK (definition->>'schemaVersion' = '1.0' AND jsonb_typeof(definition->'nodes') = 'array'
                                   AND jsonb_array_length(definition->'nodes') BETWEEN 1 AND 200),
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, version)
);
CREATE TABLE workflow_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  workflow_version_id UUID NOT NULL REFERENCES workflow_versions(id),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','cancelled')),
  trigger TEXT NOT NULL CHECK (trigger ~ '^(manual|webhook|push|pull_request|schedule:.+)$'),
  started_by TEXT NOT NULL,
  inputs JSONB NOT NULL DEFAULT '{}',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  CHECK ((status = 'running') = (finished_at IS NULL))
);
CREATE INDEX workflow_runs_recent ON workflow_runs (workspace_id, started_at DESC);
CREATE TABLE workflow_node_runs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  workflow_run_id UUID NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('run_test','run_plan','impact','gate','approval','notify','http','condition','delay','set')),
  status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','skipped','cancelled','waiting_approval')),
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 6),
  outputs JSONB,
  error TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  UNIQUE (workflow_run_id, node_id)
);
CREATE TABLE workflow_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  workflow_run_id UUID NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decision TEXT CHECK (decision IN ('approved','rejected')),
  decided_by TEXT,
  comment TEXT,
  decided_at TIMESTAMPTZ,
  CHECK ((decision IS NULL) = (decided_at IS NULL)),
  UNIQUE (workflow_run_id, node_id)
);

CREATE TABLE requirements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  key TEXT NOT NULL,                                            -- e.g. REQ-12 or a Jira key
  title TEXT NOT NULL,
  source TEXT,
  priority TEXT CHECK (priority IN ('high','medium','low')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, key)
);
CREATE TABLE requirement_links (
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  requirement_id UUID NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  test_definition_id UUID NOT NULL REFERENCES test_definitions(id) ON DELETE CASCADE,
  PRIMARY KEY (requirement_id, test_definition_id)
);

CREATE TABLE guardrail_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  version INT NOT NULL CHECK (version >= 1),
  rules JSONB NOT NULL CHECK (jsonb_typeof(rules) = 'array'),
  changed_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, version)
);
CREATE TABLE agent_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  agent_id TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  environment TEXT,
  payload JSONB,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','executed','blocked')),
  reason TEXT NOT NULL,
  policy_version INT NOT NULL,
  decided_by TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  CHECK (decided_by IS NULL OR decided_by <> agent_id)         -- separation of duties: an agent never approves itself
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['workflows','workflow_versions','workflow_runs','workflow_node_runs','workflow_approvals',
    'requirements','requirement_links','guardrail_policies','agent_actions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (workspace_id = current_setting(''app.workspace_id'')::uuid) WITH CHECK (workspace_id = current_setting(''app.workspace_id'')::uuid)', t);
  END LOOP;
END $$;

-- Workflow versions and guardrail policies are immutable once written (new versions only).
CREATE TRIGGER workflow_versions_immutable BEFORE UPDATE OR DELETE ON workflow_versions FOR EACH ROW EXECUTE FUNCTION forbid_update();
CREATE TRIGGER guardrail_policies_immutable BEFORE UPDATE OR DELETE ON guardrail_policies FOR EACH ROW EXECUTE FUNCTION forbid_update();
COMMIT;
