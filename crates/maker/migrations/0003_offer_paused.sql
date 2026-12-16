-- Set when the maker took the offer off the market through its local API ("cancel now", an epoch
-- bump): it then neither re-signs nor re-submits the offer, also after a restart, until it is
-- replaced or resumed (docs/maker-api.md).
ALTER TABLE offers ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
