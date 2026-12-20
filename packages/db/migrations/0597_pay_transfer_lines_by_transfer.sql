-- Every transfer list (Finance transfers, wrong hourly, a company's transfers) counts and totals each listed transfer's
-- lines, and the transfer pages read a transfer's lines, all by transfer_id. Until now pay_transfer_lines had no index
-- that starts with transfer_id (the foreign key on (transfer_id, currency_code) has none behind it), so each of those
-- reads scanned the whole table once per transfer: at legacy volume /finance/transfers took 1.9 s and its page 40 59 s
-- (docs/parity/volume/x5-volume-evidence.md). This index serves those reads. Depends on 0550. No data change.
CREATE INDEX pay_transfer_lines_by_transfer ON pay_transfer_lines(transfer_id);
