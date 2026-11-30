CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

CREATE TABLE analyses (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  api_key_id              bigint NOT NULL REFERENCES api_keys(id),
  source                  text NOT NULL,
  score                   int NOT NULL CHECK (score BETWEEN 0 AND 100),
  critical                int NOT NULL,
  warning                 int NOT NULL,
  info                    int NOT NULL,
  report                  jsonb NOT NULL,
  explanation             text,
  explanation_status      text NOT NULL CHECK (explanation_status IN ('disabled', 'not_needed', 'pending', 'running', 'done', 'failed', 'refused')),
  explanation_attempts    int NOT NULL DEFAULT 0,
  explanation_started_at  timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now()
);
-- Owner-scoped listing, newest first.
CREATE INDEX analyses_owner_idx ON analyses (api_key_id, created_at DESC, id);
-- Explanation queue scan.
CREATE INDEX analyses_explain_queue_idx ON analyses (created_at) WHERE explanation_status IN ('pending', 'running');
