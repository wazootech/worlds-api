/**
 * CONNECTION_DDL creates what is known about connected Cloudflare accounts. A
 * connection has the ID of its row in `connected_databases`, where its state is.
 */
export const CONNECTION_DDL = [
  // `name` is the name of the database and the index in the user's account. The
  // fields after `storage_used` are set by an activation; `vectors` is 0 without
  // an index. `storage_id` is the ID that the database must hold. It is a new one
  // once worlds are given up, and `storage_used` is 0 until the database holds it.
  `CREATE TABLE IF NOT EXISTS connections (
    connection_id TEXT NOT NULL PRIMARY KEY,
    namespace TEXT NOT NULL,
    cloudflare_account_id TEXT NOT NULL,
    name TEXT NOT NULL,
    storage_id TEXT NOT NULL,
    storage_used INTEGER NOT NULL DEFAULT 0,
    version TEXT,
    vectors INTEGER,
    activate_time TEXT,
    UNIQUE (namespace, cloudflare_account_id)
  )`,
  // The states of `connected_databases` are 'pending', 'connected', 'lost',
  // 'blocked' and 'disconnected', and only one may be anything but the last.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_connected_databases_open ON connected_databases(namespace) WHERE state != 'disconnected'`,
  // One row per key, and so per Worker in the user's account. `state` is 'new'
  // until an activation, then 'active', and 'old' once it was replaced. An old
  // one keeps no private key: only its Worker may still have to be deleted.
  `CREATE TABLE IF NOT EXISTS connection_keys (
    connection_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    state TEXT NOT NULL,
    worker_name TEXT NOT NULL,
    address TEXT,
    public_key TEXT NOT NULL,
    ciphertext TEXT,
    iv TEXT,
    kek_version INTEGER,
    create_time TEXT NOT NULL,
    PRIMARY KEY (connection_id, key_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_connection_keys_current ON connection_keys(connection_id, state) WHERE state IN ('new', 'active')`,
  // The worlds of a lost database, until wazoo-api confirms that it removed them.
  `CREATE TABLE IF NOT EXISTS given_up_worlds (
    world_id TEXT NOT NULL PRIMARY KEY,
    connection_id TEXT NOT NULL
  )`,
  // The namespaces of deleted accounts, so that a slow request can't connect one.
  `CREATE TABLE IF NOT EXISTS deleted_namespaces (
    namespace TEXT NOT NULL PRIMARY KEY
  )`,
] as const;
