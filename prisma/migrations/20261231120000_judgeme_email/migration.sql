-- CreateTable
CREATE TABLE "JudgemeEmailConnection" (
    "id" SERIAL NOT NULL,
    "shopId" INTEGER NOT NULL,
    "accessToken" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "statusChangedAt" TIMESTAMP(3) NOT NULL,
    "connectedAt" TIMESTAMP(3) NOT NULL,
    "eventsVersion" INTEGER NOT NULL,
    "lastEventResult" TEXT,
    "lastEventAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JudgemeEmailConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JudgemeEmailConnectAttempt" (
    "id" TEXT NOT NULL,
    "shopId" INTEGER NOT NULL,
    "codeVerifier" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JudgemeEmailConnectAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JudgemeEmailEvent" (
    "id" SERIAL NOT NULL,
    "shopId" INTEGER NOT NULL,
    "orderId" TEXT NOT NULL,
    "componentId" INTEGER,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JudgemeEmailEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "JudgemeEmailConnection_shopId_key" ON "JudgemeEmailConnection"("shopId");

-- CreateIndex
CREATE INDEX "JudgemeEmailConnectAttempt_createdAt_idx" ON "JudgemeEmailConnectAttempt"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "JudgemeEmailEvent_orderId_key" ON "JudgemeEmailEvent"("orderId");

-- CreateIndex
CREATE INDEX "JudgemeEmailEvent_nextTryAt_idx" ON "JudgemeEmailEvent"("nextTryAt");

-- CreateIndex
CREATE INDEX "JudgemeEmailEvent_shopId_idx" ON "JudgemeEmailEvent"("shopId");

-- AddForeignKey
ALTER TABLE "JudgemeEmailConnection" ADD CONSTRAINT "JudgemeEmailConnection_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JudgemeEmailConnectAttempt" ADD CONSTRAINT "JudgemeEmailConnectAttempt_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JudgemeEmailEvent" ADD CONSTRAINT "JudgemeEmailEvent_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

