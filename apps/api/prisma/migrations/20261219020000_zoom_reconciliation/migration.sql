BEGIN;
CREATE INDEX "ZoomConnection_status_lease_idx" ON "ZoomConnection"("status", "lease");
CREATE TABLE "ZoomOperation" (
  "id" UUID PRIMARY KEY,
  "tenant" UUID NOT NULL,
  "connectionId" UUID NOT NULL,
  "generation" INTEGER NOT NULL CHECK ("generation" > 0),
  "fence" INTEGER NOT NULL CHECK ("fence" >= 0),
  "kind" TEXT NOT NULL CHECK ("kind" IN ('ISSUE','REFRESH','REVOKE','EVIDENCE')),
  "outcome" TEXT NOT NULL DEFAULT 'SENT' CHECK ("outcome" IN ('SENT','UNKNOWN','SAVED','CONFIRMED','VERIFIED','RECONCILED')),
  "started" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated" TIMESTAMPTZ(6) NOT NULL,
  "evidence" TEXT,
  CHECK (("kind" = 'EVIDENCE') = ("evidence" IS NOT NULL)),
  FOREIGN KEY ("tenant","connectionId") REFERENCES "ZoomConnection"("tenant","id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ZoomOperation_evidence_key" ON "ZoomOperation"("evidence");
CREATE UNIQUE INDEX "ZoomOperation_connectionId_generation_fence_kind_key" ON "ZoomOperation"("connectionId","generation","fence","kind");
CREATE INDEX "ZoomOperation_outcome_started_idx" ON "ZoomOperation"("outcome","started");
COMMIT;
