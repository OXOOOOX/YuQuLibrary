-- The import transaction opts in only new Bilibili jobs that need recognition.
ALTER TABLE yuqu.transcript_jobs ADD COLUMN review_bilibili boolean NOT NULL DEFAULT false;
