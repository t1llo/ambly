import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS plugin_kv (
      plugin_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin_id, scope_key, key)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_plugin_kv_plugin_scope
    ON plugin_kv (plugin_id, scope_key)
  `;
});
