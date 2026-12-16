// matrix-workers' D1 schema, in the order its DEPLOYMENT.md applies the files (schema.sql first,
// then the numbered ones; the two 005 files server_config before idp_providers). The .sql files
// are imported as text (wrangler's and CellB's default module rule for `**/*.sql`).
import m002 from "../migrations/002_phase1_e2ee.sql";
import m003 from "../migrations/003_account_management.sql";
import m004 from "../migrations/004_reports_and_notices.sql";
import m005b from "../migrations/005_idp_providers.sql";
import m005a from "../migrations/005_server_config.sql";
import m006 from "../migrations/006_query_optimization.sql";
import m007 from "../migrations/007_secure_server_keys.sql";
import m008 from "../migrations/008_federation_transactions.sql";
import m009 from "../migrations/009_reports_extended.sql";
import m010 from "../migrations/010_fix_reports_schema.sql";
import m011 from "../migrations/011_identity_service.sql";
import m012 from "../migrations/012_fts_search.sql";
import m013 from "../migrations/013_remote_device_lists.sql";
import m014 from "../migrations/014_appservice.sql";
import m015 from "../migrations/015_identity_associations.sql";
import schema from "../migrations/schema.sql";

export const MIGRATIONS: [name: string, sql: string][] = [
  ["schema.sql", schema],
  ["002_phase1_e2ee.sql", m002],
  ["003_account_management.sql", m003],
  ["004_reports_and_notices.sql", m004],
  ["005_server_config.sql", m005a],
  ["005_idp_providers.sql", m005b],
  ["006_query_optimization.sql", m006],
  ["007_secure_server_keys.sql", m007],
  ["008_federation_transactions.sql", m008],
  ["009_reports_extended.sql", m009],
  ["010_fix_reports_schema.sql", m010],
  ["011_identity_service.sql", m011],
  ["012_fts_search.sql", m012],
  ["013_remote_device_lists.sql", m013],
  ["014_appservice.sql", m014],
  ["015_identity_associations.sql", m015],
];
