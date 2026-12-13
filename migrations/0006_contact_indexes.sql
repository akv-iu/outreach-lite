-- Indexes only, so the once-a-minute run stops reading every contact (Cloudflare's free plan allows 5M rows read a day).
-- Apply once to the live database: npx wrangler d1 execute outreach-lite --remote --file migrations/0006_contact_indexes.sql
CREATE INDEX IF NOT EXISTS contacts_status ON contacts(status);
CREATE INDEX IF NOT EXISTS contacts_domain ON contacts(lower(substr(email, instr(email,'@')+1)));
