-- No link to shared media, audio imports, playback, transcription or AI jobs.
CREATE TABLE yuqu.books (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES yuqu.users(id) ON DELETE CASCADE,
  source_hash text NOT NULL,
  title text NOT NULL,
  format text NOT NULL CHECK (format IN ('txt','epub')),
  volume_count integer NOT NULL,
  chapter_count integer NOT NULL,
  paragraph_count integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  chapter_index integer,
  paragraph_offset integer,
  read_at timestamptz,
  UNIQUE (user_id, source_hash)
);
CREATE TABLE yuqu.book_chapters (
  book_id uuid NOT NULL REFERENCES yuqu.books(id) ON DELETE CASCADE,
  chapter_index integer NOT NULL,
  title text NOT NULL,
  volume text,
  paragraph_count integer NOT NULL,
  PRIMARY KEY (book_id, chapter_index)
);
CREATE TABLE yuqu.book_paragraphs (
  book_id uuid NOT NULL,
  chapter_index integer NOT NULL,
  paragraph_offset integer NOT NULL,
  body text NOT NULL,
  PRIMARY KEY (book_id, chapter_index, paragraph_offset),
  FOREIGN KEY (book_id, chapter_index) REFERENCES yuqu.book_chapters ON DELETE CASCADE
);
