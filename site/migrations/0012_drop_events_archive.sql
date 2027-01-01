-- The copy table is no longer needed: the site keeps 30 days of news in
-- `events`, and expired rows are saved to R2 (backups/expired/) before they are
-- deleted. Everything stored up to 2027-01-01 is in R2 under
-- backups/2027-01-01-before-cleanup/.
DROP TABLE IF EXISTS events_archive;
