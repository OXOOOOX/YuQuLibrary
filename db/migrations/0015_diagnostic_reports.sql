CREATE TABLE yuqu.diagnostic_reports (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES yuqu.users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('playback', 'transcription')),
  media_version_id text NOT NULL REFERENCES yuqu.media_versions(id) ON DELETE CASCADE,
  job_id uuid REFERENCES yuqu.transcript_jobs(id) ON DELETE CASCADE,
  app_version text CHECK (app_version ~ '^[0-9]{1,5}([.][0-9]{1,5}){1,3}$'),
  sdk_api integer CHECK (sdk_api BETWEEN 1 AND 1000),
  events jsonb NOT NULL CHECK (jsonb_typeof(events) = 'array' AND jsonb_array_length(events) BETWEEN 1 AND 20),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'transcription') = (job_id IS NOT NULL))
);
CREATE INDEX diagnostic_reports_user_created ON yuqu.diagnostic_reports(user_id, created_at);
CREATE INDEX diagnostic_reports_created ON yuqu.diagnostic_reports(created_at);
CREATE INDEX diagnostic_reports_media ON yuqu.diagnostic_reports(media_version_id);
CREATE INDEX diagnostic_reports_job ON yuqu.diagnostic_reports(job_id) WHERE job_id IS NOT NULL;

-- Keep the rolling submission limit even when deleting a media item cascades its reports.
CREATE TABLE yuqu.diagnostic_submissions (
  user_id uuid NOT NULL REFERENCES yuqu.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX diagnostic_submissions_user_created ON yuqu.diagnostic_submissions(user_id, created_at);
CREATE INDEX diagnostic_submissions_created ON yuqu.diagnostic_submissions(created_at);
