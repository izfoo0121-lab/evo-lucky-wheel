-- Owner-only planning data. No relation or trigger connects drafts to live
-- prizes, stock, budgets, member claims, coupons or fulfilment.
CREATE TABLE prize_draft_versions (
  revision INTEGER PRIMARY KEY CHECK (revision > 0),
  drafts TEXT NOT NULL CHECK (json_valid(drafts) AND json_type(drafts) = 'array'
    AND json_array_length(drafts) <= 50),
  created_at INTEGER NOT NULL
);
