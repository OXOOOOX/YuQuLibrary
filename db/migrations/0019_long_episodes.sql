ALTER TABLE yuqu.chapter_documents
  DROP CONSTRAINT chapter_documents_through_ms_check,
  ADD CONSTRAINT chapter_documents_through_ms_check CHECK(through_ms>0 AND through_ms<=43200000);
ALTER TABLE yuqu.summary_documents
  DROP CONSTRAINT summary_documents_through_ms_check,
  ADD CONSTRAINT summary_documents_through_ms_check CHECK(through_ms>0 AND through_ms<=43200000);
-- 0014 created a multi-column check for end_ms >= start_ms.
ALTER TABLE yuqu.summary_nodes
  DROP CONSTRAINT summary_nodes_check1,
  ADD CONSTRAINT summary_nodes_end_ms_check CHECK(end_ms>=start_ms AND end_ms<=43200000);
