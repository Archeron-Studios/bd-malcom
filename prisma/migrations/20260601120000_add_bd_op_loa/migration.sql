-- CreateTable
CREATE TABLE "bd_op_loa" (
    "id" TEXT NOT NULL,
    "opEventId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "playerName" TEXT,
    "reason" TEXT NOT NULL,
    "discordLoaMessageId" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bd_op_loa_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bd_op_loa_opEventId_idx" ON "bd_op_loa"("opEventId");

-- CreateIndex
CREATE INDEX "bd_op_loa_userId_idx" ON "bd_op_loa"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "bd_op_loa_opEventId_userId_key" ON "bd_op_loa"("opEventId", "userId");

-- AddForeignKey
ALTER TABLE "bd_op_loa" ADD CONSTRAINT "bd_op_loa_opEventId_fkey" FOREIGN KEY ("opEventId") REFERENCES "bd_op_event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bd_op_loa" ADD CONSTRAINT "bd_op_loa_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
