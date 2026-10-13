-- AlterTable
ALTER TABLE `notices` ADD COLUMN `category` VARCHAR(40) NULL;

-- CreateTable
CREATE TABLE `students` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `organizationId` INTEGER NOT NULL,
    `code` VARCHAR(12) NOT NULL,
    `fullName` VARCHAR(120) NOT NULL,
    `classId` INTEGER NOT NULL,
    `parentMembershipId` INTEGER NULL,
    `releaseMode` ENUM('authorized_pickup', 'self_release', 'school_bus') NOT NULL DEFAULT 'authorized_pickup',
    `status` ENUM('pending', 'active', 'rejected', 'withdrawn') NOT NULL DEFAULT 'pending',
    `photoUrl` VARCHAR(500) NULL,
    `reviewedById` INTEGER NULL,
    `reviewedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `students_organizationId_status_idx`(`organizationId`, `status`),
    INDEX `students_classId_idx`(`classId`),
    INDEX `students_parentMembershipId_idx`(`parentMembershipId`),
    UNIQUE INDEX `students_organizationId_code_key`(`organizationId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `attendance` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `organizationId` INTEGER NOT NULL,
    `studentId` INTEGER NOT NULL,
    `date` CHAR(10) NOT NULL,
    `status` ENUM('present', 'late', 'absent') NOT NULL,
    `checkInAt` DATETIME(3) NULL,
    `checkOutAt` DATETIME(3) NULL,
    `releaseType` VARCHAR(30) NULL,
    `pickupPassId` INTEGER NULL,
    `markedById` INTEGER NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `attendance_organizationId_date_idx`(`organizationId`, `date`),
    UNIQUE INDEX `attendance_studentId_date_key`(`studentId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `pickup_passes` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `organizationId` INTEGER NOT NULL,
    `code` VARCHAR(12) NOT NULL,
    `studentId` INTEGER NOT NULL,
    `parentMembershipId` INTEGER NULL,
    `createdById` INTEGER NOT NULL,
    `collectorName` VARCHAR(120) NOT NULL,
    `collectorPhone` VARCHAR(20) NOT NULL,
    `relationship` VARCHAR(40) NOT NULL,
    `notes` VARCHAR(500) NULL,
    `validFrom` DATETIME(3) NOT NULL,
    `validTo` DATETIME(3) NOT NULL,
    `status` ENUM('active', 'used', 'revoked') NOT NULL DEFAULT 'active',
    `usedAt` DATETIME(3) NULL,
    `releasedById` INTEGER NULL,
    `revokedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `pickup_passes_organizationId_status_validTo_idx`(`organizationId`, `status`, `validTo`),
    INDEX `pickup_passes_studentId_idx`(`studentId`),
    INDEX `pickup_passes_parentMembershipId_idx`(`parentMembershipId`),
    UNIQUE INDEX `pickup_passes_organizationId_code_key`(`organizationId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `school_gate_logs` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `organizationId` INTEGER NOT NULL,
    `studentId` INTEGER NULL,
    `pickupPassId` INTEGER NULL,
    `code` VARCHAR(12) NOT NULL,
    `action` ENUM('arrival', 'release') NOT NULL,
    `result` ENUM('success', 'denied') NOT NULL,
    `reason` VARCHAR(120) NULL,
    `officerId` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `school_gate_logs_organizationId_createdAt_idx`(`organizationId`, `createdAt`),
    INDEX `school_gate_logs_studentId_idx`(`studentId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `students` ADD CONSTRAINT `students_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `students` ADD CONSTRAINT `students_classId_fkey` FOREIGN KEY (`classId`) REFERENCES `school_classes`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `students` ADD CONSTRAINT `students_parentMembershipId_fkey` FOREIGN KEY (`parentMembershipId`) REFERENCES `memberships`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `students` ADD CONSTRAINT `students_reviewedById_fkey` FOREIGN KEY (`reviewedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `attendance` ADD CONSTRAINT `attendance_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `attendance` ADD CONSTRAINT `attendance_studentId_fkey` FOREIGN KEY (`studentId`) REFERENCES `students`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `attendance` ADD CONSTRAINT `attendance_markedById_fkey` FOREIGN KEY (`markedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `pickup_passes` ADD CONSTRAINT `pickup_passes_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `pickup_passes` ADD CONSTRAINT `pickup_passes_studentId_fkey` FOREIGN KEY (`studentId`) REFERENCES `students`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `pickup_passes` ADD CONSTRAINT `pickup_passes_parentMembershipId_fkey` FOREIGN KEY (`parentMembershipId`) REFERENCES `memberships`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `pickup_passes` ADD CONSTRAINT `pickup_passes_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `pickup_passes` ADD CONSTRAINT `pickup_passes_releasedById_fkey` FOREIGN KEY (`releasedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `school_gate_logs` ADD CONSTRAINT `school_gate_logs_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `school_gate_logs` ADD CONSTRAINT `school_gate_logs_studentId_fkey` FOREIGN KEY (`studentId`) REFERENCES `students`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `school_gate_logs` ADD CONSTRAINT `school_gate_logs_pickupPassId_fkey` FOREIGN KEY (`pickupPassId`) REFERENCES `pickup_passes`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `school_gate_logs` ADD CONSTRAINT `school_gate_logs_officerId_fkey` FOREIGN KEY (`officerId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
