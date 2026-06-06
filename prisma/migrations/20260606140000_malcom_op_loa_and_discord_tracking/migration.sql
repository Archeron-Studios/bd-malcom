-- Malcom bot: per-op LOA table + Discord signup/LOA board message IDs on calendar events.
-- Idempotent for Neon/production DBs that already have the main website schema.

CREATE TABLE IF NOT EXISTS "bd_op_loa" (
    "id" TEXT NOT NULL,
    "opEventId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "playerName" TEXT,
    "reason" TEXT NOT NULL,
    "discordLoaMessageId" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "bd_op_loa_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "bd_op_loa_opEventId_userId_key" ON "bd_op_loa"("opEventId", "userId");
CREATE INDEX IF NOT EXISTS "bd_op_loa_opEventId_idx" ON "bd_op_loa"("opEventId");
CREATE INDEX IF NOT EXISTS "bd_op_loa_userId_idx" ON "bd_op_loa"("userId");

DO $$ BEGIN
    ALTER TABLE "bd_op_loa" ADD CONSTRAINT "bd_op_loa_opEventId_fkey"
        FOREIGN KEY ("opEventId") REFERENCES "bd_op_event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "bd_op_loa" ADD CONSTRAINT "bd_op_loa_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "bd_op_event" ADD COLUMN IF NOT EXISTS "discordLoaBoardMessageId" TEXT;
ALTER TABLE "bd_op_event" ADD COLUMN IF NOT EXISTS "discordSignupMessageId" TEXT;
