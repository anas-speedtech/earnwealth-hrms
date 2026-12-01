-- Statutory CTC v3: single statutory split engine + updated PF/ESIC ceilings
-- (PF contribution-wage ceiling 15,000 -> 25,000 per the 12 Sep 2026
-- amendment; ESIC wage ceiling 21,000; ESIC 4% = 0.75% employee + 3.25%
-- employer, each contribution rounded up to the whole rupee).
--
-- All steps idempotent: safe to re-run.

-- salary_rules.pfWageCap — the configurable PF contribution-wage ceiling.
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'salary_rules' AND COLUMN_NAME = 'pfWageCap');
SET @s := IF(@c = 0, 'ALTER TABLE `salary_rules` ADD COLUMN `pfWageCap` DECIMAL(14,2) NOT NULL DEFAULT 25000', 'SELECT 1');
PREPARE p FROM @s; EXECUTE p; DEALLOCATE PREPARE p;

-- salary_rules.configurationJson — sub-configuration blob (PF split EPS
-- 8.33 / EPF 3.67 / EDLI 0.5 / admin charges; ESIC contribution periods
-- Apr–Sep & Oct–Mar with the carry-over rule). JSON keeps the single-row
-- schema stable as sub-rules evolve.
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'salary_rules' AND COLUMN_NAME = 'configurationJson');
SET @s := IF(@c = 0, 'ALTER TABLE `salary_rules` ADD COLUMN `configurationJson` TEXT NULL', 'SELECT 1');
PREPARE p FROM @s; EXECUTE p; DEALLOCATE PREPARE p;

-- employee_payroll_profiles.pfOnActualBasic — optional per-employee "PF on
-- actual Basic" switch (default off = statutory min(max(Basic+DA, 50% of
-- Gross), cap) formula).
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'employee_payroll_profiles' AND COLUMN_NAME = 'pfOnActualBasic');
SET @s := IF(@c = 0, 'ALTER TABLE `employee_payroll_profiles` ADD COLUMN `pfOnActualBasic` BOOLEAN NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE p FROM @s; EXECUTE p; DEALLOCATE PREPARE p;

-- employee_payroll_profiles.esiOverride — manual ESIC override kept as an
-- OVERRIDE with a visible conflict warning; AUTO (default) derives from
-- Gross vs the 21,000 ceiling + the contribution-period carry-over rule.
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'employee_payroll_profiles' AND COLUMN_NAME = 'esiOverride');
SET @s := IF(@c = 0, 'ALTER TABLE `employee_payroll_profiles` ADD COLUMN `esiOverride` VARCHAR(10) NULL', 'SELECT 1');
PREPARE p FROM @s; EXECUTE p; DEALLOCATE PREPARE p;

-- Seed row: PF ceiling 15,000 -> 25,000 (legacy pfCap field kept in sync so
-- no stale 15,000 lingers; the statutory engine reads pfWageCap).
UPDATE `salary_rules` SET `pfCap` = 25000 WHERE `pfCap` = 15000;
