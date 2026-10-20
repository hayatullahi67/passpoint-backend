-- AlterTable
ALTER TABLE "visitor_passes" ADD COLUMN "exitCode" VARCHAR(12),
ADD COLUMN "exitCodeValidTo" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "visitor_passes_organizationId_exitCode_key" ON "visitor_passes"("organizationId", "exitCode");
