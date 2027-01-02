-- A-19 bank files: a file's debit account is part of its frozen facts. A format that writes the account into the file
-- (the legacy ABK workbook) gets it from the deploy's secret, which can change. So when its facts are frozen, a
-- fingerprint of the account they were frozen with is kept beside them: scrypt of the account, salted with the batch
-- id ('dav1:' then 64 hex digits). The account itself is never stored. A download renders only with the same account;
-- with another it holds, so a frozen file's bytes and digest never change under its serial. Facts frozen before this,
-- or in a format that takes no account, have none. Depends on 0704. Facts stay written once (0704's guard).
ALTER TABLE pay_bank_file_batch_facts
 ADD COLUMN debit_account_fingerprint text CHECK (debit_account_fingerprint IS NULL OR debit_account_fingerprint ~ '^dav1:[0-9a-f]{64}$');
