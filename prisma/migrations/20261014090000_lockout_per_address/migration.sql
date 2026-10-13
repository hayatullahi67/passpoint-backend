-- AlterTable
ALTER TABLE "login_throttles" ADD COLUMN "groupHash" CHAR(64);

-- CreateIndex
CREATE INDEX "login_throttles_groupHash_idx" ON "login_throttles"("groupHash");
