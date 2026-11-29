-- Founder, 29 Nov 2026: until SMS is switched on, a driver's registration code goes
-- to the driver's own email; the check records that address.
ALTER TABLE "driver_phone_checks" ADD COLUMN "email" TEXT;
