-- Match 0016's club_redemption_invoices.reference_key. Fail on historical
-- duplicates before dropping the redundant non-unique lookup index.
CREATE UNIQUE INDEX club_redemptions_invoice_key_unique ON club_redemptions(
  replace(replace(replace(replace(replace(upper(trim(sale_reference)), '-', ''), '_', ''), '.', ''), '/', ''), ' ', '')
);
DROP INDEX club_redemptions_invoice_key;
