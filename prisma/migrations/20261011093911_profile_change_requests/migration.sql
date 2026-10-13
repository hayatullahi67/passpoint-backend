-- AlterTable
ALTER TABLE `memberships` ADD COLUMN `changeRequestedAt` DATETIME(3) NULL,
    ADD COLUMN `requestedClassId` INTEGER NULL,
    ADD COLUMN `requestedHouseId` INTEGER NULL;

-- AddForeignKey
ALTER TABLE `memberships` ADD CONSTRAINT `memberships_requestedHouseId_fkey` FOREIGN KEY (`requestedHouseId`) REFERENCES `houses`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `memberships` ADD CONSTRAINT `memberships_requestedClassId_fkey` FOREIGN KEY (`requestedClassId`) REFERENCES `school_classes`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
