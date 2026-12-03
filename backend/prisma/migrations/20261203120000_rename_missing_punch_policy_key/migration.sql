-- Rename the missing-punch policy key. The key is now dated per day
-- (day-level effective dates), so existing versions keep their stored dates.
UPDATE policy_setting SET key = 'missingPunchCountsAsHalfAbsent' WHERE key = 'missingPunchCountsHalfAbsent';
