-- Add showOnTeamSalary flag to salary_payheads so HR can control which
-- salary components appear on the Team -> Salary tab.
ALTER TABLE `salary_payheads`
  ADD COLUMN `showOnTeamSalary` BOOLEAN NOT NULL DEFAULT true;

-- Add freeze state to salary_structures so HR can save & freeze an employee's
-- salary structure and explicitly enable modification when changes are needed.
ALTER TABLE `salary_structures`
  ADD COLUMN `isFrozen` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `frozenAt` DATETIME(3) NULL,
  ADD COLUMN `frozenBy` INTEGER NULL;
