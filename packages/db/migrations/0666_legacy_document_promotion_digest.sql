-- Cutover lane (M-7, document owner moves): a promoted legacy document belongs to one person. The
-- promotion step (`LegacyDocumentPromotion`) checks, inside the person's own transaction and under a
-- transaction advisory lock keyed by the file's digest, that no other person already has this file
-- promoted. The lock makes two runs that promote the same bytes to two people (for example across a
-- writer handoff) take turns, so the second sees the first's committed row. This index keeps that
-- check one index probe per pair, whatever the ledger's size. It holds digests only, no bytes.
CREATE INDEX legacy_document_promotions_promoted_sha256_idx
  ON legacy_document_promotions (sha256, principal_id) WHERE outcome = 'promoted';
