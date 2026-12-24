ALTER TABLE yuqu.transcript_jobs
  ADD COLUMN context_title text CHECK (char_length(context_title) BETWEEN 1 AND 300);
