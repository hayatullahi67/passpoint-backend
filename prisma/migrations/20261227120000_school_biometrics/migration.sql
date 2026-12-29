-- School face biometrics: gate settings, consent records, encrypted templates.
-- Purely additive: two columns with defaults are added to existing tables and
-- three new tables are created. No existing table, column or row is changed.

-- CreateEnum
CREATE TYPE "BiometricSubjectType" AS ENUM ('student', 'collector');

-- CreateEnum
CREATE TYPE "BiometricTemplateStatus" AS ENUM ('active', 'revoked');

-- CreateEnum
CREATE TYPE "BiometricConsentDecision" AS ENUM ('granted', 'declined', 'withdrawn');

-- AlterTable
ALTER TABLE "memberships" ADD COLUMN "canEnrolBiometrics" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "school_gate_logs" ADD COLUMN "method" VARCHAR(10) NOT NULL DEFAULT 'code';

-- CreateTable
CREATE TABLE "biometric_templates" (
    "id" SERIAL NOT NULL,
    "organizationId" INTEGER NOT NULL,
    "subjectType" "BiometricSubjectType" NOT NULL,
    "studentId" INTEGER,
    "pickupPassId" INTEGER,
    "method" VARCHAR(20) NOT NULL DEFAULT 'face',
    "modelVersion" VARCHAR(40) NOT NULL,
    "embedding" BYTEA NOT NULL,
    "embeddingDim" INTEGER NOT NULL DEFAULT 128,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    "quality" DOUBLE PRECISION,
    "status" "BiometricTemplateStatus" NOT NULL DEFAULT 'active',
    "createdById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "biometric_templates_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "biometric_templates_subject_check" CHECK (
        ("subjectType" = 'student' AND "studentId" IS NOT NULL AND "pickupPassId" IS NULL)
        OR ("subjectType" = 'collector' AND "pickupPassId" IS NOT NULL AND "studentId" IS NULL)
    )
);

-- CreateTable
CREATE TABLE "biometric_consents" (
    "id" SERIAL NOT NULL,
    "organizationId" INTEGER NOT NULL,
    "subjectType" "BiometricSubjectType" NOT NULL,
    "studentId" INTEGER,
    "pickupPassId" INTEGER,
    "guardianMembershipId" INTEGER,
    "guardianUserId" INTEGER,
    "collectorName" VARCHAR(120),
    "consentVersion" VARCHAR(30) NOT NULL,
    "decision" "BiometricConsentDecision" NOT NULL,
    "recordedById" INTEGER NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ip" VARCHAR(45),

    CONSTRAINT "biometric_consents_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "biometric_consents_subject_check" CHECK (
        ("subjectType" = 'student' AND "studentId" IS NOT NULL AND "pickupPassId" IS NULL)
        OR ("subjectType" = 'collector' AND "pickupPassId" IS NOT NULL AND "studentId" IS NULL)
    )
);

-- CreateTable
CREATE TABLE "school_gate_settings" (
    "organizationId" INTEGER NOT NULL,
    "codeEnabled" BOOLEAN NOT NULL DEFAULT true,
    "faceEnabled" BOOLEAN NOT NULL DEFAULT false,
    "defaultMethod" VARCHAR(10) NOT NULL DEFAULT 'code',
    "faceThreshold" DOUBLE PRECISION NOT NULL DEFAULT 0.363,
    "faceMargin" DOUBLE PRECISION NOT NULL DEFAULT 0.05,
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "school_gate_settings_pkey" PRIMARY KEY ("organizationId")
);

-- CreateIndex
CREATE INDEX "biometric_templates_organizationId_method_status_modelVersion_idx" ON "biometric_templates"("organizationId", "method", "status", "modelVersion");

-- CreateIndex
CREATE INDEX "biometric_templates_studentId_status_idx" ON "biometric_templates"("studentId", "status");

-- CreateIndex
CREATE INDEX "biometric_templates_pickupPassId_status_idx" ON "biometric_templates"("pickupPassId", "status");

-- CreateIndex
CREATE INDEX "biometric_consents_organizationId_studentId_id_idx" ON "biometric_consents"("organizationId", "studentId", "id");

-- CreateIndex
CREATE INDEX "biometric_consents_organizationId_pickupPassId_id_idx" ON "biometric_consents"("organizationId", "pickupPassId", "id");

-- AddForeignKey
ALTER TABLE "biometric_templates" ADD CONSTRAINT "biometric_templates_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_templates" ADD CONSTRAINT "biometric_templates_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_templates" ADD CONSTRAINT "biometric_templates_pickupPassId_fkey" FOREIGN KEY ("pickupPassId") REFERENCES "pickup_passes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_templates" ADD CONSTRAINT "biometric_templates_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_consents" ADD CONSTRAINT "biometric_consents_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_consents" ADD CONSTRAINT "biometric_consents_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_consents" ADD CONSTRAINT "biometric_consents_pickupPassId_fkey" FOREIGN KEY ("pickupPassId") REFERENCES "pickup_passes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_consents" ADD CONSTRAINT "biometric_consents_guardianMembershipId_fkey" FOREIGN KEY ("guardianMembershipId") REFERENCES "memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_consents" ADD CONSTRAINT "biometric_consents_recordedById_fkey" FOREIGN KEY ("recordedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "school_gate_settings" ADD CONSTRAINT "school_gate_settings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

