-- Tenant isolation + immutability proof. Runs as a non-superuser app role (superusers bypass RLS).
\set ON_ERROR_STOP on
DO $$ BEGIN CREATE ROLE apex_app LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT USAGE ON SCHEMA public TO apex_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO apex_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO apex_app;

INSERT INTO organisations (id, name) VALUES ('00000000-0000-0000-0000-000000000001', 'Blitz Creed Ltd');
INSERT INTO workspaces (id, organisation_id, name, region) VALUES
 ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000001', 'tenant-a', 'eu-west-2'),
 ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000001', 'tenant-b', 'eu-west-2');

SET ROLE apex_app;
SET app.workspace_id = '00000000-0000-0000-0000-0000000000a1';
INSERT INTO applications (workspace_id, name, app_type) VALUES ('00000000-0000-0000-0000-0000000000a1', 'shop-a', 'web');
SET app.workspace_id = '00000000-0000-0000-0000-0000000000b1';
INSERT INTO applications (workspace_id, name, app_type) VALUES ('00000000-0000-0000-0000-0000000000b1', 'shop-b', 'web');

-- Tenant B must see exactly its own app.
SELECT 'B_SEES', count(*), string_agg(name, ',') FROM applications;

-- Tenant B must not be able to write into tenant A.
DO $$ BEGIN
  INSERT INTO applications (workspace_id, name, app_type) VALUES ('00000000-0000-0000-0000-0000000000a1', 'evil', 'web');
  RAISE EXCEPTION 'RLS FAILED: cross-tenant insert succeeded';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'CROSS_TENANT_INSERT_BLOCKED';
END $$;

SET app.workspace_id = '00000000-0000-0000-0000-0000000000a1';
SELECT 'A_SEES', count(*), string_agg(name, ',') FROM applications;
RESET ROLE;

-- Immutability of audit log.
INSERT INTO audit_events (actor, action, target) VALUES ('test', 'probe', 'audit');
DO $$ BEGIN
  UPDATE audit_events SET action = 'tampered';
  RAISE EXCEPTION 'IMMUTABILITY FAILED';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM LIKE 'immutable table%' THEN RAISE NOTICE 'AUDIT_UPDATE_BLOCKED'; ELSE RAISE; END IF;
END $$;
SELECT 'RLS_TABLES', count(*) FROM pg_class WHERE relrowsecurity AND relforcerowsecurity;
