-- Officers' targets can also be set per month and per week: the same three
-- measures (companies converted, offers, students placed), each applying to
-- every month / week of that academic year. 0 means not tracked.
ALTER TABLE placement.officer_targets
  ADD COLUMN month_companies integer NOT NULL DEFAULT 0 CHECK (month_companies BETWEEN 0 AND 10000),
  ADD COLUMN month_offers integer NOT NULL DEFAULT 0 CHECK (month_offers BETWEEN 0 AND 100000),
  ADD COLUMN month_placed integer NOT NULL DEFAULT 0 CHECK (month_placed BETWEEN 0 AND 100000),
  ADD COLUMN week_companies integer NOT NULL DEFAULT 0 CHECK (week_companies BETWEEN 0 AND 10000),
  ADD COLUMN week_offers integer NOT NULL DEFAULT 0 CHECK (week_offers BETWEEN 0 AND 100000),
  ADD COLUMN week_placed integer NOT NULL DEFAULT 0 CHECK (week_placed BETWEEN 0 AND 100000);
