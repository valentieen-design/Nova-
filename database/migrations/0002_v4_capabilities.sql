-- APEX v4: datasets, heal reviews, findings (a11y/security/visual/perf), visual baselines, mailboxes, quarantine,
-- plan stages, recordings, AI eval suites, contract snapshots, hash-chained audit, run debug sessions.
BEGIN;

CREATE TABLE datasets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  columns TEXT[] NOT NULL,
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, name, version)
);
CREATE TABLE dataset_rows (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  dataset_id UUID NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  row_no INT NOT NULL CHECK (row_no >= 0),
  values JSONB NOT NULL,
  UNIQUE (dataset_id, row_no)
);

CREATE TABLE heal_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  run_id UUID NOT NULL REFERENCES runs(id),
  step_id TEXT NOT NULL,
  via TEXT NOT NULL CHECK (via IN ('fallback','fingerprint','visual')),
  score NUMERIC(5,4),
  score_parts JSONB,
  suggested_locator JSONB,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  CHECK ((status = 'pending') = (decided_at IS NULL))
);

CREATE TABLE findings (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  run_id UUID NOT NULL REFERENCES runs(id),
  step_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('a11y','security','visual','performance','contract')),
  rule_id TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical','serious','moderate','minor','info')),
  message TEXT NOT NULL,
  target TEXT,
  tags TEXT[] NOT NULL DEFAULT '{}',
  fingerprint TEXT GENERATED ALWAYS AS (md5(kind || '|' || rule_id || '|' || coalesce(target,''))) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX findings_dedupe ON findings (workspace_id, fingerprint);

CREATE TABLE visual_baselines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  test_id UUID NOT NULL REFERENCES test_definitions(id),
  name TEXT NOT NULL,
  environment_id UUID REFERENCES environments(id),
  viewport TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  object_key TEXT NOT NULL,
  masks JSONB NOT NULL DEFAULT '[]',
  approved_by TEXT NOT NULL,
  superseded_by UUID REFERENCES visual_baselines(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX visual_baseline_current ON visual_baselines (workspace_id, test_id, name, viewport) WHERE superseded_by IS NULL;

CREATE TABLE mailboxes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  address TEXT NOT NULL UNIQUE,
  run_id UUID REFERENCES runs(id),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE mail_messages (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  sender TEXT NOT NULL,
  object_key TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE quarantine (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  test_id UUID NOT NULL REFERENCES test_definitions(id),
  reason TEXT NOT NULL,
  owner TEXT,
  since TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  released_at TIMESTAMPTZ,
  CHECK (expires_at > since)
);

CREATE TABLE plan_stages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  plan_id UUID NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  ordinal INT NOT NULL,
  name TEXT NOT NULL,
  test_ids UUID[] NOT NULL,
  continue_on_failure BOOLEAN NOT NULL DEFAULT false,
  concurrency INT NOT NULL DEFAULT 4 CHECK (concurrency BETWEEN 1 AND 500),
  UNIQUE (plan_id, ordinal)
);

CREATE TABLE recordings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  application_id UUID NOT NULL REFERENCES applications(id),
  events JSONB NOT NULL,
  produced_version_id UUID REFERENCES test_versions(id),
  recorded_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ai_eval_suites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  version INT NOT NULL,
  cases JSONB NOT NULL,
  min_pass_rate NUMERIC(4,3) NOT NULL CHECK (min_pass_rate BETWEEN 0 AND 1),
  UNIQUE (workspace_id, name, version)
);
CREATE TABLE ai_eval_results (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  suite_id UUID NOT NULL REFERENCES ai_eval_suites(id),
  model TEXT NOT NULL,
  samples INT NOT NULL,
  pass_rate NUMERIC(5,4) NOT NULL,
  ci_low NUMERIC(5,4) NOT NULL,
  ci_high NUMERIC(5,4) NOT NULL,
  report JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ci_low <= pass_rate AND pass_rate <= ci_high)
);

CREATE TABLE contract_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  application_id UUID NOT NULL REFERENCES applications(id),
  spec_sha256 TEXT NOT NULL,
  spec JSONB NOT NULL,
  breaking_changes INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE debug_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  run_id UUID NOT NULL REFERENCES runs(id),
  breakpoints TEXT[] NOT NULL DEFAULT '{}',
  commands JSONB NOT NULL DEFAULT '[]',
  opened_by TEXT NOT NULL,
  lease_expires_at TIMESTAMPTZ NOT NULL
);

-- Tamper-evident audit: hash chain columns. Append-only trigger from 0001 still applies.
ALTER TABLE audit_events ADD COLUMN prev_hash TEXT, ADD COLUMN entry_hash TEXT;
ALTER TABLE audit_events ADD CONSTRAINT audit_hash_format CHECK (entry_hash IS NULL OR entry_hash ~ '^sha256:[0-9a-f]{64}$');
CREATE UNIQUE INDEX audit_chain_unique_prev ON audit_events (prev_hash) WHERE prev_hash IS NOT NULL;

-- Usage meters added in v4.
ALTER TABLE usage_ledger DROP CONSTRAINT usage_ledger_meter_check;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_meter_check CHECK (meter IN ('browser_minutes','device_minutes','api_calls','load_vu_minutes','ai_tokens','storage_gb_day','visual_comparisons','email_messages','crawl_pages'));

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['datasets','dataset_rows','heal_reviews','findings','visual_baselines','mailboxes','mail_messages','quarantine',
    'plan_stages','recordings','ai_eval_suites','ai_eval_results','contract_snapshots','debug_sessions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (workspace_id = current_setting(''app.workspace_id'')::uuid) WITH CHECK (workspace_id = current_setting(''app.workspace_id'')::uuid)', t);
  END LOOP;
END $$;

CREATE TRIGGER findings_append_only BEFORE UPDATE OR DELETE ON findings FOR EACH ROW EXECUTE FUNCTION forbid_update();
CREATE TRIGGER ai_eval_results_append_only BEFORE UPDATE OR DELETE ON ai_eval_results FOR EACH ROW EXECUTE FUNCTION forbid_update();
COMMIT;
