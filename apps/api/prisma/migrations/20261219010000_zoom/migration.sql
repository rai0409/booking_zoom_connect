BEGIN;
-- CreateTable
CREATE TABLE "ZoomConnection" (
    "id" UUID NOT NULL,
    "tenant" UUID NOT NULL,
    "staff" UUID NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "account" TEXT,
    "subject" TEXT,
    "fence" INTEGER NOT NULL DEFAULT 0,
    "lease" TIMESTAMP(3),

    CONSTRAINT "ZoomConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ZoomHostApproval" (
    "id" UUID NOT NULL,
    "tenant" UUID NOT NULL,
    "owner" UUID NOT NULL,
    "ownerVersion" INTEGER NOT NULL,
    "person" UUID NOT NULL,
    "personVersion" INTEGER NOT NULL,

    CONSTRAINT "ZoomHostApproval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ZoomCredential" (
    "id" UUID NOT NULL,
    "tenant" UUID NOT NULL,
    "generation" INTEGER NOT NULL,
    "keyVersion" TEXT NOT NULL,
    "sealed" TEXT NOT NULL,
    "expires" TIMESTAMP(3) NOT NULL,
    "scope" TEXT NOT NULL,

    CONSTRAINT "ZoomCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ZoomOAuthTransaction" (
    "digest" TEXT NOT NULL,
    "session" TEXT NOT NULL,
    "id" UUID NOT NULL,
    "tenant" UUID NOT NULL,
    "generation" INTEGER NOT NULL,
    "expires" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ZoomOAuthTransaction_pkey" PRIMARY KEY ("digest")
);

-- CreateIndex
CREATE UNIQUE INDEX "ZoomConnection_subject_key" ON "ZoomConnection"("subject");

-- CreateIndex
CREATE UNIQUE INDEX "ZoomConnection_tenant_staff_key" ON "ZoomConnection"("tenant", "staff");

-- CreateIndex
CREATE UNIQUE INDEX "ZoomConnection_tenant_id_key" ON "ZoomConnection"("tenant", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ZoomHostApproval_tenant_id_key" ON "ZoomHostApproval"("tenant", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ZoomHostApproval_tenant_person_key" ON "ZoomHostApproval"("tenant", "person");

-- CreateIndex
CREATE UNIQUE INDEX "ZoomCredential_tenant_id_key" ON "ZoomCredential"("tenant", "id");

-- CreateIndex
CREATE INDEX "ZoomOAuthTransaction_expires_idx" ON "ZoomOAuthTransaction"("expires");

-- AddForeignKey
ALTER TABLE "ZoomConnection" ADD CONSTRAINT "ZoomConnection_tenant_staff_fkey" FOREIGN KEY ("tenant", "staff") REFERENCES "salespersons"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ZoomHostApproval" ADD CONSTRAINT "ZoomHostApproval_tenant_id_fkey" FOREIGN KEY ("tenant", "id") REFERENCES "ZoomConnection"("tenant", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ZoomCredential" ADD CONSTRAINT "ZoomCredential_tenant_id_fkey" FOREIGN KEY ("tenant", "id") REFERENCES "ZoomConnection"("tenant", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ZoomOAuthTransaction" ADD CONSTRAINT "ZoomOAuthTransaction_tenant_id_fkey" FOREIGN KEY ("tenant", "id") REFERENCES "ZoomConnection"("tenant", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ZoomHostApproval" ADD FOREIGN KEY ("tenant","owner") REFERENCES memberships("tenantId","userId"), ADD FOREIGN KEY ("tenant","person") REFERENCES memberships("tenantId","userId");
ALTER TABLE "ZoomConnection" ADD CHECK (generation > 0 AND fence >= 0);
COMMIT;
