-- One-time face-match proof. The client gets the random token; only its SHA-256
-- hash is persisted, so a database read cannot replay a gate authorization.
CREATE TABLE "face_gate_authorizations" (
  "id" CHAR(64) NOT NULL,
  "organizationId" INTEGER NOT NULL,
  "officerId" INTEGER NOT NULL,
  "studentId" INTEGER NOT NULL,
  "pickupPassId" INTEGER,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "face_gate_authorizations_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "face_gate_authorizations_organizationId_officerId_expiresAt_idx" ON "face_gate_authorizations"("organizationId", "officerId", "expiresAt");
ALTER TABLE "face_gate_authorizations" ADD CONSTRAINT "face_gate_authorizations_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "face_gate_authorizations" ADD CONSTRAINT "face_gate_authorizations_officerId_fkey" FOREIGN KEY ("officerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "face_gate_authorizations" ADD CONSTRAINT "face_gate_authorizations_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "face_gate_authorizations" ADD CONSTRAINT "face_gate_authorizations_pickupPassId_fkey" FOREIGN KEY ("pickupPassId") REFERENCES "pickup_passes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
