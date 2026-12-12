-- v4 isolation proof for the new tables (run after rls_isolation.sql created apex_app and two tenants).
\set ON_ERROR_STOP on
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO apex_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO apex_app;
SET ROLE apex_app;
SET app.workspace_id = '00000000-0000-0000-0000-0000000000a1';
INSERT INTO datasets (workspace_id, name, columns) VALUES ('00000000-0000-0000-0000-0000000000a1', 'users-a', ARRAY['email']);
SET app.workspace_id = '00000000-0000-0000-0000-0000000000b1';
SELECT 'B_SEES_DATASETS', count(*) FROM datasets;
DO $$ BEGIN
  INSERT INTO datasets (workspace_id, name, columns) VALUES ('00000000-0000-0000-0000-0000000000a1', 'smuggled', ARRAY['x']);
  RAISE EXCEPTION 'cross-tenant insert was allowed';
EXCEPTION WHEN insufficient_privilege OR check_violation THEN RAISE NOTICE 'V4_CROSS_TENANT_INSERT_BLOCKED'; END $$;
RESET ROLE;
SELECT 'V4_RLS_TABLES', count(*) FROM pg_class WHERE relrowsecurity AND relforcerowsecurity AND relkind IN ('r','p');
DO $$ BEGIN
  INSERT INTO audit_events (actor, action, target, prev_hash, entry_hash) VALUES ('t', 'x', 'y', 'sha256:00', 'not-a-hash');
  RAISE EXCEPTION 'bad hash accepted';
EXCEPTION WHEN check_violation THEN RAISE NOTICE 'AUDIT_HASH_FORMAT_ENFORCED'; END $$;
