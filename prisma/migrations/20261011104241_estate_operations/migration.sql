-- AlterTable
ALTER TABLE `memberships` ADD COLUMN `assignedGate` VARCHAR(60) NULL,
    ADD COLUMN `shift` VARCHAR(60) NULL;

-- AlterTable
ALTER TABLE `users` ADD COLUMN `mustChangePassword` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `visitor_passes` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `organizationId` INTEGER NOT NULL,
    `code` VARCHAR(12) NOT NULL,
    `visitorName` VARCHAR(120) NOT NULL,
    `phone` VARCHAR(20) NULL,
    `purpose` ENUM('personal', 'delivery', 'maintenance', 'event_guest', 'other') NOT NULL DEFAULT 'personal',
    `houseId` INTEGER NOT NULL,
    `hostMembershipId` INTEGER NULL,
    `createdById` INTEGER NOT NULL,
    `createdByRole` ENUM('estate_admin', 'resident', 'estate_security', 'school_admin', 'teacher', 'parent', 'school_security', 'event_organizer', 'event_security') NOT NULL,
    `validFrom` DATETIME(3) NOT NULL,
    `validTo` DATETIME(3) NOT NULL,
    `status` ENUM('active', 'checked_in', 'checked_out', 'revoked') NOT NULL DEFAULT 'active',
    `checkedInAt` DATETIME(3) NULL,
    `checkedOutAt` DATETIME(3) NULL,
    `admittedById` INTEGER NULL,
    `revokedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `visitor_passes_organizationId_status_validTo_idx`(`organizationId`, `status`, `validTo`),
    INDEX `visitor_passes_hostMembershipId_idx`(`hostMembershipId`),
    INDEX `visitor_passes_houseId_idx`(`houseId`),
    UNIQUE INDEX `visitor_passes_organizationId_code_key`(`organizationId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `gate_logs` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `organizationId` INTEGER NOT NULL,
    `passId` INTEGER NULL,
    `code` VARCHAR(12) NOT NULL,
    `action` ENUM('entry', 'exit') NOT NULL,
    `result` ENUM('success', 'denied') NOT NULL,
    `reason` VARCHAR(120) NULL,
    `officerId` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `gate_logs_organizationId_createdAt_idx`(`organizationId`, `createdAt`),
    INDEX `gate_logs_passId_idx`(`passId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `notices` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `organizationId` INTEGER NOT NULL,
    `title` VARCHAR(150) NOT NULL,
    `message` TEXT NOT NULL,
    `createdById` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `notices_organizationId_createdAt_idx`(`organizationId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `visitor_passes` ADD CONSTRAINT `visitor_passes_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `visitor_passes` ADD CONSTRAINT `visitor_passes_houseId_fkey` FOREIGN KEY (`houseId`) REFERENCES `houses`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `visitor_passes` ADD CONSTRAINT `visitor_passes_hostMembershipId_fkey` FOREIGN KEY (`hostMembershipId`) REFERENCES `memberships`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `visitor_passes` ADD CONSTRAINT `visitor_passes_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `visitor_passes` ADD CONSTRAINT `visitor_passes_admittedById_fkey` FOREIGN KEY (`admittedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `gate_logs` ADD CONSTRAINT `gate_logs_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `gate_logs` ADD CONSTRAINT `gate_logs_passId_fkey` FOREIGN KEY (`passId`) REFERENCES `visitor_passes`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `gate_logs` ADD CONSTRAINT `gate_logs_officerId_fkey` FOREIGN KEY (`officerId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `notices` ADD CONSTRAINT `notices_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `notices` ADD CONSTRAINT `notices_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
