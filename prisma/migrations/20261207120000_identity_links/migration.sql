-- Identity links: one human with two logins (for example a mobile login and a Google login)
-- keeps both person records, and both point at one primary record. Organization accounts and
-- business data are not moved. A link is created only after the other login's contact is verified.
ALTER TABLE "users" ADD COLUMN "linked_to_id" TEXT;
CREATE INDEX "users_linked_to_id_idx" ON "users"("linked_to_id");
ALTER TABLE "users" ADD CONSTRAINT "users_linked_to_id_fkey" FOREIGN KEY ("linked_to_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
