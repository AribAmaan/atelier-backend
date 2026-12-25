-- User roleplay persona fields.
ALTER TABLE `User`
  ADD COLUMN `personaName` VARCHAR(80) NULL,
  ADD COLUMN `personaGender` VARCHAR(60) NULL,
  ADD COLUMN `personaPronouns` VARCHAR(60) NULL,
  ADD COLUMN `personaDetails` TEXT NULL;

-- Per-character TTS voice override.
ALTER TABLE `Character`
  ADD COLUMN `voiceId` VARCHAR(64) NULL;

-- Independent conversation threads per character/user.
CREATE TABLE `Conversation` (
  `id` VARCHAR(191) NOT NULL,
  `characterId` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `title` VARCHAR(120) NOT NULL DEFAULT 'New story',
  `memorySummary` VARCHAR(8000) NOT NULL DEFAULT '',
  `summarizedThrough` INTEGER NOT NULL DEFAULT 0,
  `recallAfterCreatedAt` DATETIME(3) NULL,
  `recallAfterId` VARCHAR(191) NOT NULL DEFAULT '',
  `explicitEverUsed` BOOLEAN NOT NULL DEFAULT false,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `Conversation_characterId_userId_updatedAt_idx`(`characterId`, `userId`, `updatedAt`),
  INDEX `Conversation_characterId_userId_createdAt_idx`(`characterId`, `userId`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `Conversation`
  ADD CONSTRAINT `Conversation_characterId_fkey` FOREIGN KEY (`characterId`) REFERENCES `Character`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `Conversation_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- Message threads + alternative reply variants.
ALTER TABLE `Message`
  ADD COLUMN `conversationId` VARCHAR(191) NULL,
  ADD COLUMN `variantsJson` LONGTEXT NULL,
  ADD COLUMN `activeVariant` INTEGER NOT NULL DEFAULT 0;

CREATE INDEX `Message_conversationId_createdAt_idx` ON `Message`(`conversationId`, `createdAt`);

ALTER TABLE `Message`
  ADD CONSTRAINT `Message_conversationId_fkey` FOREIGN KEY (`conversationId`) REFERENCES `Conversation`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- User-curated pinned memories.
CREATE TABLE `PinnedMemory` (
  `id` VARCHAR(191) NOT NULL,
  `characterId` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `conversationId` VARCHAR(191) NULL,
  `content` TEXT NOT NULL,
  `category` VARCHAR(40) NOT NULL DEFAULT 'fact',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `PinnedMemory_characterId_userId_createdAt_idx`(`characterId`, `userId`, `createdAt`),
  INDEX `PinnedMemory_conversationId_createdAt_idx`(`conversationId`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `PinnedMemory`
  ADD CONSTRAINT `PinnedMemory_characterId_fkey` FOREIGN KEY (`characterId`) REFERENCES `Character`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `PinnedMemory_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `PinnedMemory_conversationId_fkey` FOREIGN KEY (`conversationId`) REFERENCES `Conversation`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
