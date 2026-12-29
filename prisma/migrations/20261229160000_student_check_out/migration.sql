-- Students can check out of the compound for a short while and check back in
-- the same day. `awayAt` marks a student who is currently out; the gate log
-- records every check-out and check-in with the method and officer.
ALTER TYPE "SchoolGateAction" ADD VALUE 'check_out';
ALTER TYPE "SchoolGateAction" ADD VALUE 'check_in';
ALTER TABLE "attendance" ADD COLUMN "awayAt" TIMESTAMP(3);
