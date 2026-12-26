CREATE TABLE yuqu.send_captchas (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  answer_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes',
  consumed_at timestamptz
);
CREATE INDEX send_captchas_email_created ON yuqu.send_captchas (email, created_at DESC);
CREATE INDEX send_captchas_created ON yuqu.send_captchas (created_at);

-- Pre-upgrade challenges retain the normal verification rules.
ALTER TABLE yuqu.login_challenges ADD COLUMN legacy_harmony boolean NOT NULL DEFAULT false;
