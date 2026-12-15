-- CreateTable
CREATE TABLE "SupportAccessLog" (
    "id" SERIAL NOT NULL,
    "agentId" TEXT NOT NULL,
    "agentEmail" TEXT NOT NULL,
    "agentName" TEXT NOT NULL DEFAULT '',
    "shop" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "payload" TEXT,
    "note" TEXT,
    "responseStatus" INTEGER,
    "ip" TEXT,
    "userAgent" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "hubSyncedRevision" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "SupportAccessLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportHubPass" (
    "id" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportHubPass_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportHubAgentStatus" (
    "agentId" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL,
    "access" TEXT NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupportHubAgentStatus_pkey" PRIMARY KEY ("agentId")
);

-- CreateIndex
CREATE INDEX "SupportAccessLog_shop_occurredAt_idx" ON "SupportAccessLog"("shop", "occurredAt");

-- CreateIndex
CREATE INDEX "SupportAccessLog_hubSyncedRevision_revision_idx" ON "SupportAccessLog"("hubSyncedRevision", "revision");

-- CreateIndex
CREATE INDEX "SupportHubPass_usedAt_idx" ON "SupportHubPass"("usedAt");

