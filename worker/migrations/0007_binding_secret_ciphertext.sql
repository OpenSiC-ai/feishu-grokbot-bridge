-- Leftover table. Already applied in production, empty, and not read.
-- Do not drop it. Do not insert rows. Do not add a master key.
-- Connection secrets are plaintext columns in 0008_binding_plain_secrets.sql.
-- The CREATE below is unchanged so an already-applied database is left as it is.

CREATE TABLE IF NOT EXISTS binding_secret_ciphertext (
  binding_id TEXT PRIMARY KEY,
  ciphertext TEXT NOT NULL CHECK (
    ciphertext LIKE 'v1.%'
    AND length(ciphertext) >= 40
    AND length(ciphertext) <= 32768
  ),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
