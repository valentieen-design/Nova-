-- v5 isolation proof (run after rls_isolation.sql and rls_v4.sql).
\set ON_ERROR_STOP on
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO apex_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO apex_app;
SET ROLE apex_app;
SET app.workspace_id = '00000000-0000-0000-0000-0000000000a1';
INSERT INTO workflows (workspace_id, slug, name, created_by) VALUES ('00000000-0000-0000-0000-0000000000a1', 'release', 'Release', 'key_a');
INSERT INTO requirements (workspace_id, key, title) VALUES ('00000000-0000-0000-0000-0000000000a1', 'REQ-1', 'Sign in');
INSERT INTO agent_actions (workspace_id, agent_id, action, status, reason, policy_version) VALUES ('00000000-0000-0000-0000-0000000000a1', 'ide-agent', 'edit_test', 'pending', 'needs approval', 1);
SET app.workspace_id = '00000000-0000-0000-0000-0000000000b1';
SELECT 'B_SEES_WORKFLOWS', count(*) FROM workflows;
SELECT 'B_SEES_REQUIREMENTS', count(*) FROM requirements;
SELECT 'B_SEES_AGENT_ACTIONS', count(*) FROM agent_actions;
DO $$ BEGIN
  IF (SELECT count(*) FROM workflows) + (SELECT count(*) FROM requirements) + (SELECT count(*) FROM agent_actions) > 0 THEN
    RAISE EXCEPTION 'tenant B can read tenant A rows'; END IF;
  RAISE NOTICE 'V5_CROSS_TENANT_READ_BLOCKED'; END $$;
DO $$ BEGIN
  INSERT INTO workflows (workspace_id, slug, name, created_by) VALUES ('00000000-0000-0000-0000-0000000000a1', 'smuggled', 'x', 'key_b');
  RAISE EXCEPTION 'cross-tenant workflow insert was allowed';
EXCEPTION WHEN insufficient_privilege OR check_violation THEN RAISE NOTICE 'V5_CROSS_TENANT_INSERT_BLOCKED'; END $$;
SET app.workspace_id = '00000000-0000-0000-0000-0000000000a1';
DO $$ BEGIN
  UPDATE agent_actions SET status = 'approved', decided_by = 'ide-agent', decided_at = now() WHERE agent_id = 'ide-agent';
  RAISE EXCEPTION 'agent approved its own action';
EXCEPTION WHEN check_violation THEN RAISE NOTICE 'V5_SELF_APPROVAL_BLOCKED'; END $$;
DO $$ BEGIN
  INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition, content_hash, created_by)
    SELECT workspace_id, id, 1, '{"schemaVersion":"1.0","nodes":[]}', 'sha256:' || repeat('0', 64), 'key_a' FROM workflows WHERE slug = 'release';
  RAISE EXCEPTION 'empty workflow accepted';
EXCEPTION WHEN check_violation THEN RAISE NOTICE 'V5_EMPTY_WORKFLOW_REJECTED'; END $$;
RESET ROLE;
SELECT 'V5_RLS_TABLES', count(*) FROM pg_class WHERE relrowsecurity AND relforcerowsecurity AND relkind IN ('r','p');
DO $$ DECLARE missing TEXT; BEGIN
  SELECT string_agg(t, ',') INTO missing FROM unnest(ARRAY['workflows','workflow_versions','workflow_runs','workflow_node_runs','workflow_approvals','requirements','requirement_links','guardrail_policies','agent_actions']) t
    WHERE NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relname = t AND c.relrowsecurity AND c.relforcerowsecurity);
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'RLS not forced on: %', missing; END IF; RAISE NOTICE 'V5_ALL_TABLES_FORCED_RLS'; END $$;
