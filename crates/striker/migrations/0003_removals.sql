-- Offers that leave the book for good (docs/api.md §6.1 `removal`): cancelled by their maker, or
-- their coin spent outside Striker's fills and renewals.
ALTER TABLE events DROP CONSTRAINT events_kind_check;
ALTER TABLE events ADD CONSTRAINT events_kind_check CHECK (kind IN ('trade', 'renewal', 'removal'));
