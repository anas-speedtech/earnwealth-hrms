-- Add soft-delete columns to salary_payheads so removing a component hides it
-- from Configuration and Salary Headers while preserving all historical records.
ALTER TABLE `salary_payheads`
  ADD COLUMN `isDeleted` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `deletedAt` DATETIME(3) NULL;
