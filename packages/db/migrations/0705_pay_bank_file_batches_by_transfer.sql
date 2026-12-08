-- A-19 bank files: Finance's page reads a transfer's prepared manifests a page at a time, newest first. This index
-- serves that read, so each page is a bounded index scan. Depends on 0702. No data change.
CREATE INDEX pay_bank_file_batches_by_transfer ON pay_bank_file_batches(transfer_id, prepared_at DESC, id DESC);
