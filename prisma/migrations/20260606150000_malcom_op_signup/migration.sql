-- Malcom bot: persist op signup roster in DB (survives bot restarts).

CREATE TABLE IF NOT EXISTS "bd_op_signup" (
    "id" TEXT NOT NULL,
    "opEventId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "signedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "bd_op_signup_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "bd_op_signup_opEventId_userId_key" ON "bd_op_signup"("opEventId", "userId");
CREATE INDEX IF NOT EXISTS "bd_op_signup_opEventId_idx" ON "bd_op_signup"("opEventId");

DO $$ BEGIN
    ALTER TABLE "bd_op_signup" ADD CONSTRAINT "bd_op_signup_opEventId_fkey"
        FOREIGN KEY ("opEventId") REFERENCES "bd_op_event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "bd_op_signup" ADD CONSTRAINT "bd_op_signup_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
