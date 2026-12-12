// APEX canonical test DSL v4 (accepts 3.0 documents unchanged). JSON is the source of truth; runtimes interpret it.

export type Modality = "browser" | "api" | "mobile" | "visual" | "accessibility" | "performance" | "ai_eval" | "pdf" | "email";

export interface LocatorSpec {
  strategy: "role" | "label" | "placeholder" | "test_id" | "text" | "css" | "xpath";
  role?: string;
  name?: string;
  value?: string;
  frame?: string;                // v4: CSS selector of an iframe that scopes this locator
  fallbacks?: LocatorSpec[];
}

export interface Assertion { kind: string; target?: LocatorSpec; expected?: unknown; path?: string; header?: string; schema?: unknown; tolerance?: number }

export interface StepDefinition {
  id: string;
  type: string;
  description?: string;          // v4: natural-language intent, kept with the fingerprint for agent-authored steps
  target?: string;
  locator?: LocatorSpec;
  value?: string;
  timeoutMs?: number;
  assertion?: Assertion;
  request?: ApiRequest;
  extract?: Array<{ name: string; path: string; secret?: boolean }>;
  steps?: StepDefinition[];      // children for group / loop / if / retry
  times?: number;                // repeat count for loop / attempts for retry_block
  condition?: string;            // variable name for if
  flow?: string;                 // v4: use_flow reference
  params?: Record<string, string>;
  mock?: { urlPattern: string; status?: number; body?: unknown; headers?: Record<string, string>; delayMs?: number; abort?: boolean };
  files?: string[];              // v4: upload
  script?: string;               // v4: evaluate (page-side JS, returns a value)
  options?: Record<string, unknown>;
  severity?: "critical" | "major" | "minor";
  healing?: "allow" | "review" | "strict";
  breakpoint?: boolean;          // v4: live debugger pauses before this step
}

export interface ApiRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  form?: Record<string, string>;
  graphql?: { query: string; variables?: Record<string, unknown> };
}

export interface VariableDef { name: string; type: "string" | "number" | "credential_ref"; source: "environment" | "secret" | "literal" | "extracted" | "dataset" | "generated"; value?: string; generator?: string }

export interface FlowDefinition { id: string; name: string; params?: string[]; steps: StepDefinition[] }

export interface TestDefinition {
  schemaVersion: "3.0" | "4.0";
  test: { id: string; name: string; type: Modality; objective: string; tags?: string[]; owner?: string; requirements?: string[] };
  variables?: VariableDef[];
  dataset?: { name: string; rows: Array<Record<string, string>> };   // v4: data-driven (one run per row)
  flows?: FlowDefinition[];                                          // v4: inline reusable flows
  steps: StepDefinition[];
  failurePolicy?: { onFailure: "stop" | "continue"; retry?: { maxAttempts: number } };
  device?: string;                                                   // v4: mobile-web emulation profile
}

const B: Modality[] = ["browser"];
const BM: Modality[] = ["browser", "mobile"];
const ALL: Modality[] = ["browser", "api", "mobile"];

