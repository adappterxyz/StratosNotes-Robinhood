-- The collateral monitor (services/monitor): its stored state. One row per key: `state` holds every monitored Solana
-- stock token with the figures last read from CoinGecko, and `detail:<mint>` a token's pool list and Solana reads
-- for half an hour. The Worker also creates the table on first use, so this migration is safe to apply late.
CREATE TABLE IF NOT EXISTS monitor_kv (
  key     TEXT PRIMARY KEY,
  value   TEXT NOT NULL,
  updated INTEGER NOT NULL
);
