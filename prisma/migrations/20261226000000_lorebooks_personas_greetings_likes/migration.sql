-- Alternate opening greetings + Discover social proof counters on Character.
ALTER TABLE `Character`
  ADD COLUMN `alternateGreetings` TEXT NULL,
  ADD COLUMN `likeCount` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `chatCount` INTEGER NOT NULL DEFAULT 0;

-- Reusable server-synced user roleplay personas.
CREATE TABLE `UserPersona` (
  `id` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `name` VARCHAR(80) NOT NULL,
  `gender` VARCHAR(60) NULL,
  `pronouns` VARCHAR(60) NULL,
  `details` TEXT NULL,
  `isDefault` BOOLEAN NOT NULL DEFAULT false,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `UserPersona_userId_updatedAt_idx`(`userId`, `updatedAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `UserPersona`
  ADD CONSTRAINT `UserPersona_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- Optional per-story persona binding on Conversation.
ALTER TABLE `Conversation`
  ADD COLUMN `personaId` VARCHAR(191) NULL;

CREATE INDEX `Conversation_personaId_idx` ON `Conversation`(`personaId`);

ALTER TABLE `Conversation`
  ADD CONSTRAINT `Conversation_personaId_fkey` FOREIGN KEY (`personaId`) REFERENCES `UserPersona`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- Keyword-triggered World Info / Lorebook entries.
CREATE TABLE `LoreEntry` (
  `id` VARCHAR(191) NOT NULL,
  `characterId` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `conversationId` VARCHAR(191) NULL,
  `title` VARCHAR(120) NOT NULL,
  `keywords` VARCHAR(500) NOT NULL DEFAULT '',
  `content` TEXT NOT NULL,
  `enabled` BOOLEAN NOT NULL DEFAULT true,
  `alwaysActive` BOOLEAN NOT NULL DEFAULT false,
  `priority` INTEGER NOT NULL DEFAULT 10,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `LoreEntry_characterId_userId_priority_idx`(`characterId`, `userId`, `priority`),
  INDEX `LoreEntry_conversationId_idx`(`conversationId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `LoreEntry`
  ADD CONSTRAINT `LoreEntry_characterId_fkey` FOREIGN KEY (`characterId`) REFERENCES `Character`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `LoreEntry_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `LoreEntry_conversationId_fkey` FOREIGN KEY (`conversationId`) REFERENCES `Conversation`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- Discover character likes.
CREATE TABLE `CharacterLike` (
  `id` VARCHAR(191) NOT NULL,
  `characterId` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `CharacterLike_characterId_userId_key`(`characterId`, `userId`),
  INDEX `CharacterLike_userId_idx`(`userId`),
  INDEX `CharacterLike_characterId_idx`(`characterId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `CharacterLike`
  ADD CONSTRAINT `CharacterLike_characterId_fkey` FOREIGN KEY (`characterId`) REFERENCES `Character`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `CharacterLike_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