// Step registry: family -> allowed types, and which modalities may use them.
export const STEP_REGISTRY: Record<string, { family: string; modalities: Modality[]; requires: string[]; since: "3.0" | "4.0" }> = {
  navigate:        { family: "navigation",    modalities: B,   requires: ["target"], since: "3.0" },
  reload:          { family: "navigation",    modalities: B,   requires: [], since: "3.0" },
  go_back:         { family: "navigation",    modalities: B,   requires: [], since: "4.0" },
  switch_tab:      { family: "navigation",    modalities: B,   requires: ["value"], since: "4.0" },
  click:           { family: "interaction",   modalities: BM,  requires: ["locator"], since: "3.0" },
  double_click:    { family: "interaction",   modalities: B,   requires: ["locator"], since: "4.0" },
  hover:           { family: "interaction",   modalities: B,   requires: ["locator"], since: "4.0" },
  fill:            { family: "interaction",   modalities: BM,  requires: ["locator", "value"], since: "3.0" },
  select:          { family: "interaction",   modalities: B,   requires: ["locator", "value"], since: "4.0" },
  check:           { family: "interaction",   modalities: BM,  requires: ["locator"], since: "4.0" },
  uncheck:         { family: "interaction",   modalities: BM,  requires: ["locator"], since: "4.0" },
  upload:          { family: "interaction",   modalities: B,   requires: ["locator", "files"], since: "4.0" },
  drag_to:         { family: "interaction",   modalities: B,   requires: ["locator", "target"], since: "4.0" },
  press:           { family: "interaction",   modalities: B,   requires: ["value"], since: "3.0" },
  scroll_to:       { family: "interaction",   modalities: B,   requires: ["locator"], since: "4.0" },
  wait_for:        { family: "find",          modalities: BM,  requires: ["locator"], since: "4.0" },
  wait_not_present:{ family: "find",          modalities: BM,  requires: ["locator"], since: "3.0" },
  extract_text:    { family: "data",          modalities: BM,  requires: ["locator", "target"], since: "4.0" },
  evaluate:        { family: "data",          modalities: B,   requires: ["script"], since: "4.0" },
  mock_route:      { family: "network",       modalities: B,   requires: ["mock"], since: "4.0" },
  assert:          { family: "assertion",     modalities: ALL, requires: ["assertion"], since: "3.0" },
  http_request:    { family: "api",           modalities: ["api"], requires: ["request"], since: "3.0" },
  set_variable:    { family: "data",          modalities: ALL, requires: ["target", "value"], since: "3.0" },
  totp:            { family: "data",          modalities: ALL, requires: ["target", "value"], since: "4.0" },
  generate_data:   { family: "data",          modalities: ALL, requires: ["target", "value"], since: "4.0" },
  email_wait:      { family: "email",         modalities: ALL, requires: ["target", "value"], since: "4.0" },
  group:           { family: "control",       modalities: ALL, requires: ["steps"], since: "3.0" },
  loop:            { family: "control",       modalities: ALL, requires: ["steps", "times"], since: "3.0" },
  if:              { family: "control",       modalities: ALL, requires: ["steps", "condition"], since: "3.0" },
  retry_block:     { family: "control",       modalities: ALL, requires: ["steps", "times"], since: "4.0" },
  use_flow:        { family: "control",       modalities: ALL, requires: ["flow"], since: "4.0" },
  a11y_scan:       { family: "accessibility", modalities: B,   requires: [], since: "3.0" },
  visual_check:    { family: "visual",        modalities: BM,  requires: ["value"], since: "4.0" },
  perf_metrics:    { family: "performance",   modalities: B,   requires: [], since: "4.0" },
  security_scan:   { family: "security",      modalities: B,   requires: [], since: "4.0" },
  pdf_check:       { family: "pdf",           modalities: ALL, requires: ["target", "assertion"], since: "4.0" },
  screenshot:      { family: "evidence",      modalities: BM,  requires: [], since: "3.0" },
  // APEX v5 additions (additive to DSL 4.0; documents using them declare schemaVersion "4.0")
  db_query:        { family: "database",      modalities: ALL, requires: ["value"], since: "4.0" },
  download:        { family: "file",          modalities: B,   requires: ["locator", "target"], since: "4.0" },
};

export const ASSERTION_KINDS = [
  // v3
  "visible", "hidden", "text", "url_contains", "title", "count", "status", "json_path", "response_time_lt", "a11y_violations_max",
  // v4
  "text_contains", "text_matches", "attribute", "enabled", "disabled", "checked", "value", "header", "json_schema",
  "json_path_exists", "body_contains", "variable_equals", "visual_diff_max", "web_vital_lt", "security_findings_max", "pdf_text_contains", "pdf_page_count",
  // v5
  "db_row_count", "db_value", "download_name_matches", "download_min_bytes",
] as const;
