ALTER TABLE participants ADD COLUMN IF NOT EXISTS email_otp_resend_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS email_otp_last_sent_at BIGINT;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS mobile_otp_resend_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS mobile_otp_last_sent_at BIGINT;
