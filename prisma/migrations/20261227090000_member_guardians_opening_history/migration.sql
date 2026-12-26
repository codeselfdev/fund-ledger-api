-- A member may have no mobile of their own and be reached through up to three guardians.
ALTER TABLE "members" ALTER COLUMN "mobile" DROP NOT NULL;
ALTER TABLE "members" ADD COLUMN "guardians" JSONB NOT NULL DEFAULT '[]';

-- Payments and expenses from before an account's opening balance settle dues and record history
-- without moving the account, because the opening balance already includes them.
ALTER TABLE "deposits" ADD COLUMN "before_opening_balance" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "expenses" ADD COLUMN "before_opening_balance" BOOLEAN NOT NULL DEFAULT false;
