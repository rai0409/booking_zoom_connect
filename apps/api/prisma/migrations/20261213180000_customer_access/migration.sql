BEGIN;
-- CreateEnum
CREATE TYPE "CustomerRole" AS ENUM ('OWNER', 'ADMIN', 'MEMBER');

-- CreateTable
CREATE TABLE "customer_users" (
    "authEpoch" INTEGER NOT NULL DEFAULT 1,
    "id" UUID NOT NULL,
    "issuer" TEXT NOT NULL,
    "sub" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "customer_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memberships" (
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "role" "CustomerRole" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "memberships_pkey" PRIMARY KEY ("tenantId","userId")
);

-- CreateTable
CREATE TABLE "invitations" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "creatorId" UUID NOT NULL,
    "creatorVersion" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "role" "CustomerRole" NOT NULL,
    "digest" TEXT NOT NULL,
    "expires" TIMESTAMPTZ NOT NULL,
    "used" TIMESTAMPTZ,
    "revoked" TIMESTAMPTZ,

    CONSTRAINT "invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_sessions" (
    "authEpoch" INTEGER NOT NULL DEFAULT 1,
    "digest" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "tenantId" UUID,
    "expires" TIMESTAMPTZ NOT NULL,
    "idle" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "customer_sessions_pkey" PRIMARY KEY ("digest")
);

-- CreateTable
CREATE TABLE "login_attempts" (
    "digest" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "verifier" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "expires" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "login_attempts_pkey" PRIMARY KEY ("digest")
);

-- CreateIndex
CREATE UNIQUE INDEX "customer_users_issuer_sub_key" ON "customer_users"("issuer", "sub");

-- CreateIndex
CREATE INDEX "memberships_userId_active_idx" ON "memberships"("userId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "invitations_digest_key" ON "invitations"("digest");

-- CreateIndex
CREATE INDEX "invitations_tenantId_email_idx" ON "invitations"("tenantId", "email");

-- CreateIndex
CREATE INDEX "customer_sessions_userId_idx" ON "customer_sessions"("userId");

-- CreateIndex
CREATE INDEX "login_attempts_expires_idx" ON "login_attempts"("expires");

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_userId_fkey" FOREIGN KEY ("userId") REFERENCES "customer_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_tenantId_creatorId_fkey" FOREIGN KEY ("tenantId", "creatorId") REFERENCES "memberships"("tenantId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_sessions" ADD CONSTRAINT "customer_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "customer_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_sessions" ADD CONSTRAINT "customer_sessions_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE invitations ADD CONSTRAINT invitation_role CHECK (role <> 'OWNER');
CREATE UNIQUE INDEX pending_invitation ON invitations ("tenantId",email) WHERE revoked IS NULL AND used IS NULL;
CREATE FUNCTION customer_identity_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.issuer <> OLD.issuer OR NEW.sub <> OLD.sub THEN
   RAISE EXCEPTION 'identity is immutable';
 END IF;
 IF NEW.active <> OLD.active OR NEW.email <> OLD.email THEN
   NEW."authEpoch" := OLD."authEpoch" + 1;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER customer_identity_change BEFORE UPDATE ON customer_users
 FOR EACH ROW EXECUTE FUNCTION customer_identity_change();
COMMIT;
